import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exhibits } from './exhibits';
import { money, parseAmount, split, timeLeft } from './format';
import { listStatus, nextDate, nextStep, totals } from './next-step';
import type { Agreement, CaseRound, Role, State, Summary } from './types';

const DAY = 86_400;
const w = { reviewSeconds: 7 * DAY, appealSeconds: 2 * DAY, deadlineGraceSeconds: 3 * DAY };
const names = { client: 'Alder', provider: 'Mara' };
const T = 1_800_000_000;
const sum = (state: State, role: Role, over: Partial<Summary> = {}): Summary => ({
  id: '1', role, client: '0xc', provider: '0xp', amount: '400000000', deadline: T, termsHash: '0x', title: 't', state, stateAt: T,
  clientPct: null, settleReason: null, toClient: null, toProvider: null, createdTx: '0x', ...over,
});
const round = (over: Partial<CaseRound> = {}): CaseRound => ({
  round: 1, stage: 'collecting_evidence', openedAt: new Date(T * 1000).toISOString(), evidenceDeadline: new Date((T + 3 * DAY) * 1000).toISOString(),
  ready: { client: false, provider: false }, expectedRulingBy: null, rulingDeadline: new Date((T + 14 * DAY) * 1000).toISOString(),
  ifNoRuling: 'split_50_50', ruling: null, ...over,
});
const ids = (a: Summary, now: number, r: CaseRound | null = null) => nextStep(a, names, w, r, now).actions.map((x) => x.id);

test('amounts are exact', () => {
  assert.equal(money('400000000'), '400');
  assert.equal(money('1250500000'), '1,250.50');
  assert.equal(money('1'), '0.000001');
  assert.equal(parseAmount('1,250.5'), 1250500000n);
  assert.equal(parseAmount('0.000001'), 1n);
  for (const bad of ['', '-1', '1e3', '1.0000001', '1,2', 'abc', '1.']) assert.equal(parseAmount(bad), null, bad);
});
test('split rounds like the vault: the client down, the provider gets the rest', () => {
  assert.deepEqual(split('101', 50), { client: 50n, provider: 51n });
  assert.deepEqual(split('100', 0), { client: 0n, provider: 100n });
});
test('time left rounds down', () => {
  assert.equal(timeLeft(T + 7 * DAY - 1, T), '6 days');
  assert.equal(timeLeft(T + DAY + 10, T), '24 hours');
  assert.equal(timeLeft(T + 60, T), '1 minute');
});

test('funded: only actions the vault would allow', () => {
  assert.deepEqual(ids(sum('Funded', 'provider'), T - 5), ['deliver']);
  assert.deepEqual(ids(sum('Funded', 'client'), T), ['release']);                    // deadline itself: dispute is TooEarly
  assert.deepEqual(ids(sum('Funded', 'client'), T + 1), ['dispute', 'release']);
  assert.ok(!ids(sum('Funded', 'client'), T + 3 * DAY).includes('refundUndelivered')); // grace end itself: TooEarly
  assert.deepEqual(ids(sum('Funded', 'client'), T + 3 * DAY + 1), ['refundUndelivered', 'dispute']);
});
test('delivered: dispute only inside the review window, claim only after it', () => {
  assert.deepEqual(ids(sum('Delivered', 'client'), T + 7 * DAY), ['release', 'dispute']);
  assert.deepEqual(ids(sum('Delivered', 'client'), T + 7 * DAY + 1), ['release']);
  assert.deepEqual(ids(sum('Delivered', 'provider'), T + 7 * DAY), []);
  assert.deepEqual(ids(sum('Delivered', 'provider'), T + 7 * DAY + 1), ['claimAfterReview']);
});
test('disputed: evidence is open until this side is done', () => {
  const s = (r: CaseRound | null, now = T) => nextStep(sum('Disputed', 'client'), names, w, r, now);
  assert.equal(s(null).evidence, 'closed');
  assert.equal(s(round()).evidence, 'open');
  assert.equal(s(round({ ready: { client: true, provider: false } })).evidence, 'closed');
  assert.equal(s(round({ ready: { client: false, provider: true } })).evidence, 'open');
  assert.equal(s(round({ ready: { client: true, provider: true } })).heading, 'The judges are reading the case');
  assert.equal(s(round({ stage: 'deliberating' })).actions.length, 0);
  assert.deepEqual(s(round({ stage: 'under_review' }), T + 14 * DAY + 1).actions.map((x) => x.id), ['timeoutSplit']);
});
test('ruled: each side reads its own share; payout only after the appeal window', () => {
  const r = (role: Role) => sum('Ruled', role, { clientPct: 30 });
  assert.match(nextStep(r('client'), names, w, null, T).heading, /120 USDC/);
  assert.match(nextStep(r('provider'), names, w, null, T).heading, /280 USDC/);
  assert.ok(!ids(r('client'), T + 2 * DAY).includes('settleRuling'));
  assert.ok(ids(r('client'), T + 2 * DAY + 1).includes('settleRuling'));
});
test('every irreversible action says so first', () => {
  const all = [
    ...nextStep(sum('Delivered', 'client'), names, w, null, T).actions,
    ...nextStep(sum('Funded', 'client'), names, w, null, T + 9 * DAY).actions,
    ...nextStep(sum('Disputed', 'client'), names, w, round(), T).actions,
  ];
  for (const x of all) assert.ok(x.confirm, x.id);
});
test('list status says whose turn it is', () => {
  assert.deepEqual(listStatus(sum('Delivered', 'client'), w, T + 1), { text: 'Your turn: 6 days left', yours: true });
  assert.equal(listStatus(sum('Delivered', 'provider'), w, T + 1).yours, false);
  assert.equal(listStatus(sum('Resolved', 'client', { clientPct: 50 }), w, T).text, 'Split');
});

test('exhibit numbers: by time, per side, and the same for both people', () => {
  const file = (id: string, by: string, at: number) => ({
    id, filename: `${id}.pdf`, submittedBy: by, mine: false, kind: 'file', mime: '', size: 1, sha256: '', status: 'committed', committedTx: '0x', stale: false,
    createdAt: new Date(at * 1000).toISOString(),
  });
  const base = {
    ...sum('Disputed', 'client'), terms: null, rulings: [],
    timeline: [{ kind: 'Created', actor: '0xc', data: null, at: T, tx: '0x1' }, { kind: 'Delivered', actor: '0xp', data: null, at: T + 10, tx: '0x2' }, { kind: 'DisputeOpened', actor: '0xc', data: null, at: T + 30, tx: '0x3' }],
    evidence: [file('late', '0xc', T + 50), file('work', '0xp', T + 20), file('reply', '0xp', T + 60)],
  } satisfies Agreement;
  const view = (a: Agreement) => exhibits(a).map((x) => `${x.label}:${x.title}`);
  assert.deepEqual(view(base), [
    'P1:Wrote and signed the terms', 'C1:Accepted the terms and paid in', 'P2:Marked the work as delivered', 'P3:work.pdf',
    'C2:Opened a dispute', 'C3:late.pdf', 'P4:reply.pdf',
  ]);
  assert.deepEqual(view({ ...base, role: 'provider' }), view(base));
});

test('dashboard totals count held money once, and only real payouts as received', () => {
  const t = totals([
    sum('Funded', 'provider'), sum('Ruled', 'client'), sum('Disputed', 'client'),
    sum('Resolved', 'provider', { toProvider: '300000000', toClient: '100000000' }), sum('Resolved', 'client', { toProvider: '400000000', toClient: '0' }),
  ]);
  assert.deepEqual(t, { heldForYou: 400000000n, heldByYou: 800000000n, received: 300000000n });
});

test('the date on the dashboard is the one the contract will act on', () => {
  assert.deepEqual(nextDate(sum('Delivered', 'client'), w), { label: 'Check by', at: T + 7 * DAY });
  assert.deepEqual(nextDate(sum('Ruled', 'client'), w), { label: 'Pays out', at: T + 2 * DAY });
  assert.equal(nextDate(sum('Disputed', 'client'), w), null);
});
