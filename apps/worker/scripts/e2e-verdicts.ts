// Verdict signer against the local stack (anvil + Ponder + API + change-feed worker). Fresh chain.
//   A: wrong key signs nothing; the right local key signs; relayed by a stranger; chain accepts; case ruled; API serves the opinion
//   B: KMS signer (fake KMS returning high-s DER) -> the executor accepts it
//   T: tampered opinion -> signer refuses, case failed, nothing queued
//   Z: chain already ruled -> nothing signed; the feed then marks the case ruled
//   S: the worker process itself, with VERDICT_SIGNER=local, signs and queues
// Opinions come from the judge with fake judges. Run from apps/worker with the API's BLOB_DIR and EVIDENCE_MASTER_KEY.
import { spawn } from 'node:child_process';
import { and, eq } from 'drizzle-orm';
import { parseAbi, type Address, type Hex } from 'viem';
import { cases, chainAgreement, createDb, markDueCasesReady, opinions, outbox } from '@repo/db';
import { LocalKeyWrapper } from '@repo/shared';
import { KmsVerdictSigner, LocalVerdictSigner } from '@repo/signer';
import { FsBlobStore } from '@repo/storage';
import { fakeKms } from '../../../packages/signer/src/testing.js';
import { expect } from '../../api/scripts/_client.js';
import { VAULT, clientAcct, createAgreements, loggedIn, providerAcct, pub, send, strangerAcct, vaultAbi } from '../../api/scripts/_chain.js';
import { FakeJudge } from '../../judge/src/model.js';
import { processNextCase } from '../../judge/src/process.js';
import { signDueVerdicts, type VerdictPayload } from '../src/verdicts.js';

const EXECUTOR = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512' as Address;
const KEY0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;   // anvil 0: the local deploy's verdict signer
const KEY1 = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;   // anvil 1: not the signer
const CHAIN_ID = 84532;
const { db, pool } = createDb(process.env.DATABASE_URL!);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | false | null>, tries = 80): Promise<T> {
  for (let i = 0; i < tries; i++) { const v = await fn(); if (v) return v; await sleep(500); }
  throw new Error(`timed out waiting for: ${what}`);
}
const mine = (n = 5) => pub.request({ method: 'anvil_mine' as any, params: ['0x' + n.toString(16)] as any });
const getCase = async (id: bigint) => (await db.select().from(cases).where(and(eq(cases.agreementId, id), eq(cases.round, 1))))[0];
const outboxOf = async (id: bigint) => db.select().from(outbox).where(eq(outbox.agreementId, id));
const sign = (signer: LocalVerdictSigner | KmsVerdictSigner) =>
  signDueVerdicts({ db, client: pub as never, signer, chainId: CHAIN_ID, executor: EXECUTOR, ttlSec: 3600 });

/** Close the evidence window and let a fake panel decide: opinion stored at 50%. */
async function judge(id: bigint) {
  await db.update(cases).set({ evidenceDeadline: new Date(Date.now() - 1000) }).where(and(eq(cases.agreementId, id), eq(cases.round, 1)));
  await markDueCasesReady(db);
  const r = await processNextCase({
    db, store: new FsBlobStore(process.env.BLOB_DIR!), keys: new LocalKeyWrapper(Buffer.from(process.env.EVIDENCE_MASTER_KEY!, 'base64')),
    actor: 'system:judge', model: new FakeJudge(), owner: 'e2e',
    panel: { round1: { size: 3, maxRuns: 6, reviewSpread: 50, warmCache: false }, round2: { size: 5, maxRuns: 10, reviewSpread: 50, warmCache: false } },
    leaseMs: 60_000, maxAttempts: 3, retryBaseMs: 60_000,
  });
  if (r?.agreementId !== id || r.outcome.status !== 'opinion_stored') throw new Error(`judge did not store an opinion for ${id}: ${JSON.stringify(r?.outcome)}`);
}

const execAbi = parseAbi(['struct Verdict { uint256 agreementId; uint8 round; uint8 clientPct; bytes32 reasoningHash; uint48 validUntil; }',
  'function submitVerdict(Verdict verdict, bytes signature)']);
/** What the relayer will do in step 8: anyone may submit a signed verdict. */
async function relay(p: VerdictPayload) {
  const v = p.verdict;
  await send(strangerAcct, EXECUTOR, execAbi, 'submitVerdict',
    [{ agreementId: BigInt(v.agreementId), round: v.round, clientPct: v.clientPct, reasoningHash: v.reasoningHash, validUntil: v.validUntil }, p.signature]);
}

const { p, c } = await loggedIn();
const [A, B, T, Z, S] = await createAgreements(p, c, 5, 'Translation') as [bigint, bigint, bigint, bigint, bigint];
for (const id of [A, B, T, Z, S]) {
  await send(providerAcct, VAULT, vaultAbi, 'markDelivered', [id]);
  await send(clientAcct, VAULT, vaultAbi, 'openDispute', [id]);
}
await mine();
await until('five cases open', async () => (await Promise.all([A, B, T, Z, S].map(getCase))).every(Boolean));

console.log('\n=== A: local key, relayed, ruled');
await judge(A);
const wrong = await sign(new LocalVerdictSigner(KEY1));
expect(wrong.notSigner === true && wrong.signed === 0 && wrong.onChainSigner === '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', 'a key the executor does not trust signs nothing');
expect((await getCase(A))!.status === 'opinion_stored' && (await outboxOf(A)).length === 0, 'case untouched, nothing queued');
const head = Number((await pub.getBlock()).timestamp);
const ra = await sign(new LocalVerdictSigner(KEY0));
const ca = (await getCase(A))!;
const [oa] = await outboxOf(A);
const pa = oa!.payload as VerdictPayload;
expect(ra.signed === 1 && ca.status === 'verdict_queued', 'the executor\'s key signs; case verdict_queued');
expect(oa!.kind === 'submitVerdict' && oa!.status === 'queued' && oa!.dedupeKey === `verdict:${A}:1:${pa.verdict.validUntil}`, 'one outbox row, queued');
expect(pa.verdict.clientPct === 50 && pa.verdict.reasoningHash === ca.reasoningHash && pa.signer === '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', 'payload: split, reasoning hash, signer');
expect(Math.abs(pa.verdict.validUntil - head - 3600) <= 5 && ca.verdictValidUntil!.getTime() === pa.verdict.validUntil * 1000, 'valid for the TTL from chain time; recorded on the case');
expect((await sign(new LocalVerdictSigner(KEY0))).signed === 0 && (await outboxOf(A)).length === 1, 'a second pass signs nothing more');
await relay(pa);
await mine();
await until('A ruled', async () => (await getCase(A))?.status === 'ruled');
const [agA] = await db.select().from(chainAgreement).where(eq(chainAgreement.id, A));
expect(agA!.state === 'Ruled' && agA!.clientPct === 50, 'chain: Ruled at 50%');
const op = await c.call('GET', `/agreements/${A}/opinion/1`);
expect(op.status === 200 && op.json.reasoningHash === ca.reasoningHash, 'API now serves the opinion, matching the on-chain hash');

console.log('\n=== B: KMS signer (high-s from KMS)');
await judge(B);
const kms = fakeKms(KEY0, { highS: true });
const rb = await sign(new KmsVerdictSigner('alias/tribunal-verdict', kms));
const [ob] = await outboxOf(B);
expect(rb.signed === 1 && kms.signs === 1, 'signed through KMS');
await relay(ob!.payload as VerdictPayload);
await mine();
await until('B ruled', async () => (await getCase(B))?.status === 'ruled');
expect(true, 'executor accepted the KMS signature (normalised to low-s)');

console.log('\n=== T: tampered opinion');
await judge(T);
const ct = (await getCase(T))!;
await db.update(opinions).set({ canonical: (await db.select().from(opinions).where(eq(opinions.reasoningHash, ct.reasoningHash!)))[0]!.canonical.replace('"clientPct":50', '"clientPct":100') })
  .where(eq(opinions.reasoningHash, ct.reasoningHash!));
const rt = await sign(new LocalVerdictSigner(KEY0));
const ct2 = (await getCase(T))!;
expect(rt.refused === 1 && rt.signed === 0, 'refused');
expect(ct2.status === 'failed' && ct2.lastError === 'signer refused: stored opinion does not hash to the reasoning hash', `case failed: ${ct2.lastError}`);
expect((await outboxOf(T)).length === 0, 'nothing queued');

console.log('\n=== Z: chain already ruled');
await judge(Z);
const cz = (await getCase(Z))!;
const direct = { agreementId: Z, round: 1, clientPct: 50, reasoningHash: cz.reasoningHash as Hex, validUntil: Number((await pub.getBlock()).timestamp) + 600 };
const sig = await new LocalVerdictSigner(KEY0).signVerdict({ chainId: CHAIN_ID, executor: EXECUTOR }, direct);
await send(strangerAcct, EXECUTOR, execAbi, 'submitVerdict', [direct, sig]);   // ruled on chain before our signer runs
await until('indexer sees the ruling', async () => (await db.select().from(chainAgreement).where(eq(chainAgreement.id, Z)))[0]?.state === 'Ruled');
const rz = await sign(new LocalVerdictSigner(KEY0));
expect(rz.signed === 0 && rz.waiting === 1 && (await outboxOf(Z)).length === 0 && (await getCase(Z))!.status === 'opinion_stored', 'nothing signed while the chain is not waiting for it');
await mine();
await until('Z ruled by the feed', async () => (await getCase(Z))?.status === 'ruled');
expect(true, 'feed moved it to ruled');

console.log('\n=== S: the worker process signs');
await judge(S);
const w = spawn('./node_modules/.bin/tsx', ['src/index.ts'], {
  env: { ...process.env, VERDICT_SIGNER: 'local', VERDICT_SIGNER_KEY: KEY0, VERDICT_EXECUTOR_ADDRESS: EXECUTOR, VERDICT_POLL_MS: '300', NODE_ENV: 'development' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
w.stdout.on('data', (b) => { out += b; }); w.stderr.on('data', (b) => { out += b; });
await until('S queued by the worker', async () => (await getCase(S))?.status === 'verdict_queued');
expect((await outboxOf(S)).length === 1 && /"msg":"verdict signed and queued"/.test(out) && /"kind":"local"/.test(out), 'worker signed S and logged it');
w.kill('SIGTERM');
const code = await new Promise<number | null>((r) => w.on('exit', r));
expect(code === 0 && /"msg":"worker stopped"/.test(out), 'worker stops cleanly');

await pool.end();
console.log('\nALL VERDICT SIGNER CHECKS PASSED');
