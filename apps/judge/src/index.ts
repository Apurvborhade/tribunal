// Judge service: closes evidence windows that are due, then decides ready cases one at a time.
// Run several processes for throughput; leases keep them off each other's cases.
import { hostname } from 'node:os';
import { env } from '@repo/config/judge';
import { createDb, markDueCasesReady } from '@repo/db';
import { LocalKeyWrapper } from '@repo/shared';
import { createBlobStore } from '@repo/storage';
import { log } from './log.js';
import { processNextCase, type JudgeDeps } from './process.js';
import { createJudgeModel } from './run.js';

const { db, pool } = createDb(env.DATABASE_URL);
const panel = (size: number) => ({ size, maxRuns: size * 2, reviewSpread: env.JUDGE_REVIEW_SPREAD, warmCache: true });
const deps: JudgeDeps = {
  db,
  store: createBlobStore(env),
  keys: new LocalKeyWrapper(env.EVIDENCE_MASTER_KEY),
  actor: 'system:judge',
  model: createJudgeModel(env),
  owner: env.JUDGE_WORKER_ID ?? `judge-${hostname()}-${process.pid}`,
  panel: { round1: panel(env.JUDGE_PANEL_SIZE), round2: panel(env.JUDGE_APPEAL_PANEL_SIZE) },
  leaseMs: env.JUDGE_LEASE_MS,
  maxAttempts: env.JUDGE_MAX_ATTEMPTS,
  retryBaseMs: env.JUDGE_RETRY_BASE_MS,
};

const stop = new AbortController();
let wake: (() => void) | undefined;
const sleep = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; });

async function main() {
  log.info('judge started', { owner: deps.owner, provider: env.JUDGE_PROVIDER, model: deps.model.name,
    panel: env.JUDGE_PANEL_SIZE, appealPanel: env.JUDGE_APPEAL_PANEL_SIZE });
  let failures = 0;
  while (!stop.signal.aborted) {
    try {
      for (const c of await markDueCasesReady(db)) log.info('evidence closed', { agreementId: c.agreementId, round: c.round });
      const done = await processNextCase(deps, stop.signal);
      failures = 0;
      if (!done) await sleep(env.JUDGE_POLL_MS);              // nothing ready: wait; otherwise look again now
    } catch (err) {
      failures++;
      const backoff = Math.min(60_000, 1000 * 2 ** Math.min(failures, 6));
      log.error('judge loop failed', { err, failures, retryInMs: backoff });
      await sleep(backoff);
    }
  }
  await pool.end();
  log.info('judge stopped');
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { stop.abort(); wake?.(); });
main().catch((err) => { log.error('judge crashed', { err }); process.exit(1); });
