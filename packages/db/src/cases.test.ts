// Runs against a real Postgres (DATABASE_URL): `pnpm --filter @repo/db test:db`.
// Uses agreement ids far above anything a local chain creates, and deletes them afterwards.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { and, eq, gte } from 'drizzle-orm';
import { cases, judgeRuns, opinions } from './schema/app.js';
import { CaseTransitionError, claimCase, createDb, deferCase, markDueCasesReady, openCase, renewLease, storeOpinion, transitionCase } from './index.js';

const { db, pool } = createDb(process.env.DATABASE_URL!);
const BASE = 9_000_000_000n + BigInt(Math.floor(Math.random() * 1e6)) * 100n;
const HOUR = 3_600_000;
const tx = '0x' + 'ab'.repeat(32);
const open = (id: bigint, openedAt = new Date(), round: 1 | 2 = 1) =>
  openCase(db, { agreementId: id, round, openedAt, openedTx: tx, evidenceWindowMs: 72 * HOUR });
const statusOf = async (id: bigint, round = 1) =>
  (await db.select({ s: cases.status }).from(cases).where(and(eq(cases.agreementId, id), eq(cases.round, round))))[0]?.s;

/** Drizzle wraps the Postgres error; the constraint name and message live on `cause`. */
const pgRejects = (re: RegExp) => (e: unknown) => {
  const c = (e as { cause?: { message?: string; constraint?: string } }).cause;
  return re.test(`${c?.constraint ?? ''} ${c?.message ?? ''}`);
};

async function cleanup() {
  await db.delete(judgeRuns).where(gte(judgeRuns.agreementId, BASE));
  await db.delete(cases).where(gte(cases.agreementId, BASE));
  await db.delete(opinions).where(gte(opinions.agreementId, BASE));
}
before(cleanup);
after(async () => { await cleanup(); await pool.end(); });

test('openCase is idempotent and sets the evidence deadline', async () => {
  const openedAt = new Date('2026-12-01T00:00:00Z');
  assert.equal(await open(BASE + 1n, openedAt), true);
  assert.equal(await open(BASE + 1n, new Date()), false, 'replay changes nothing');
  const [row] = await db.select().from(cases).where(eq(cases.agreementId, BASE + 1n));
  assert.equal(row!.status, 'waiting_evidence');
  assert.equal(row!.evidenceDeadline.toISOString(), '2026-12-04T00:00:00.000Z');
  assert.equal(row!.openedAt.toISOString(), openedAt.toISOString());
});

test('disallowed moves throw; moves from the wrong state return null', async () => {
  await open(BASE + 2n);
  await assert.rejects(transitionCase(db, BASE + 2n, 1, 'waiting_evidence', 'verdict_queued'), CaseTransitionError);
  await assert.rejects(transitionCase(db, BASE + 2n, 1, 'ruled', 'ready'), CaseTransitionError);
  assert.equal(await transitionCase(db, BASE + 2n, 1, 'ready', 'judging'), null, 'case is not ready yet');
  assert.equal(await statusOf(BASE + 2n), 'waiting_evidence');
});

test('racing the same move: exactly one wins', async () => {
  await open(BASE + 3n);
  const results = await Promise.all(Array.from({ length: 8 }, () => transitionCase(db, BASE + 3n, 1, 'waiting_evidence', 'ready')));
  assert.equal(results.filter(Boolean).length, 1);
});

test('markDueCasesReady: past deadline or both parties ready', async () => {
  const now = new Date();
  await open(BASE + 10n, new Date(now.getTime() - 73 * HOUR));   // deadline passed
  await open(BASE + 11n, now);                                    // window open
  await open(BASE + 12n, now);                                    // window open, both ready
  await open(BASE + 13n, now);                                    // only the client ready
  const both = new Date();
  await db.update(cases).set({ clientReadyAt: both, providerReadyAt: both }).where(eq(cases.agreementId, BASE + 12n));
  await db.update(cases).set({ clientReadyAt: both }).where(eq(cases.agreementId, BASE + 13n));
  const moved = (await markDueCasesReady(db, now)).map((c) => c.agreementId).filter((id) => id >= BASE + 10n).sort();
  assert.deepEqual(moved, [BASE + 10n, BASE + 12n]);
  assert.equal(await statusOf(BASE + 11n), 'waiting_evidence');
  assert.equal(await statusOf(BASE + 13n), 'waiting_evidence');
});

test('claimCase: concurrent workers never share a case; expired leases are taken over', async () => {
  // Park every other test's ready case so only ours is claimable.
  await db.update(cases).set({ status: 'obsolete' }).where(and(gte(cases.agreementId, BASE), eq(cases.status, 'ready')));
  await open(BASE + 20n, new Date(Date.now() - 100 * HOUR));
  await transitionCase(db, BASE + 20n, 1, 'waiting_evidence', 'ready');

  const now = new Date();
  const got = await Promise.all(['w1', 'w2', 'w3'].map((w) => claimCase(db, w, 10 * 60_000, now)));
  const mine = got.filter((c) => c && c.agreementId >= BASE);
  assert.equal(mine.length, 1, 'one worker holds it');
  assert.equal(mine[0]!.status, 'judging');
  assert.equal(mine[0]!.attempts, 1);

  const stillLeased = await claimCase(db, 'w9', 10 * 60_000, new Date(now.getTime() + 60_000));
  assert.ok(!stillLeased || stillLeased.agreementId < BASE, 'live lease is respected');

  const later = new Date(now.getTime() + 11 * 60_000);
  const taken = await claimCase(db, 'w9', 10 * 60_000, later);
  assert.equal(taken?.agreementId, BASE + 20n, 'expired lease taken over');
  assert.equal(taken?.leaseOwner, 'w9');
  assert.equal(taken?.attempts, 2);
});

test('happy path to ruled, with the opinion foreign key enforced', async () => {
  const id = BASE + 30n;
  await open(id);
  await transitionCase(db, id, 1, 'waiting_evidence', 'ready');
  await transitionCase(db, id, 1, 'ready', 'judging', { leaseOwner: 't', leaseUntil: new Date(Date.now() + HOUR) });

  await assert.rejects(
    transitionCase(db, id, 1, 'judging', 'opinion_stored', { clientPct: 40, reasoningHash: '0x' + '00'.repeat(32) }),
    pgRejects(/foreign key/i), 'unknown opinion hash refused');

  const hash = await storeOpinion(db, {
    version: 1, agreementId: id.toString(), round: 1, clientPct: 40, termsHash: '0x' + 'aa'.repeat(32),
    summary: 's', reasoning: 'r', findings: [], evidenceConsidered: [], issuedAt: new Date().toISOString(),
  }, 'test');
  assert.ok(await transitionCase(db, id, 1, 'judging', 'opinion_stored', { clientPct: 40, reasoningHash: hash, leaseOwner: null, leaseUntil: null }));
  assert.ok(await transitionCase(db, id, 1, 'opinion_stored', 'verdict_queued', { verdictValidUntil: new Date(Date.now() + 24 * HOUR) }));
  assert.ok(await transitionCase(db, id, 1, 'verdict_queued', 'opinion_stored'), 'expired verdict goes back for re-signing');
  assert.ok(await transitionCase(db, id, 1, 'opinion_stored', 'verdict_queued'));
  assert.ok(await transitionCase(db, id, 1, 'verdict_queued', 'ruled', { rulingTx: tx, ruledAt: new Date() }));
  await assert.rejects(transitionCase(db, id, 1, 'ruled', 'obsolete'), CaseTransitionError, 'ruled is terminal');
});

test('database constraints reject impossible values', async () => {
  await assert.rejects(open(BASE + 40n, new Date(), 3 as 1), pgRejects(/cases_round/));
  await open(BASE + 41n);
  await assert.rejects(transitionCase(db, BASE + 41n, 1, 'waiting_evidence', 'ready', { clientPct: 101 }), pgRejects(/cases_client_pct/));
  await assert.rejects(db.insert(judgeRuns).values({
    id: 'x-' + BASE, agreementId: BASE + 99n, round: 1, role: 'panel', seat: 0, attempt: 1,
    model: 'm', promptVersion: 'v', manifestHash: 'h', status: 'ok',
  }), pgRejects(/foreign key/i), 'run for a case that does not exist');
});

test('leases: only the holder renews, finishes or defers a case', async () => {
  const id = BASE + 60n;
  await open(id);
  await transitionCase(db, id, 1, 'waiting_evidence', 'ready');
  await db.update(cases).set({ status: 'judging', leaseOwner: 'A', leaseUntil: new Date(Date.now() + HOUR) }).where(eq(cases.agreementId, id));

  assert.equal(await renewLease(db, id, 1, 'B', new Date(Date.now() + 2 * HOUR)), false, 'not the holder');
  assert.equal(await renewLease(db, id, 1, 'A', new Date(Date.now() + 2 * HOUR)), true);
  assert.equal(await transitionCase(db, id, 1, 'judging', 'failed', {}, { leaseOwner: 'B' }), null, 'a judge that lost the lease cannot finish');
  assert.equal(await statusOf(id), 'judging');

  const until = new Date(Date.now() + 5 * 60_000);
  assert.equal(await deferCase(db, id, 1, 'B', until, 'x'), false);
  assert.equal(await deferCase(db, id, 1, 'A', until, 'no quorum: 1 of 3 valid'), true);
  const [row] = await db.select().from(cases).where(eq(cases.agreementId, id));
  assert.deepEqual([row!.status, row!.leaseOwner, row!.leaseUntil?.toISOString(), row!.lastError],
    ['judging', null, until.toISOString(), 'no quorum: 1 of 3 valid'], 'parked until the retry time');
  assert.equal(await transitionCase(db, id, 1, 'judging', 'failed', {}, { leaseOwner: 'A' }), null, 'a deferred case has no holder');
});
