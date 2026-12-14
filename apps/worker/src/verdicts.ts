// Verdict signer loop: for each case with a stored opinion, check it independently, sign a Verdict,
// and queue it for the relayer.
//
//   case opinion_stored  ──►  checks  ──►  sign  ──►  one transaction: outbox row + case verdict_queued
//
// The signer is the trust root: a signature it gives becomes a ruling. So it does not take the
// judge's word for anything. Before signing it re-checks:
//   - this key is the executor's current signer on chain (a revoked or rotated key signs nothing)
//   - the opinion exists, hashes to the case's reasoningHash, and names this agreement, round and split
//   - the chain is waiting for exactly this ruling (Disputed for round 1, Appealed for round 2),
//     and no ruling for the round is recorded yet
// A bad opinion moves the case to `failed` (someone must look). A chain that is not ready is left alone:
// the change feed will move the case when the chain does.
import { and, asc, eq } from 'drizzle-orm';
import { parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import { ulid } from 'ulid';
import { cases, chainAgreement, chainRuling, opinions, outbox, transitionCase, type Case, type Db } from '@repo/db';
import { Opinion, hashCanonical } from '@repo/shared';
import type { VerdictMessage } from '@repo/contracts';
import type { VerdictSigner } from '@repo/signer';
import { log } from './log.js';

const executorAbi = parseAbi(['function signer() view returns (address)']);

export interface VerdictDeps {
  db: Db;
  client: PublicClient;
  signer: VerdictSigner;
  chainId: number;
  executor: Address;
  ttlSec: number;
  batch?: number;
}

/** What the relayer needs to submit the verdict. Bigints as decimal strings. */
export interface VerdictPayload {
  chainId: number;
  executor: Address;
  signer: Address;
  verdict: { agreementId: string; round: number; clientPct: number; reasoningHash: Hex; validUntil: number };
  signature: Hex;
}

export interface SignResult { signed: number; refused: number; waiting: number; notSigner?: boolean; onChainSigner?: Address }

export async function signDueVerdicts(d: VerdictDeps): Promise<SignResult> {
  const due = await d.db.select().from(cases).where(eq(cases.status, 'opinion_stored')).orderBy(asc(cases.updatedAt)).limit(d.batch ?? 20);
  const res: SignResult = { signed: 0, refused: 0, waiting: 0 };
  if (due.length === 0) return res;

  const [onChain, me, block] = await Promise.all([
    d.client.readContract({ address: d.executor, abi: executorAbi, functionName: 'signer' }),
    d.signer.address(),
    d.client.getBlock(),
  ]);
  if (onChain.toLowerCase() !== me.toLowerCase()) {
    return { ...res, waiting: due.length, notSigner: true, onChainSigner: onChain };   // the loop logs this, once per change
  }
  const now = Number(block.timestamp);   // the contract checks validUntil against block time

  for (const c of due) {
    const at = { agreementId: c.agreementId, round: c.round };
    try {
      const problem = await checkOpinion(d.db, c);
      if (problem) {
        await transitionCase(d.db, c.agreementId, c.round, 'opinion_stored', 'failed', { lastError: `signer refused: ${problem}` });
        log.error('signer refused opinion', { ...at, problem });
        res.refused++;
        continue;
      }
      const notReady = await chainNotReady(d.db, c);
      if (notReady) { log.warn('verdict not signed: chain not ready', { ...at, notReady }); res.waiting++; continue; }

      const message: VerdictMessage = {
        agreementId: c.agreementId, round: c.round, clientPct: c.clientPct!, reasoningHash: c.reasoningHash as Hex, validUntil: now + d.ttlSec,
      };
      const ctx = { chainId: d.chainId, executor: d.executor };
      const signature = await d.signer.signVerdict(ctx, message);
      const payload: VerdictPayload = {
        ...ctx, signer: me, signature,
        verdict: { ...message, agreementId: message.agreementId.toString(), reasoningHash: message.reasoningHash },
      };
      const queued = await d.db.transaction(async (tx) => {
        const row = await transitionCase(tx, c.agreementId, c.round, 'opinion_stored', 'verdict_queued', {
          verdictValidUntil: new Date(message.validUntil * 1000), lastError: null,
        });
        if (!row) return false;                                  // moved by someone else meanwhile: queue nothing
        await tx.insert(outbox).values({
          id: ulid(), kind: 'submitVerdict', agreementId: c.agreementId,
          dedupeKey: `verdict:${c.agreementId}:${c.round}:${message.validUntil}`, payload,
        });
        return true;
      });
      if (queued) { res.signed++; log.info('verdict signed and queued', { ...at, clientPct: message.clientPct, validUntil: message.validUntil, signer: d.signer.kind }); }
    } catch (err) {
      log.error('verdict signing failed; will retry', { ...at, err });   // e.g. KMS unavailable: the case stays opinion_stored
    }
  }
  return res;
}

/** Null if the stored opinion is exactly what the case says will be ruled; otherwise the reason. */
async function checkOpinion(db: Db, c: Case): Promise<string | null> {
  if (c.clientPct === null || !c.reasoningHash) return 'case has no split or reasoning hash';
  const [row] = await db.select().from(opinions).where(eq(opinions.reasoningHash, c.reasoningHash)).limit(1);
  if (!row) return `opinion ${c.reasoningHash} is not stored`;
  if (hashCanonical(row.canonical) !== c.reasoningHash) return 'stored opinion does not hash to the reasoning hash';
  let parsed: unknown;
  try { parsed = JSON.parse(row.canonical); } catch { return 'stored opinion is not JSON'; }
  const o = Opinion.safeParse(parsed);
  if (!o.success) return 'stored opinion is not a valid opinion document';
  if (o.data.agreementId !== c.agreementId.toString() || o.data.round !== c.round) return 'opinion names a different agreement or round';
  if (o.data.clientPct !== c.clientPct) return `opinion gives ${o.data.clientPct}%, case says ${c.clientPct}%`;
  return null;
}

async function chainNotReady(db: Db, c: Case): Promise<string | null> {
  const [a] = await db.select({ state: chainAgreement.state }).from(chainAgreement).where(eq(chainAgreement.id, c.agreementId)).limit(1);
  const want = c.round === 1 ? 'Disputed' : 'Appealed';
  if (!a) return 'agreement not indexed';
  if (a.state !== want) return `agreement is ${a.state}, not ${want}`;
  const [r] = await db.select({ tx: chainRuling.tx }).from(chainRuling)
    .where(and(eq(chainRuling.agreementId, c.agreementId), eq(chainRuling.round, c.round))).limit(1);
  return r ? `round ${c.round} already ruled in ${r.tx}` : null;
}
