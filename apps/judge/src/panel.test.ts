import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeJudge, type FakeAct, type JudgeCall, type JudgeModel } from './model.js';
import { median, runPanel, type PanelOptions } from './panel.js';
import type { JudgeRun } from './run.js';
import { fixture } from './testing.js';

const P: PanelOptions = { size: 3, maxRuns: 6, reviewSpread: 50, warmCache: false };
const panel = async (script: Record<number, FakeAct>, o: Partial<PanelOptions> = {}) => {
  const recorded: JudgeRun[] = [];
  const r = await runPanel(new FakeJudge({ script }), fixture(), { ...P, ...o }, async (run) => { recorded.push(run); });
  return { r, recorded };
};
const seats = (runs: JudgeRun[]) => runs.map((x) => `${x.seat}:${x.status}${x.clientPct !== null ? ':' + x.clientPct : ''}`).join(' ');

test('median: the middle value of an odd count only', () => {
  assert.equal(median([10, 40, 70]), 40);
  assert.equal(median([0, 0, 5, 90, 100]), 5);
  assert.throws(() => median([10, 20]), /even/);
});

test('three agreeing seats decide; the opinion comes from the median seat', async () => {
  const { r, recorded } = await panel({ 0: 20, 1: 70, 2: 40 });
  assert.equal(r.outcome, 'decided');
  if (r.outcome !== 'decided') return;
  assert.equal(r.clientPct, 40);
  assert.equal(r.spread, 50, 'exactly at the limit still decides');
  assert.equal(r.chair.seat, 2);
  assert.equal(r.chair.output.clientPct, 40, 'its reasoning argued for the split being ruled');
  assert.equal(recorded.length, 3, 'every run reported');
});

test('ties for the median: the lowest seat writes', async () => {
  const { r } = await panel({ 0: 60, 1: 30, 2: 30 });
  assert.ok(r.outcome === 'decided' && r.clientPct === 30 && r.chair.seat === 1);
});

test('failed seats are replaced until enough are valid', async () => {
  const { r, recorded } = await panel({ 0: 10, 1: 'error', 2: 20, 3: 'error', 4: 'invalid', 5: 30 });
  assert.equal(seats(r.runs), '0:ok:10 1:error 2:ok:20 3:error 4:invalid 5:ok:30');
  assert.ok(r.outcome === 'decided' && r.clientPct === 20 && r.chair.seat === 2);
  assert.equal(recorded.length, 6);
});

test('no quorum when replacements run out; nothing is decided', async () => {
  const { r } = await panel({ 0: 10, 1: 'error', 2: 'refuse', 3: 'cutoff', 4: 'error', 5: 'invalid' });
  assert.equal(r.outcome, 'no_quorum');
  assert.ok(r.outcome === 'no_quorum' && r.valid === 1 && r.runs.length === 6);
});

test('a split panel goes to review instead of a median', async () => {
  const { r } = await panel({ 0: 0, 1: 50, 2: 100 });
  assert.equal(r.outcome, 'disagreement');
  assert.ok(r.outcome === 'disagreement' && r.spread === 100 && r.splits.join() === '0,50,100');
});

test('appeal panel of five', async () => {
  const { r } = await panel({ 0: 60, 1: 20, 2: 45, 3: 50, 4: 40 }, { size: 5, maxRuns: 10 });
  assert.ok(r.outcome === 'decided' && r.clientPct === 45 && r.chair.seat === 2 && r.runs.length === 5);
});

test('even panel sizes are refused', async () => {
  await assert.rejects(() => runPanel(new FakeJudge(), fixture(), { ...P, size: 2 }), /odd/);
});

test('warm cache: the first seat finishes before the others start', async () => {
  const log: string[] = [];
  const inner = new FakeJudge({ delayMs: 20 });
  const model: JudgeModel = {
    name: 'timed',
    async call(c: JudgeCall, s?: AbortSignal) { log.push(`start ${c.seat}`); const r = await inner.call(c, s); log.push(`end ${c.seat}`); return r; },
  };
  await runPanel(model, fixture(), { ...P, warmCache: true });
  assert.deepEqual(log.slice(0, 2), ['start 0', 'end 0']);
  assert.deepEqual(log.slice(2, 4).sort(), ['start 1', 'start 2']);
});

test('a stopped panel stops starting seats', async () => {
  const ac = new AbortController();
  ac.abort();
  const r = await runPanel(new FakeJudge({ script: { 0: 'error' } }), fixture(), P, async () => {}, ac.signal);
  assert.equal(r.outcome, 'no_quorum');
  assert.equal(r.runs.length, 3, 'no replacements after the stop');
});
