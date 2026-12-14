// Relayer: sends the outbox's transactions from one gas account, and follows them to confirmation.
// Vault settlements and verdicts, plus AppealCourt.settleBond.
//
//   queued ──simulate──► (would revert) ──► failed
//      │
//      └─sign──► store raw tx + hash + nonce (committed) ──► broadcast ──► sent ──receipt, N deep──► confirmed
//                                                                            │
//                                                      no receipt: rebroadcast the same bytes; if the nonce
//                                                      was used by something else, back to queued
//
// Why it is safe to crash anywhere:
//   - The signed transaction is committed before it is broadcast. After a crash it is rebroadcast
//     byte for byte (same nonce, same hash), so it can never be sent twice with different nonces.
//   - Every action is idempotent on chain anyway: a second submitVerdict / settleRuling / timeoutSplit
//     reverts, and simulation catches that before any gas is spent.
// One relayer at a time per gas account (a Postgres advisory lock), so nonces never collide.
import { and, asc, eq, inArray } from 'drizzle-orm';
import {
  BaseError, ContractFunctionRevertedError, encodeFunctionData, keccak256, parseAbi,
  type Address, type Chain, type Hex, type LocalAccount, type PublicClient,
} from 'viem';
import { cases, outbox, transitionCase, type Db, type createDb } from '@repo/db';
import { log } from './log.js';
import type { VerdictPayload } from './verdicts.js';

export const vaultAbi = parseAbi([
  'function settleRuling(uint256 id)', 'function timeoutSplit(uint256 id)',
  'function claimAfterReview(uint256 id)', 'function refundUndelivered(uint256 id)',
  'error BadState(uint8 actual)', 'error TooEarly()', 'error TooLate()', 'error NotClient()', 'error NotParty()',
]);
export const courtAbi = parseAbi([
  'function settleBond(uint256 id)', 'error NoBond()', 'error NotResolved()', 'error AlreadySettled()',
]);
export const executorAbi = parseAbi([
  'struct Verdict { uint256 agreementId; uint8 round; uint8 clientPct; bytes32 reasoningHash; uint48 validUntil; }',
  'function submitVerdict(Verdict verdict, bytes signature)',
  'error NoSigner()', 'error Expired()', 'error BadSignature()', 'error NotReady()', 'error BadParams()',
  'error BadRound()', 'error BadState(uint8 actual)',
]);

type Row = typeof outbox.$inferSelect;

export interface RelayerDeps {
  db: Db;
  pool: ReturnType<typeof createDb>['pool'];
  client: PublicClient;
  chain: Chain;
  account: LocalAccount;
  vault: Address;
  executor: Address;
  court: Address;                         // AppealCourt: settleBond goes there (read from vault.appealCourt())
  confirmations: number;
  rebroadcastMs: number;
  batch?: number;
  maxVerdictFailures?: number;            // per case, before it is given up as failed
  hooks?: { afterRecord?: (row: Row) => Promise<void> };   // tests: simulate a crash before broadcast
}

export interface RelayResult { sent: number; confirmed: number; failed: number; requeued: number; locked: boolean }

/** One pass: follow sent transactions, then send what is queued. */
export async function relayOnce(d: RelayerDeps): Promise<RelayResult> {
  const res: RelayResult = { sent: 0, confirmed: 0, failed: 0, requeued: 0, locked: false };
  const lock = await d.pool.connect();
  try {
    const key = `tribunal:relayer:${d.account.address.toLowerCase()}`;
    const { rows: [l] } = await lock.query<{ ok: boolean }>('select pg_try_advisory_lock(hashtext($1)) as ok', [key]);
    if (!l?.ok) return res;                                       // another relayer is on this account
    res.locked = true;
    try {
      await followSent(d, res);
      await sendQueued(d, res);
    } finally {
      await lock.query('select pg_advisory_unlock(hashtext($1))', [key]);
    }
  } finally {
    lock.release();
  }
  return res;
}

type Target = Pick<RelayerDeps, 'vault' | 'executor' | 'court'>;
function call(d: Target, r: Row): { to: Address; data: Hex; abi: typeof vaultAbi | typeof executorAbi | typeof courtAbi; functionName: string; args: readonly unknown[] } {
  if (r.kind === 'submitVerdict') {
    const p = r.payload as VerdictPayload;
    const v = { ...p.verdict, agreementId: BigInt(p.verdict.agreementId) };
    const args = [v, p.signature] as const;
    return { to: d.executor, abi: executorAbi, functionName: 'submitVerdict', args, data: encodeFunctionData({ abi: executorAbi, functionName: 'submitVerdict', args }) };
  }
  if (r.kind === 'commitEvidence') throw new Error('commitEvidence is sent by the parties, not the relayer');
  if (r.kind === 'settleBond') {
    const args = [r.agreementId] as const;
    return { to: d.court, abi: courtAbi, functionName: 'settleBond', args, data: encodeFunctionData({ abi: courtAbi, functionName: 'settleBond', args }) };
  }
  const args = [r.agreementId] as const;
  return { to: d.vault, abi: vaultAbi, functionName: r.kind, args, data: encodeFunctionData({ abi: vaultAbi, functionName: r.kind, args }) };
}

/** Null if the call would succeed now; the revert reason if it would revert. Throws on RPC trouble. */
export async function simulate(d: Pick<RelayerDeps, 'client' | 'account' | 'vault' | 'executor' | 'court'>, r: Row): Promise<string | null> {
  const c = call(d, r);
  try {
    await d.client.simulateContract({ account: d.account, address: c.to, abi: c.abi as never, functionName: c.functionName as never, args: c.args as never });
    return null;
  } catch (err) {
    const rev = err instanceof BaseError ? err.walk((e) => e instanceof ContractFunctionRevertedError) : null;
    if (rev instanceof ContractFunctionRevertedError) return rev.data?.errorName ?? rev.reason ?? rev.signature ?? 'reverted';
    throw err;
  }
}

async function sendQueued(d: RelayerDeps, res: RelayResult) {
  const queued = await d.db.select().from(outbox)
    .where(and(eq(outbox.status, 'queued'), inArray(outbox.kind, ['submitVerdict', 'settleRuling', 'timeoutSplit', 'claimAfterReview', 'refundUndelivered', 'settleBond'])))
    .orderBy(asc(outbox.createdAt)).limit(d.batch ?? 10);
  if (queued.length === 0) return;

  // Next nonce: past anything pending on the node AND anything we signed but may not have broadcast.
  const [pending, [maxOurs]] = await Promise.all([
    d.client.getTransactionCount({ address: d.account.address, blockTag: 'pending' }),
    d.db.select({ n: outbox.txNonce }).from(outbox).where(eq(outbox.status, 'sent')).orderBy(asc(outbox.txNonce)).then((r) => [r.at(-1)?.n ?? null]),
  ]);
  let nonce = Math.max(pending, maxOurs === null || maxOurs === undefined ? 0 : maxOurs + 1);

  for (const r of queued) {
    const at = { outboxId: r.id, kind: r.kind, agreementId: r.agreementId };
    const reason = await simulate(d, r);
    if (reason) { await fail(d, r, `would revert: ${reason}`, reason); res.failed++; continue; }

    const c = call(d, r);
    const [gas, fees] = await Promise.all([
      d.client.estimateGas({ account: d.account, to: c.to, data: c.data }),
      d.client.estimateFeesPerGas(),
    ]);
    const raw = await d.account.signTransaction({
      chainId: d.chain.id, type: 'eip1559', to: c.to, data: c.data, nonce, gas: (gas * 12n) / 10n,
      maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    });
    const hash = keccak256(raw);
    const [row] = await d.db.update(outbox).set({
      status: 'sent', txHash: hash, txNonce: nonce, rawTx: raw, sentAt: new Date(), attempts: r.attempts + 1, lastError: null, updatedAt: new Date(),
    }).where(and(eq(outbox.id, r.id), eq(outbox.status, 'queued'))).returning();
    if (!row) continue;                                          // changed under us; nonce stays free
    nonce++;
    await d.hooks?.afterRecord?.(row);
    await broadcast(d, raw, at);
    res.sent++;
    log.info('transaction sent', { ...at, tx: hash, nonce: row.txNonce });
  }
}

async function broadcast(d: RelayerDeps, raw: Hex, at: object) {
  try {
    await d.client.sendRawTransaction({ serializedTransaction: raw });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/already known|known transaction|nonce too low/i.test(msg)) return;   // already in the pool, or already mined
    log.warn('broadcast failed; will retry', { ...at, err: msg });            // followSent rebroadcasts it
  }
}

async function followSent(d: RelayerDeps, res: RelayResult) {
  const sent = await d.db.select().from(outbox).where(eq(outbox.status, 'sent')).orderBy(asc(outbox.txNonce));
  if (sent.length === 0) return;
  const [head, used] = await Promise.all([
    d.client.getBlockNumber({ cacheTime: 0 }),   // viem caches the head for 4s by default
    d.client.getTransactionCount({ address: d.account.address, blockTag: 'latest' }),
  ]);
  for (const r of sent) {
    const at = { outboxId: r.id, kind: r.kind, agreementId: r.agreementId, tx: r.txHash };
    const receipt = await d.client.getTransactionReceipt({ hash: r.txHash as Hex }).catch(() => null);
    if (receipt) {
      if (receipt.blockNumber + BigInt(d.confirmations) > head) continue;     // not deep enough yet
      if (receipt.status === 'success') {
        await d.db.update(outbox).set({ status: 'confirmed', confirmedAt: new Date(), updatedAt: new Date() }).where(eq(outbox.id, r.id));
        res.confirmed++;
        log.info('transaction confirmed', { ...at, block: receipt.blockNumber });
      } else {
        const why = (await simulate(d, r).catch(() => null)) ?? 'reverted';   // classify by what it would do now
        await fail(d, r, `reverted on chain: ${why}`, why);
        res.failed++;
      }
      continue;
    }
    if (used > (r.txNonce ?? -1)) {
      // The nonce was used, but not by this transaction: it was replaced or dropped. Start over.
      await d.db.update(outbox).set({ status: 'queued', txHash: null, txNonce: null, rawTx: null, sentAt: null,
        lastError: 'dropped: nonce used by another transaction', updatedAt: new Date() }).where(and(eq(outbox.id, r.id), eq(outbox.status, 'sent')));
      res.requeued++;
      log.warn('transaction dropped; requeued', at);
      continue;
    }
    if (r.sentAt && Date.now() - r.sentAt.getTime() >= d.rebroadcastMs) {
      await broadcast(d, r.rawTx as Hex, at);
      await d.db.update(outbox).set({ sentAt: new Date(), updatedAt: new Date() }).where(eq(outbox.id, r.id));
      log.info('transaction rebroadcast', at);
    }
  }
}

/**
 * Mark a row failed. For a verdict that failed because it expired or no longer matches the signer,
 * send the case back to be signed again (the signer re-checks everything); after too many failures,
 * give the case up as failed. Other reasons (already ruled, settled) the change feed resolves.
 */
async function fail(d: RelayerDeps, r: Row, lastError: string, reason: string) {
  await d.db.update(outbox).set({ status: 'failed', lastError, updatedAt: new Date() }).where(eq(outbox.id, r.id));
  const at = { outboxId: r.id, kind: r.kind, agreementId: r.agreementId, reason };
  if (r.kind !== 'submitVerdict' || !['Expired', 'BadSignature'].includes(reason)) {
    log.warn('transaction will not be sent', at);
    return;
  }
  const p = r.payload as VerdictPayload;
  const [c] = await d.db.select().from(cases).where(and(eq(cases.agreementId, r.agreementId), eq(cases.round, p.verdict.round)));
  if (!c || c.status !== 'verdict_queued' || c.verdictValidUntil?.getTime() !== p.verdict.validUntil * 1000) return;   // a newer verdict is in flight
  const failures = (await d.db.select({ id: outbox.id }).from(outbox)
    .where(and(eq(outbox.agreementId, r.agreementId), eq(outbox.kind, 'submitVerdict'), eq(outbox.status, 'failed')))).length;
  if (failures >= (d.maxVerdictFailures ?? 5)) {
    await transitionCase(d.db, c.agreementId, c.round, 'verdict_queued', 'failed', { lastError: `verdict failed ${failures} times (last: ${reason})` });
    log.error('verdict given up', { ...at, failures });
  } else {
    await transitionCase(d.db, c.agreementId, c.round, 'verdict_queued', 'opinion_stored', { lastError: `verdict ${reason}; re-signing` });
    log.warn('verdict will be re-signed', at);
  }
}
