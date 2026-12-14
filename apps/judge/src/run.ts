// One judge run: render the case, call the model, check the answer, record the run.
//
// Every run is recorded, whatever happened, with the manifest hash and prompt version it was given:
//   ok       a valid answer; its split counts toward the panel
//   invalid  the model answered, but not acceptably (bad JSON, out of range, cut off, refused)
//   error    no answer at all (network, API error, timeout); worth retrying later
import Anthropic from '@anthropic-ai/sdk';
import { ulid } from 'ulid';
import { judgeRuns, type Db } from '@repo/db';
import type { BuiltCase } from './case.js';
import { ClaudeJudge, FakeJudge, type JudgeModel } from './model.js';
import { checkJudgeOutput, type JudgeOutput } from './output.js';
import { PROMPT_VERSION, SYSTEM_PROMPT, renderCase } from './prompt.js';

export interface JudgeRun {
  seat: number;
  model: string;
  status: 'ok' | 'invalid' | 'error';
  output: JudgeOutput | null;
  clientPct: number | null;
  rawText: string | null;
  error: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number;
}

/** Never throws for a model problem: the outcome is in the returned run. */
export async function runJudge(model: JudgeModel, built: BuiltCase, seat: number, signal?: AbortSignal): Promise<JudgeRun> {
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  const base = { seat, output: null, clientPct: null };
  let reply;
  try {
    reply = await model.call({ system: SYSTEM_PROMPT, content: renderCase(built), seat }, signal);
  } catch (e) {
    return { ...base, model: model.name, status: 'error', rawText: null, error: describe(e), inputTokens: null, outputTokens: null, latencyMs: ms() };
  }
  const r = { ...base, model: reply.model, rawText: reply.text || null, inputTokens: reply.inputTokens, outputTokens: reply.outputTokens, latencyMs: ms() };
  const invalid = (error: string): JudgeRun => ({ ...r, status: 'invalid', error });

  if (reply.stop === 'refusal') return invalid(reply.detail ?? 'refused');
  if (reply.stop === 'max_tokens') return invalid('answer cut off at the output limit');
  if (reply.stop !== 'end') return invalid(`stopped: ${reply.detail ?? 'unknown reason'}`);
  let json: unknown;
  try { json = JSON.parse(reply.text); } catch { return invalid('answer is not JSON'); }
  const checked = checkJudgeOutput(json, built);
  if (!checked.ok) return invalid(checked.errors.join('; '));
  return { ...r, status: 'ok', output: checked.output, clientPct: checked.output.clientPct, error: reply.detail ?? null };
}

function describe(e: unknown): string {
  if (e instanceof Anthropic.APIError) return `${e.constructor.name} ${e.status ?? ''}: ${e.message}`.trim();
  if (e instanceof Error) return `${e.name}: ${e.message}`;
  return String(e);
}

/** Append the run to judge_runs. `attempt` is the case attempt (cases.attempts) the run belongs to. */
export async function recordJudgeRun(db: Db, built: BuiltCase, attempt: number, role: 'panel' | 'chair', run: JudgeRun): Promise<string> {
  const id = ulid();
  await db.insert(judgeRuns).values({
    id, agreementId: built.agreementId, round: built.round, role, seat: run.seat, attempt,
    model: run.model, promptVersion: PROMPT_VERSION, manifestHash: built.manifestHash,
    status: run.status, clientPct: role === 'panel' ? run.clientPct : null,
    output: run.output, rawText: run.rawText, error: run.error,
    inputTokens: run.inputTokens, outputTokens: run.outputTokens, latencyMs: run.latencyMs,
  });
  return id;
}

/** The model the settings ask for. */
export function createJudgeModel(env: {
  JUDGE_PROVIDER: 'anthropic' | 'fake'; JUDGE_MODEL: string; JUDGE_EFFORT: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  JUDGE_MAX_TOKENS: number; JUDGE_TIMEOUT_MS: number; JUDGE_FALLBACK: boolean;
}): JudgeModel {
  if (env.JUDGE_PROVIDER === 'fake') return new FakeJudge();
  return new ClaudeJudge({
    model: env.JUDGE_MODEL, effort: env.JUDGE_EFFORT, maxTokens: env.JUDGE_MAX_TOKENS,
    timeoutMs: env.JUDGE_TIMEOUT_MS, fallback: env.JUDGE_FALLBACK,
  });
}
