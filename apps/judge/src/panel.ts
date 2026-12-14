// The panel: several independent runs on the same case; the ruling is the median split.
//
// Rules:
// - `size` (odd) valid runs are needed. Runs that fail are replaced by new seats, up to `maxRuns` in all.
//   Fewer than `size` valid runs after that: no quorum, nothing is decided (the case is retried later).
// - The split is the median of the valid runs. With an odd count it is one of the panel's own splits.
// - If the splits are too far apart (max - min > reviewSpread), nothing is decided either: the panel
//   disagreed too much for a median to be meaningful, and a person should look at the case.
// - The written opinion is that of the lowest seat whose split equals the median: reasoning that argued
//   for exactly the split being ruled, rather than text stitched together after the fact.
import type { BuiltCase } from './case.js';
import type { JudgeModel } from './model.js';
import { runJudge, type JudgeRun } from './run.js';

export interface PanelOptions {
  size: number;          // valid runs needed; odd
  maxRuns: number;       // total runs allowed, including replacements
  reviewSpread: number;  // largest allowed (max - min) split difference, in percentage points
  warmCache: boolean;    // run the first seat alone so the others read the case from the prompt cache
}

export type PanelResult =
  | { outcome: 'decided'; clientPct: number; spread: number; chair: JudgeRun & { output: NonNullable<JudgeRun['output']> }; runs: JudgeRun[] }
  | { outcome: 'disagreement'; splits: number[]; spread: number; runs: JudgeRun[] }
  | { outcome: 'no_quorum'; valid: number; runs: JudgeRun[] };

export function median(sortedOdd: number[]): number {
  if (sortedOdd.length % 2 !== 1) throw new Error('median of an even count is not one of the values');
  return sortedOdd[(sortedOdd.length - 1) / 2]!;
}

/** `onRun` is called as each run finishes (to record it) before the panel moves on. */
export async function runPanel(
  model: JudgeModel, built: BuiltCase, o: PanelOptions,
  onRun: (run: JudgeRun) => Promise<void> = async () => {}, signal?: AbortSignal,
): Promise<PanelResult> {
  if (o.size < 1 || o.size % 2 !== 1) throw new Error(`panel size must be odd, got ${o.size}`);
  const runs: JudgeRun[] = [];
  let nextSeat = 0;
  const seats = async (n: number) => {
    const batch = Array.from({ length: n }, () => nextSeat++);
    await Promise.all(batch.map(async (seat) => {
      const r = await runJudge(model, built, seat, signal);
      runs.push(r);
      await onRun(r);
    }));
  };
  const valid = () => runs.filter((r) => r.status === 'ok');

  if (o.warmCache && o.size > 1) { await seats(1); await seats(o.size - 1); } else await seats(o.size);
  while (valid().length < o.size && runs.length < o.maxRuns && !signal?.aborted) {
    await seats(Math.min(o.size - valid().length, o.maxRuns - runs.length));
  }
  runs.sort((a, b) => a.seat - b.seat);

  const ok = valid();
  if (ok.length < o.size) return { outcome: 'no_quorum', valid: ok.length, runs };
  const splits = ok.map((r) => r.clientPct!).sort((a, b) => a - b);
  const spread = splits.at(-1)! - splits[0]!;
  if (spread > o.reviewSpread) return { outcome: 'disagreement', splits, spread, runs };
  const clientPct = median(splits);
  const chair = ok.find((r) => r.clientPct === clientPct)! as JudgeRun & { output: NonNullable<JudgeRun['output']> };
  return { outcome: 'decided', clientPct, spread, chair, runs };
}
