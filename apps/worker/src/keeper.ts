// Keeper: queues the vault's time-based settlements, which anyone may trigger once their window passes.
//
//   Delivered, review window over (7d)          claimAfterReview    provider is paid
//   Funded, delivery deadline + grace over (3d)  refundUndelivered   client is refunded
//   Ruled, appeal window over (48h)              settleRuling        the round-1 ruling is paid out
//   Disputed / Appealed, no ruling for 14d       timeoutSplit        the safety net if the court fails
//   Resolved after an appeal                     settleBond          AppealCourt: the bond goes back to the
//                                                                    appellant (appeal changed the split, or
//                                                                    timed out) or to the treasury
//
// Candidates come from the indexed chain state; each is simulated before it is queued, so a clock
// difference or a lagging indexer can only cause a skip, never a wasted transaction. One outbox row
// per (action, agreement); a failed row is re-queued while the action still simulates, up to a limit.
import { and, eq, sql } from 'drizzle-orm';
import { parseAbi, type Address, type LocalAccount, type PublicClient } from 'viem';
import { ulid } from 'ulid';
import { chainAgreement, chainAgreementEvent, outbox, type Db, type OutboxKind } from '@repo/db';
import { log } from './log.js';
import { simulate } from './relayer.js';

const windowsAbi = parseAbi([
  'function REVIEW_WINDOW() view returns (uint48)', 'function DEADLINE_GRACE() view returns (uint48)',
  'function APPEAL_WINDOW() view returns (uint48)', 'function VERDICT_TIMEOUT() view returns (uint48)',
]);

export interface KeeperDeps {
  db: Db;
  client: PublicClient;
  account: LocalAccount;      // the relayer account: simulations run as the sender that will send
  vault: Address;
  executor: Address;
  court: Address;
  maxAttempts?: number;
}

type Windows = { review: number; grace: number; appeal: number; timeout: number };
let windows: Windows | undefined;
async function readWindows(d: KeeperDeps): Promise<Windows> {
  if (windows) return windows;
  const r = (fn: 'REVIEW_WINDOW' | 'DEADLINE_GRACE' | 'APPEAL_WINDOW' | 'VERDICT_TIMEOUT') =>
    d.client.readContract({ address: d.vault, abi: windowsAbi, functionName: fn }).then(Number);
  const [review, grace, appeal, timeout] = await Promise.all([r('REVIEW_WINDOW'), r('DEADLINE_GRACE'), r('APPEAL_WINDOW'), r('VERDICT_TIMEOUT')]);
  return (windows = { review, grace, appeal, timeout });
}

export async function keepOnce(d: KeeperDeps): Promise<{ queued: number; requeued: number }> {
  const w = await readWindows(d);
  const max = d.maxAttempts ?? 5;
  const now = Number((await d.client.getBlock()).timestamp);
  const a = chainAgreement;
  const due = await d.db.select({ id: a.id, state: a.state }).from(a).where(sql`
       (${a.state} = 'Delivered' and ${a.stateAt} + ${w.review} < ${now})
    or (${a.state} = 'Funded' and ${a.deadline} + ${w.grace} < ${now})
    or (${a.state} = 'Ruled' and ${a.stateAt} + ${w.appeal} < ${now})
    or (${a.state} in ('Disputed', 'Appealed') and ${a.stateAt} + ${w.timeout} < ${now})
    or (${a.state} = 'Resolved' and exists (select 1 from ${chainAgreementEvent} e
          where e.agreement_id = ${a.id} and e.kind = 'Appealed')
        and not exists (select 1 from ${outbox} o where o.dedupe_key = 'settleBond:' || ${a.id}
          and (o.status <> 'failed' or o.attempts >= ${max})))`);

  const res = { queued: 0, requeued: 0 };
  for (const ag of due) {
    const kind: OutboxKind = ag.state === 'Delivered' ? 'claimAfterReview' : ag.state === 'Funded' ? 'refundUndelivered'
      : ag.state === 'Ruled' ? 'settleRuling' : ag.state === 'Resolved' ? 'settleBond' : 'timeoutSplit';
    const dedupeKey = `${kind}:${ag.id}`;
    const [existing] = await d.db.select().from(outbox).where(eq(outbox.dedupeKey, dedupeKey)).limit(1);
    if (existing && existing.status !== 'failed') continue;                 // queued, in flight or done
    if (existing && existing.attempts >= max) continue;   // gave up; failure is in lastError

    const probe = existing ?? { id: '-', kind, agreementId: ag.id, payload: { agreementId: ag.id.toString() } } as typeof outbox.$inferSelect;
    const reason = await simulate({ client: d.client, account: d.account, vault: d.vault, executor: d.executor, court: d.court }, probe);
    if (reason && kind === 'settleBond' && ['AlreadySettled', 'NoBond'].includes(reason)) {
      // Someone else settled it (anyone may). Record that, so this agreement is not checked again.
      await d.db.insert(outbox).values({ id: ulid(), kind, agreementId: ag.id, dedupeKey, payload: { agreementId: ag.id.toString() },
        status: 'failed', attempts: max, lastError: `not needed: ${reason}` }).onConflictDoUpdate({
        target: outbox.dedupeKey, set: { attempts: max, lastError: `not needed: ${reason}`, updatedAt: new Date() } });
      continue;
    }
    if (reason) { log.debug('keeper: not yet', { kind, agreementId: ag.id, reason }); continue; }

    if (existing) {
      await d.db.update(outbox).set({ status: 'queued', txHash: null, txNonce: null, rawTx: null, sentAt: null, attempts: existing.attempts + 1, updatedAt: new Date() })
        .where(and(eq(outbox.id, existing.id), eq(outbox.status, 'failed')));
      res.requeued++;
    } else {
      const ins = await d.db.insert(outbox).values({ id: ulid(), kind, agreementId: ag.id, dedupeKey, payload: { agreementId: ag.id.toString() } })
        .onConflictDoNothing().returning({ id: outbox.id });
      res.queued += ins.length;
    }
    log.info('keeper queued', { kind, agreementId: ag.id });
  }
  return res;
}

