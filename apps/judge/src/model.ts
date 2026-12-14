// The model behind a judge seat. One call = one independent decision on one case.
//
// JudgeModel hides the provider: ClaudeJudge calls the Anthropic API; FakeJudge decides offline and
// deterministically from the rendered case, for tests and local runs. Neither validates the answer:
// runJudge (run.ts) does that, the same way for both.
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { JudgeOutput } from './output.js';

export interface JudgeCall {
  system: string;
  content: Anthropic.ContentBlockParam[];
  seat: number;
}

export interface JudgeReply {
  model: string;                 // the model that actually answered (a fallback may differ from the one asked)
  text: string;                  // the answer text (JSON, when all went well)
  stop: 'end' | 'max_tokens' | 'refusal' | 'other';
  detail?: string;               // refusal category, other stop reason, fallback note
  inputTokens: number;           // including cache reads and writes
  outputTokens: number;
}

export interface JudgeModel {
  readonly name: string;         // what runs are recorded under when the call fails before answering
  call(c: JudgeCall, signal?: AbortSignal): Promise<JudgeReply>;
}

export interface ClaudeJudgeOptions {
  model: string;
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  maxTokens: number;
  timeoutMs: number;
  fallback: boolean;
  client?: Anthropic;            // tests pass one with a stubbed fetch
}

// The JSON schema only: the answer is parsed and checked by runJudge, so an invalid answer is recorded
// rather than thrown away inside the SDK.
const FORMAT = { type: 'json_schema' as const, schema: betaZodOutputFormat(JudgeOutput).schema };

export class ClaudeJudge implements JudgeModel {
  readonly name: string;
  private readonly client: Anthropic;
  constructor(private readonly o: ClaudeJudgeOptions) {
    this.name = o.model;
    this.client = o.client ?? new Anthropic({ timeout: o.timeoutMs });   // credentials from env / `ant auth login`
  }

  async call(c: JudgeCall, signal?: AbortSignal): Promise<JudgeReply> {
    const stream = this.client.beta.messages.stream({
      model: this.o.model,
      max_tokens: this.o.maxTokens,
      system: c.system,
      messages: [{ role: 'user', content: c.content as Anthropic.Beta.BetaContentBlockParam[] }],
      thinking: { type: 'adaptive' },
      output_config: { effort: this.o.effort, format: FORMAT },
      // The whole case is the cacheable prefix: the other seats of the panel read it from cache.
      cache_control: { type: 'ephemeral' },
      ...(this.o.fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
    }, { signal });
    const msg = await stream.finalMessage();

    const text = msg.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
    const switched = msg.content.flatMap((b) => (b.type === 'fallback' ? [`${b.from.model} declined; ${b.to.model} answered`] : []));
    const u = msg.usage;
    const base = {
      model: msg.model,
      text,
      inputTokens: u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
      outputTokens: u.output_tokens,
    };
    switch (msg.stop_reason) {
      case 'end_turn': return { ...base, stop: 'end', ...(switched.length ? { detail: switched.join('; ') } : {}) };
      case 'max_tokens': return { ...base, stop: 'max_tokens' };
      case 'refusal': return { ...base, stop: 'refusal', detail: `refused (${msg.stop_details?.category ?? 'no category'})` };
      default: return { ...base, stop: 'other', detail: String(msg.stop_reason) };
    }
  }
}

export type FakeAct = number | 'invalid' | 'error' | 'refuse' | 'cutoff';

/**
 * Offline judge. By default every seat gives the share of evidence files the client submitted
 * (50 with no evidence), cites every file, and answers instantly. `script` overrides a seat.
 * It reads only the rendered case, like a real model would.
 */
export class FakeJudge implements JudgeModel {
  readonly name = 'fake-judge';
  readonly calls: JudgeCall[] = [];
  constructor(private readonly o: { script?: Record<number, FakeAct>; delayMs?: number } = {}) {}

  async call(c: JudgeCall, signal?: AbortSignal): Promise<JudgeReply> {
    this.calls.push(c);
    if (this.o.delayMs) await new Promise((r) => setTimeout(r, this.o.delayMs));
    signal?.throwIfAborted();
    const all = c.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
    const files = [...all.matchAll(/<evidence label="(E\d+)" party="(client|provider)"/g)].map((m) => ({ label: m[1]!, party: m[2]! }));
    const act = this.o.script?.[c.seat] ?? (files.length ? Math.round((100 * files.filter((f) => f.party === 'client').length) / files.length) : 50);
    const reply = (text: string, stop: JudgeReply['stop'] = 'end', detail?: string): JudgeReply =>
      ({ model: this.name, text, stop, inputTokens: all.length, outputTokens: text.length, ...(detail ? { detail } : {}) });

    if (act === 'error') throw new Error('fake judge: simulated API failure');
    if (act === 'refuse') return reply('', 'refusal', 'refused (fake)');
    if (act === 'invalid') return reply('{"clientPct": "most of it"}');
    const out: JudgeOutput = {
      findings: [{ issue: 'Was the work delivered as agreed?', finding: `Decided on ${files.length} file(s) of evidence.`, evidence: files.map((f) => f.label) }],
      reasoning: `Fake judge, seat ${c.seat}: the client's share of the submitted evidence sets the split.`,
      clientPct: act as number,
      summary: `The client receives ${act}% of the escrow.`,
      concerns: [],
    };
    const text = JSON.stringify(out);
    return act === 'cutoff' ? reply(text.slice(0, 40), 'max_tokens') : reply(text);
  }
}
