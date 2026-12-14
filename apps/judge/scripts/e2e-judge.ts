// Judge service against the local stack (anvil + Ponder + API + change-feed worker), with fake judges.
//   B: panel disagrees              -> failed, needs review
//   C: no valid runs, twice         -> retried with backoff, then failed
//   D: lease taken over mid-panel   -> the first judge writes nothing; the service finishes it later
//   A: the real service process     -> opinion stored, hash verifies, runs recorded
// Run from apps/judge with the API's BLOB_DIR and EVIDENCE_MASTER_KEY.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { cases, createDb, judgeRuns, markDueCasesReady, opinions } from '@repo/db';
import { LocalKeyWrapper, Opinion, hashCanonical } from '@repo/shared';
import { FsBlobStore } from '@repo/storage';
import { expect } from '../../api/scripts/_client.js';
import { VAULT, clientAcct, createAgreements, loggedIn, providerAcct, pub, send, vaultAbi } from '../../api/scripts/_chain.js';
import { FakeJudge, type FakeAct } from '../src/model.js';
import { processNextCase, type JudgeDeps } from '../src/process.js';

const BLOB_DIR = process.env.BLOB_DIR!;
const { db, pool } = createDb(process.env.DATABASE_URL!);
const sha = (b: Buffer) => '0x' + createHash('sha256').update(b).digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | false | null>, tries = 80): Promise<T> {
  for (let i = 0; i < tries; i++) { const v = await fn(); if (v) return v; await sleep(500); }
  throw new Error(`timed out waiting for: ${what}`);
}
const getCase = async (id: bigint) => (await db.select().from(cases).where(and(eq(cases.agreementId, id), eq(cases.round, 1))))[0];
const runsOf = async (id: bigint) => db.select().from(judgeRuns).where(eq(judgeRuns.agreementId, id)).orderBy(judgeRuns.attempt, judgeRuns.seat);
const closeWindow = async (id: bigint) => {
  await db.update(cases).set({ evidenceDeadline: new Date(Date.now() - 1000) }).where(and(eq(cases.agreementId, id), eq(cases.round, 1)));
  await markDueCasesReady(db);
};
const deps = (script: Record<number, FakeAct>, o: Partial<JudgeDeps> & { delayMs?: number } = {}): JudgeDeps => ({
  db, store: new FsBlobStore(BLOB_DIR), keys: new LocalKeyWrapper(Buffer.from(process.env.EVIDENCE_MASTER_KEY!, 'base64')), actor: 'system:judge',
  model: new FakeJudge({ script, delayMs: o.delayMs }), owner: 'e2e-inproc',
  panel: { round1: { size: 3, maxRuns: 6, reviewSpread: 50, warmCache: true }, round2: { size: 5, maxRuns: 10, reviewSpread: 50, warmCache: true } },
  leaseMs: 60_000, maxAttempts: 3, retryBaseMs: 60_000, ...o,
});

const { p, c } = await loggedIn();
const [A, B, C, D] = await createAgreements(p, c, 4, 'Website copy') as [bigint, bigint, bigint, bigint];
for (const id of [A, B, C, D]) {
  await send(providerAcct, VAULT, vaultAbi, 'markDelivered', [id]);
  await send(clientAcct, VAULT, vaultAbi, 'openDispute', [id]);
}
await pub.request({ method: 'anvil_mine' as any, params: ['0x5'] as any });
await until('four cases open', async () => (await Promise.all([A, B, C, D].map(getCase))).every(Boolean));
const evidenceIds: string[] = [];
for (const [who, acct, text] of [[c, clientAcct, 'Pages 3-5 missing.'], [c, clientAcct, 'Asked twice, no reply.'], [p, providerAcct, 'All pages sent 1 Dec.']] as const) {
  const data = Buffer.from(text);
  const up = await who.upload(A, 'text/plain', data, 'note.txt');
  if (up.put?.status !== 200) throw new Error(`upload failed: ${JSON.stringify(up.slot?.json ?? up.put?.json)}`);
  await who.call('POST', `/agreements/${A}/evidence/${up.slot.json.id}/complete`, { sha256: sha(data) });
  await send(acct, VAULT, vaultAbi, 'commitEvidence', [A, sha(data)]);
  evidenceIds.push(up.slot.json.id);
}
await pub.request({ method: 'anvil_mine' as any, params: ['0x5'] as any });
await until('evidence committed', async () =>
  (await pool.query(`select count(*)::int n from app.evidence where agreement_id = $1 and status = 'committed'`, [A])).rows[0].n === 3);

console.log('\n=== B: the panel disagrees');
await closeWindow(B);
const b = await processNextCase(deps({ 0: 0, 1: 50, 2: 100 }));
const cb = await getCase(B);
expect(b?.agreementId === B && b.outcome.status === 'failed', 'outcome: failed');
expect(cb!.status === 'failed' && cb!.lastError === 'needs review: panel splits 0, 50, 100 are 100 points apart (limit 50)', `case failed: ${cb!.lastError}`);
expect(cb!.leaseOwner === null && cb!.reasoningHash === null, 'lease released, no opinion');
expect((await runsOf(B)).map((r) => r.clientPct).join() === '0,50,100', 'all three runs recorded');

console.log('\n=== C: no valid runs');
await closeWindow(C);
const allFail = { 0: 'error', 1: 'error', 2: 'invalid', 3: 'refuse', 4: 'error', 5: 'error' } as const;
const c1 = await processNextCase(deps(allFail, { maxAttempts: 2 }));
let cc = await getCase(C);
expect(c1?.outcome.status === 'retry', 'first attempt: retry later');
expect(cc!.status === 'judging' && cc!.leaseOwner === null && cc!.attempts === 1, 'parked: judging, no owner, attempt 1');
expect(Math.abs(cc!.leaseUntil!.getTime() - Date.now() - 60_000) < 5_000, 'retry in about a minute (backoff base)');
expect(/^no quorum: 0 of 3 valid runs/.test(cc!.lastError ?? ''), `reason kept: ${cc!.lastError}`);
expect(await processNextCase(deps({})) === null, 'not taken again before its retry time');
await db.update(cases).set({ leaseUntil: new Date(Date.now() - 1000) }).where(eq(cases.agreementId, C));
const c2 = await processNextCase(deps(allFail, { maxAttempts: 2 }));
cc = await getCase(C);
expect(c2?.attempt === 2 && cc!.status === 'failed' && /gave up after 2 attempts/.test(cc!.lastError ?? ''), `then failed: ${cc!.lastError}`);
const cr = await runsOf(C);
expect(cr.length === 12 && cr.filter((r) => r.attempt === 1).length === 6 && cr.every((r) => r.status !== 'ok'), '12 runs over 2 attempts, none valid');

console.log('\n=== D: lease taken over while the panel runs');
await closeWindow(D);
const slow = processNextCase(deps({}, { delayMs: 1500, leaseMs: 3000 }));
await until('D claimed', async () => (await getCase(D))?.leaseOwner === 'e2e-inproc');
await db.update(cases).set({ leaseOwner: 'thief', leaseUntil: new Date(Date.now() + 4000) }).where(eq(cases.agreementId, D));
const d = await slow;
const cd = await getCase(D);
expect(d?.outcome.status === 'lease_lost', 'outcome: lease_lost');
expect(cd!.status === 'judging' && cd!.leaseOwner === 'thief' && cd!.reasoningHash === null, 'case untouched: still the thief\'s, no opinion');

console.log('\n=== A (and D): the judge service');
await closeWindow(A);
const svc = spawn('./node_modules/.bin/tsx', ['src/index.ts'], {
  env: { ...process.env, JUDGE_PROVIDER: 'fake', JUDGE_POLL_MS: '300', JUDGE_WORKER_ID: 'e2e-service', NODE_ENV: 'development' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
svc.stdout.on('data', (b) => { out += b; });
svc.stderr.on('data', (b) => { out += b; });
const ca = await until('A opinion stored', async () => { const x = await getCase(A); return x?.status === 'opinion_stored' && x; });
expect(ca.clientPct === 67 && ca.manifestHash?.startsWith('0x') && ca.leaseOwner === null && ca.attempts === 1, `A: client gets ${ca.clientPct}%, lease cleared`);
const [op] = await db.select().from(opinions).where(eq(opinions.reasoningHash, ca.reasoningHash!));
expect(op && hashCanonical(op.canonical) === ca.reasoningHash, 'stored opinion hashes to the case\'s reasoningHash');
const opinion = Opinion.parse(JSON.parse(op!.canonical));
expect(opinion.agreementId === String(A) && opinion.round === 1 && opinion.clientPct === 67, 'opinion names its agreement, round and split');
expect(JSON.stringify(opinion.findings[0]!.evidence) === JSON.stringify(evidenceIds), 'findings cite evidence by id');
expect(opinion.evidenceConsidered.length === 3 && op!.createdBy === 'system:judge', 'all three files considered; written by system:judge');
const ar = await runsOf(A);
expect(ar.length === 3 && ar.every((r) => r.status === 'ok' && r.attempt === 1 && r.manifestHash === ca.manifestHash), '3 valid runs on the same manifest');

const cdd = await until('D finished after the thief\'s lease expired', async () => { const x = await getCase(D); return x?.status === 'opinion_stored' && x; });
expect(cdd.clientPct === 50 && cdd.attempts === 2, 'D: taken over and decided (attempt 2)');
expect(/"msg":"case processed"/.test(out) && /"msg":"evidence closed"|"msg":"case claimed"/.test(out), 'service logged its work');

svc.kill('SIGTERM');
const code = await new Promise<number | null>((r) => svc.on('exit', r));
expect(code === 0 && /"msg":"judge stopped"/.test(out), 'service stops cleanly on SIGTERM');
const failedB = await pool.query(`select count(*)::int n from app.judge_runs where agreement_id = $1`, [B]);
expect(failedB.rows[0].n === 3, 'service did not retry the failed case on its own');

await pool.end();
console.log('\nALL JUDGE SERVICE CHECKS PASSED');
