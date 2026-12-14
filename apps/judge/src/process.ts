// Take one ready case and carry it as far as the judge can: to a stored opinion, or to a recorded
// reason why not.
//
//   claim (lease) -> build -> panel -> opinion stored        case: judging -> opinion_stored
//                          \-> panel disagreed               -> failed (a person decides what next)
//                          \-> no quorum / temporary error   -> retried later, with backoff; failed after maxAttempts
//            \-> case cannot be built                        -> failed
//
// The lease is renewed while the panel runs. If it is lost (another judge took the case over), the
// panel is stopped and nothing is written to the case.
import { claimCase, deferCase, renewLease, storeOpinion, transitionCase, type Case } from '@repo/db';
import { buildCase, CaseBuildError, type CaseDeps } from './case.js';
import { log } from './log.js';
import type { JudgeModel } from './model.js';
import { toOpinion } from './output.js';
import { runPanel, type PanelOptions } from './panel.js';
import { recordJudgeRun } from './run.js';

export interface JudgeDeps extends CaseDeps {
  model: JudgeModel;
  owner: string;                         // this judge process, for leases
  panel: { round1: PanelOptions; round2: PanelOptions };
  leaseMs: number;
  maxAttempts: number;
  retryBaseMs: number;
}

export type CaseOutcome =
  | { status: 'opinion_stored'; clientPct: number; reasoningHash: string; spread: number }
  | { status: 'failed'; reason: string }
  | { status: 'retry'; reason: string; at: Date }
  | { status: 'lease_lost' };

export interface Processed { agreementId: bigint; round: number; attempt: number; outcome: CaseOutcome }

const ACTOR = 'system:judge';

/** Process the next ready case, if any. Returns null when there is nothing to do. */
export async function processNextCase(d: JudgeDeps, stop?: AbortSignal): Promise<Processed | null> {
  const c = await claimCase(d.db, d.owner, d.leaseMs);
  if (!c) return null;
  const at = { agreementId: c.agreementId, round: c.round, attempt: c.attempts };
  log.info('case claimed', at);

  // Keep the lease while we work; stop the panel if it is lost (or the process is stopping).
  const lost = new AbortController();
  const signal = stop ? AbortSignal.any([stop, lost.signal]) : lost.signal;
  const beat = setInterval(() => {
    renewLease(d.db, c.agreementId, c.round, d.owner, new Date(Date.now() + d.leaseMs))
      .then((ok) => { if (!ok) lost.abort(new Error('lease lost')); })
      .catch((err) => log.warn('lease renewal failed', { ...at, err }));
  }, Math.max(1000, Math.floor(d.leaseMs / 3)));

  try {
    const outcome = await decide(d, c, signal, lost.signal);
    log[outcome.status === 'opinion_stored' ? 'info' : 'warn']('case processed', { ...at, ...outcome });
    return { ...at, outcome };
  } finally {
    clearInterval(beat);
  }
}

async function decide(d: JudgeDeps, c: Case, signal: AbortSignal, lost: AbortSignal): Promise<CaseOutcome> {
  const guard = { leaseOwner: d.owner };
  const release = { leaseOwner: null, leaseUntil: null };
  const fail = async (reason: string): Promise<CaseOutcome> => {
    const row = await transitionCase(d.db, c.agreementId, c.round, 'judging', 'failed', { ...release, lastError: reason }, guard);
    return row ? { status: 'failed', reason } : { status: 'lease_lost' };
  };
  const retry = async (reason: string): Promise<CaseOutcome> => {
    if (c.attempts >= d.maxAttempts) return fail(`${reason} (gave up after ${c.attempts} attempts)`);
    const when = new Date(Date.now() + d.retryBaseMs * 2 ** (c.attempts - 1));
    return (await deferCase(d.db, c.agreementId, c.round, d.owner, when, reason)) ? { status: 'retry', reason, at: when } : { status: 'lease_lost' };
  };

  let built;
  try {
    built = await buildCase(d, c.agreementId, c.round as 1 | 2);
  } catch (err) {
    if (err instanceof CaseBuildError) return fail(`${err.code}: ${err.message}`);
    return retry(`case build failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const opts = c.round === 2 ? d.panel.round2 : d.panel.round1;
  const panel = await runPanel(d.model, built, opts, (run) => recordJudgeRun(d.db, built, c.attempts, 'panel', run).then(() => {}), signal);
  if (lost.aborted) return { status: 'lease_lost' };
  if (signal.aborted) return retry('judge stopped while the panel was running');

  if (panel.outcome === 'no_quorum') {
    const why = [...new Set(panel.runs.filter((r) => r.status !== 'ok').map((r) => (r.error ?? '').slice(0, 120)))].slice(0, 3).join(' | ');
    return retry(`no quorum: ${panel.valid} of ${opts.size} valid runs (${why})`);
  }
  if (panel.outcome === 'disagreement') {
    return fail(`needs review: panel splits ${panel.splits.join(', ')} are ${panel.spread} points apart (limit ${opts.reviewSpread})`);
  }

  const opinion = toOpinion(built, panel.chair.output, panel.clientPct, new Date());
  const reasoningHash = await storeOpinion(d.db, opinion, ACTOR);   // content-addressed: harmless if we then lose the race
  const row = await transitionCase(d.db, c.agreementId, c.round, 'judging', 'opinion_stored', {
    ...release, clientPct: panel.clientPct, reasoningHash, manifestHash: built.manifestHash, lastError: null,
  }, guard);
  return row ? { status: 'opinion_stored', clientPct: panel.clientPct, reasoningHash, spread: panel.spread } : { status: 'lease_lost' };
}
