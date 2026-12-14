// Relayer and keeper against the local stack (anvil + Ponder + API + change-feed worker). Fresh chain.
//   R: a signed verdict is sent, waits for N confirmations, is confirmed; the case is ruled
//   C: crash after the signed tx is stored but before broadcast -> same bytes rebroadcast, confirmed
//   E: verdict expires before it is sent -> not sent, case re-signed, then a dropped tx (nonce
//      taken by another tx) is requeued and sent again
//   L: a second relayer on the same account does nothing while the first holds the lock
//   W: the worker process: signs, relays and confirms a verdict by itself
//   K: nothing early; after the windows pass the keeper queues claimAfterReview, refundUndelivered,
//      settleRuling (x4) and timeoutSplit once each; all settle on chain
// Run from apps/worker with the API's BLOB_DIR and EVIDENCE_MASTER_KEY.
import { spawn } from 'node:child_process';
import { and, eq } from 'drizzle-orm';
import { createWalletClient, http, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { cases, chainAgreement, createDb, markDueCasesReady, outbox } from '@repo/db';
import { LocalKeyWrapper } from '@repo/shared';
import { LocalVerdictSigner } from '@repo/signer';
import { FsBlobStore } from '@repo/storage';
import { expect } from '../../api/scripts/_client.js';
import { RPC, VAULT, clientAcct, createAgreements, loggedIn, providerAcct, pub, send, vaultAbi } from '../../api/scripts/_chain.js';
import { FakeJudge } from '../../judge/src/model.js';
import { processNextCase } from '../../judge/src/process.js';
import { keepOnce } from '../src/keeper.js';
import { relayOnce, type RelayerDeps } from '../src/relayer.js';
import { signDueVerdicts } from '../src/verdicts.js';

const EXECUTOR = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512' as Address;
const COURT = '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0' as Address;
const SIGNER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;   // anvil 0
const RELAYER_KEY = '0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6' as Hex;  // anvil 9: gas only
const CHAIN_ID = 84532;
const chain = { ...foundry, id: CHAIN_ID };
const account = privateKeyToAccount(RELAYER_KEY);
const { db, pool } = createDb(process.env.DATABASE_URL!);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | false | null>, tries = 80): Promise<T> {
  for (let i = 0; i < tries; i++) { const v = await fn(); if (v) return v; await sleep(500); }
  throw new Error(`timed out waiting for: ${what}`);
}
/** Like until, but mines a block each try: the change feed waits for its own confirmations. */
const settled = <T>(what: string, fn: () => Promise<T | undefined | false | null>) => until(what, async () => { await mine(); return fn(); });
const mine = (n = 1) => pub.request({ method: 'anvil_mine' as any, params: ['0x' + n.toString(16)] as any });
const warp = async (sec: number) => { await pub.request({ method: 'evm_increaseTime' as any, params: [sec] as any }); await mine(); };
const getCase = async (id: bigint) => (await db.select().from(cases).where(and(eq(cases.agreementId, id), eq(cases.round, 1))))[0];
const rows = async (id: bigint) => db.select().from(outbox).where(eq(outbox.agreementId, id)).orderBy(outbox.createdAt);
const agreement = async (id: bigint) => (await db.select().from(chainAgreement).where(eq(chainAgreement.id, id)))[0];
const signer = new LocalVerdictSigner(SIGNER_KEY);
const sign = (ttlSec = 3600) => signDueVerdicts({ db, client: pub as never, signer, chainId: CHAIN_ID, executor: EXECUTOR, ttlSec });
const deps = (over: Partial<RelayerDeps> = {}): RelayerDeps => ({
  db, pool, client: pub as never, chain, account, vault: VAULT, executor: EXECUTOR, court: COURT, confirmations: 2, rebroadcastMs: 0, ...over,
});
const relay = (over: Partial<RelayerDeps> = {}) => relayOnce(deps(over));
const keep = () => keepOnce({ db, client: pub as never, account, vault: VAULT, executor: EXECUTOR, court: COURT });

async function judge(id: bigint) {
  await db.update(cases).set({ evidenceDeadline: new Date(Date.now() - 1000) }).where(and(eq(cases.agreementId, id), eq(cases.round, 1)));
  await markDueCasesReady(db);
  const r = await processNextCase({
    db, store: new FsBlobStore(process.env.BLOB_DIR!), keys: new LocalKeyWrapper(Buffer.from(process.env.EVIDENCE_MASTER_KEY!, 'base64')),
    actor: 'system:judge', model: new FakeJudge(), owner: 'e2e',
    panel: { round1: { size: 3, maxRuns: 6, reviewSpread: 50, warmCache: false }, round2: { size: 5, maxRuns: 10, reviewSpread: 50, warmCache: false } },
    leaseMs: 60_000, maxAttempts: 3, retryBaseMs: 60_000,
  });
  if (r?.agreementId !== id || r.outcome.status !== 'opinion_stored') throw new Error(`judge did not store an opinion for ${id}`);
}

const { p, c } = await loggedIn();
const [A, B, C, D, E, F, W] = await createAgreements(p, c, 7, 'Logo design') as bigint[] as [bigint, bigint, bigint, bigint, bigint, bigint, bigint];
for (const id of [A, B, C, D, E, W]) await send(providerAcct, VAULT, vaultAbi, 'markDelivered', [id]);
for (const id of [A, B, C, D, W]) await send(clientAcct, VAULT, vaultAbi, 'openDispute', [id]);
await mine(3);
await until('five cases open', async () => (await Promise.all([A, B, C, D, W].map(getCase))).every(Boolean));
// E stays Delivered (review window), F stays Funded (delivery deadline), D stays Disputed (verdict timeout).

console.log('\n=== R: send, confirm, ruled');
await judge(A);
await sign();
const r1 = await relay();
const [ra] = await rows(A);
expect(r1.locked && r1.sent === 1 && ra!.status === 'sent' && ra!.txHash && ra!.rawTx && ra!.txNonce === 0, 'sent: tx hash, raw tx and nonce recorded');
const r2 = await relay();
expect(r2.confirmed === 0 && (await rows(A))[0]!.status === 'sent', 'not confirmed before 2 confirmations');
await mine(2);
const r3 = await relay();
const [ra2] = await rows(A);
expect(r3.confirmed === 1 && ra2!.status === 'confirmed' && ra2!.confirmedAt, 'confirmed after 2 confirmations');
await settled('A ruled', async () => (await getCase(A))?.status === 'ruled');
expect((await agreement(A))!.state === 'Ruled', 'chain: Ruled; case ruled');

console.log('\n=== C: crash between storing and broadcasting');
await judge(B);
await sign();
let crashed = false;
try { await relay({ hooks: { afterRecord: async () => { throw new Error('crash'); } } }); } catch { crashed = true; }
const [rb] = await rows(B);
const receipt = await pub.getTransactionReceipt({ hash: rb!.txHash as Hex }).catch(() => null);
expect(crashed && rb!.status === 'sent' && rb!.txNonce === 1 && !receipt, 'crashed after storing: row sent, nothing on chain');
const lockFree = await pool.query<{ ok: boolean }>("select pg_try_advisory_lock(hashtext($1)) as ok", [`tribunal:relayer:${account.address.toLowerCase()}`]);
await pool.query("select pg_advisory_unlock(hashtext($1))", [`tribunal:relayer:${account.address.toLowerCase()}`]);
expect(lockFree.rows[0]!.ok, 'the lock was released by the crash');
await relay();                       // follows the sent row: no receipt, nonce unused -> rebroadcast the same bytes
await mine(3);
await relay();
const [rb2] = await rows(B);
expect(rb2!.status === 'confirmed' && rb2!.txHash === rb!.txHash, 'rebroadcast the same transaction (same hash), confirmed');
await settled('B ruled', async () => (await getCase(B))?.status === 'ruled');
expect(true, 'B ruled');

console.log('\n=== E: expired verdict re-signed; dropped tx requeued');
await judge(C);
await sign(60);
await warp(120);
const re = await relay();
const [rc1] = await rows(C);
expect(re.failed === 1 && re.sent === 0 && rc1!.status === 'failed' && rc1!.lastError === 'would revert: Expired', 'expired verdict not sent');
expect((await getCase(C))!.status === 'opinion_stored', 'case back to opinion_stored for re-signing');
expect((await sign()).signed === 1 && (await rows(C)).length === 2, 'signed again: a second outbox row');
try { await relay({ hooks: { afterRecord: async () => { throw new Error('crash'); } } }); } catch { /* crash */ }
const [, rc2] = await rows(C);
const wallet = createWalletClient({ account, chain, transport: http(RPC) });
await wallet.sendTransaction({ to: account.address, value: 0n, nonce: rc2!.txNonce! });   // something else takes the nonce
await mine();
const rq = await relay();
expect(rq.requeued === 1 && rq.sent === 1 && (await rows(C))[1]!.status === 'sent', 'nonce used by another tx: requeued and sent again in the same pass');
await mine(3);
await relay();
const rc3 = (await rows(C))[1]!;
expect(rc3.status === 'confirmed' && rc3.txNonce === rc2!.txNonce! + 1 && rc3.txHash !== rc2!.txHash, 'sent again with a new nonce, confirmed');
await settled('C ruled', async () => (await getCase(C))?.status === 'ruled');
expect(true, 'C ruled');

console.log('\n=== L: one relayer per account');
const held = await pool.connect();
await held.query("select pg_advisory_lock(hashtext($1))", [`tribunal:relayer:${account.address.toLowerCase()}`]);
const rl = await relay();
await held.query("select pg_advisory_unlock(hashtext($1))", [`tribunal:relayer:${account.address.toLowerCase()}`]);
held.release();
expect(!rl.locked && rl.sent === 0, 'second relayer skipped while the lock is held');

console.log('\n=== W: the worker process');
await judge(W);
const w = spawn('./node_modules/.bin/tsx', ['src/index.ts'], {
  env: { ...process.env, NODE_ENV: 'development', VERDICT_SIGNER: 'local', VERDICT_SIGNER_KEY: SIGNER_KEY, VERDICT_EXECUTOR_ADDRESS: EXECUTOR,
    VERDICT_POLL_MS: '300', RELAYER_KEY, RELAYER_CONFIRMATIONS: '1', RELAYER_POLL_MS: '300', FEED_CONFIRMATIONS: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
w.stdout.on('data', (b) => { out += b; }); w.stderr.on('data', (b) => { out += b; });
await until('W sent', async () => (await rows(W)).some((r) => r.status === 'sent' || r.status === 'confirmed'));
const miner = setInterval(() => { mine().catch(() => {}); }, 500);
await until('W ruled', async () => (await getCase(W))?.status === 'ruled');
await until('W confirmed', async () => (await rows(W))[0]?.status === 'confirmed');
clearInterval(miner);
expect(/"msg":"relayer started"/.test(out) && /"msg":"transaction confirmed"/.test(out), 'worker signed, relayed and confirmed W; case ruled');
w.kill('SIGTERM');
const code = await new Promise<number | null>((r) => w.on('exit', r));
expect(code === 0 && /"msg":"worker stopped"/.test(out), 'worker stops cleanly');

console.log('\n=== K: keeper');
const k0 = await keep();
expect(k0.queued === 0, 'nothing due yet (appeal, review, deadline and timeout windows still open)');
await warp(15 * 86400);
await until('indexer at the new time', async () => true);
const k1 = await keep();
const kinds = async (id: bigint) => (await rows(id)).filter((r) => r.kind !== 'submitVerdict').map((r) => r.kind);
expect(k1.queued === 7, `seven settlements queued (got ${k1.queued})`);
expect((await Promise.all([A, B, C, W].map(kinds))).every((k) => k.length === 1 && k[0] === 'settleRuling'), 'settleRuling for A, B, C, W');
expect((await kinds(D))[0] === 'timeoutSplit' && (await kinds(E))[0] === 'claimAfterReview' && (await kinds(F))[0] === 'refundUndelivered', 'timeoutSplit D, claimAfterReview E, refundUndelivered F');
expect((await keep()).queued === 0, 'a second pass queues nothing more');
const ks = await relay();
await mine(3);
const kc = await relay();
expect(ks.sent === 7 && kc.confirmed === 7, 'all seven sent and confirmed');
await settled('all settled', async () => (await Promise.all([A, B, C, D, E, F, W].map(agreement))).every((a) => a?.state === 'Resolved'));
expect(true, 'chain: all seven Resolved');
await settled('D case obsolete', async () => (await getCase(D))?.status === 'obsolete');
expect(true, 'D case obsolete after the timeout split');

await pool.end();
console.log('\nALL RELAYER AND KEEPER CHECKS PASSED');
