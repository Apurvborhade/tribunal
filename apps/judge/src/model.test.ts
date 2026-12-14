// ClaudeJudge is tested against a stubbed fetch that speaks the Messages streaming protocol:
// no network, no credentials, no cost. FakeJudge and runJudge are tested directly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Anthropic from '@anthropic-ai/sdk';
import { ClaudeJudge, FakeJudge } from './model.js';
import { PROMPT_VERSION, SYSTEM_PROMPT } from './prompt.js';
import { runJudge } from './run.js';
import { fixture, good } from './testing.js';

type Sent = { url: string; headers: Headers; body: any };

/** A fetch that records the request and answers with one streamed message. */
function stubApi(answer: { text?: string; stop?: string; category?: string; model?: string; fallback?: boolean; status?: number }) {
  const sent: Sent[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    if (answer.status) {
      return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long' } }),
        { status: answer.status, headers: { 'content-type': 'application/json' } });
    }
    const model = answer.model ?? 'claude-opus-5-5';
    const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    let i = 0;
    const blocks: string[] = [];
    if (answer.fallback) {
      blocks.push(ev('content_block_start', { index: i, content_block: { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model } } }), ev('content_block_stop', { index: i }));
      i++;
    }
    if (answer.text !== undefined) {
      blocks.push(
        ev('content_block_start', { index: i, content_block: { type: 'text', text: '' } }),
        ev('content_block_delta', { index: i, delta: { type: 'text_delta', text: answer.text.slice(0, 10) } }),
        ev('content_block_delta', { index: i, delta: { type: 'text_delta', text: answer.text.slice(10) } }),
        ev('content_block_stop', { index: i }));
    }
    const body = [
      ev('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0 } } }),
      ...blocks,
      ev('message_delta', { delta: { stop_reason: answer.stop ?? 'end_turn', stop_sequence: null,
        ...(answer.category ? { stop_details: { type: 'refusal', category: answer.category, explanation: null } } : {}) }, usage: { output_tokens: 321 } }),
      ev('message_stop', {}),
    ].join('');
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const client = new Anthropic({ apiKey: 'test-key', fetch: fetch as typeof globalThis.fetch, maxRetries: 0 });
  return { sent, client };
}

const opts = { model: 'claude-opus-5-5', effort: 'high' as const, maxTokens: 64_000, timeoutMs: 60_000, fallback: true };

test('claude: request carries the court\'s settings; a valid answer is an ok run', async () => {
  const { sent, client } = stubApi({ text: JSON.stringify(good()) });
  const run = await runJudge(new ClaudeJudge({ ...opts, client }), fixture(), 1);
  assert.equal(run.status, 'ok');
  assert.equal(run.clientPct, 25);
  assert.equal(run.model, 'claude-opus-5-5');
  assert.equal(run.inputTokens, 2100, 'input counts cache reads');
  assert.equal(run.outputTokens, 321);
  assert.equal(run.error, null);

  const { url, headers, body } = sent[0]!;
  assert.match(url, /\/v1\/messages(\?beta=true)?$/);
  assert.match(headers.get('anthropic-beta') ?? '', /server-side-fallback-2026-07-01/);
  assert.equal(body.model, 'claude-opus-5-5');
  assert.equal(body.stream, true);
  assert.equal(body.max_tokens, 64_000);
  assert.equal(body.system, SYSTEM_PROMPT);
  assert.deepEqual(body.thinking, { type: 'adaptive' });
  assert.equal(body.output_config.effort, 'high');
  assert.equal(body.output_config.format.type, 'json_schema');
  assert.deepEqual([...body.output_config.format.schema.required].sort(), ['clientPct', 'concerns', 'findings', 'reasoning', 'summary']);
  assert.deepEqual(body.cache_control, { type: 'ephemeral' });
  assert.equal(body.fallbacks, 'default');
  assert.equal(body.temperature, undefined);
  assert.equal(body.messages.length, 1);
  assert.equal(body.messages[0].role, 'user');
  assert.ok(body.messages[0].content.some((b: any) => b.type === 'image'), 'attachments sent');
});

test('claude: fallback disabled sends no fallback settings', async () => {
  const { sent, client } = stubApi({ text: JSON.stringify(good()) });
  await runJudge(new ClaudeJudge({ ...opts, fallback: false, client }), fixture(), 0);
  assert.equal(sent[0]!.body.fallbacks, undefined);
  assert.doesNotMatch(sent[0]!.headers.get('anthropic-beta') ?? '', /fallback/);
});

test('claude: an answer from a fallback model records which model answered', async () => {
  const { client } = stubApi({ text: JSON.stringify(good()), model: 'claude-opus-4-8', fallback: true });
  const run = await runJudge(new ClaudeJudge({ ...opts, client }), fixture(), 0);
  assert.equal(run.status, 'ok');
  assert.equal(run.model, 'claude-opus-4-8');
  assert.equal(run.error, 'claude-opus-5-5 declined; claude-opus-4-8 answered');
});

test('claude: refusal, cut-off and bad answers are invalid runs; API errors are error runs', async () => {
  const run = async (a: Parameters<typeof stubApi>[0]) => runJudge(new ClaudeJudge({ ...opts, client: stubApi(a).client }), fixture(), 0);
  const refused = await run({ text: '', stop: 'refusal', category: 'cyber' });
  assert.deepEqual([refused.status, refused.error], ['invalid', 'refused (cyber)']);
  const cut = await run({ text: '{"findings": [', stop: 'max_tokens' });
  assert.deepEqual([cut.status, cut.error, cut.rawText], ['invalid', 'answer cut off at the output limit', '{"findings": [']);
  const outOfRange = await run({ text: JSON.stringify(good({ clientPct: 101 })) });
  assert.deepEqual([outOfRange.status, outOfRange.error], ['invalid', 'clientPct: 101 is outside 0..100']);
  const notJson = await run({ text: 'I think the client should win.' });
  assert.deepEqual([notJson.status, notJson.error], ['invalid', 'answer is not JSON']);
  const failed = await run({ status: 400 });
  assert.equal(failed.status, 'error');
  assert.match(failed.error!, /BadRequestError 400/);
  assert.equal(failed.model, 'claude-opus-5-5');
  assert.equal(failed.inputTokens, null);
});

test('fake: decides from the rendered case; scripted seats misbehave on cue', async () => {
  const fake = new FakeJudge({ script: { 1: 80, 2: 'invalid', 3: 'error', 4: 'refuse', 5: 'cutoff' } });
  const runs = await Promise.all([0, 1, 2, 3, 4, 5].map((s) => runJudge(fake, fixture(), s)));
  assert.deepEqual(runs.map((r) => r.status), ['ok', 'ok', 'invalid', 'error', 'invalid', 'invalid']);
  assert.equal(runs[0]!.clientPct, 50, 'one client file of two');
  assert.deepEqual(runs[0]!.output!.findings[0]!.evidence, ['E1', 'E2']);
  assert.equal(runs[1]!.clientPct, 80);
  assert.equal(runs[0]!.model, 'fake-judge');
  assert.equal(fake.calls.length, 6);
  assert.equal(fake.calls[0]!.system, SYSTEM_PROMPT);
});

test('runs abort on signal', async () => {
  const ac = new AbortController();
  const p = runJudge(new FakeJudge({ delayMs: 50 }), fixture(), 0, ac.signal);
  ac.abort();
  const r = await p;
  assert.equal(r.status, 'error');
  assert.match(r.error!, /Abort/);
  assert.match(PROMPT_VERSION, /^judge-1\+/);
});
