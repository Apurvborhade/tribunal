// Status API and ops against the local stack (anvil + Ponder + API + change-feed worker). Fresh chain.
//   A: GET /case through every stage; both parties ready closes the window early; ruled shows the split
//   B: forced failure (every judge errors) -> under_review for the parties, a page through the webhook
//      (retried after the webhook fails once, not repeated while active), operator retry, resolved
//   C: a case open 8 days -> case_stale; still not ruled an hour after its window -> judging_slow
//   R: relayer under its minimum balance -> relayer_low, resolved when funded
//   M: the worker process serves /metrics and /health, and does not re-notify alerts already sent
// Run from apps/worker with the API's BLOB_DIR and EVIDENCE_MASTER_KEY.
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq } from 'drizzle-orm';
import type { Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { auditLog, cases, createDb, markDueCasesReady } from '@repo/db';
import { LocalKeyWrapper } from '@repo/shared';
import { LocalVerdictSigner } from '@repo/signer';
import { FsBlobStore } from '@repo/storage';
import { expect } from '../../api/scripts/_client.js';
import { VAULT, clientAcct, createAgreements, loggedIn, providerAcct, pub, send, vaultAbi } from '../../api/scripts/_chain.js';
import { FakeJudge } from '../../judge/src/model.js';
import { processNextCase } from '../../judge/src/process.js';
import { runOps, type OpsDeps } from '../src/ops.js';
import { relayOnce } from '../src/relayer.js';
import { signDueVerdicts } from '../src/verdicts.js';

const EXECUTOR = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512' as Address;
const COURT = '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0' as Address;
const CHAIN_ID = 84532;
const account = privateKeyToAccount('0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6');   // anvil 9
const signer = new LocalVerdictSigner('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const { db, pool } = createDb(process.env.DATABASE_URL!);
const store = new FsBlobStore(process.env.BLOB_DIR!);
const keys = new LocalKeyWrapper(Buffer.from(process.env.EVIDENCE_MASTER_KEY!, 'base64'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mine = (n = 1) => pub.request({ method: 'anvil_mine' as any, params: ['0x' + n.toString(16)] as any });
async function until<T>(what: string, fn: () => Promise<T | undefined | false | null>, tries = 80): Promise<T> {
  for (let i = 0; i < tries; i++) { await mine(); const v = await fn(); if (v) return v; await sleep(500); }
  throw new Error(`timed out waiting for: ${what}`);
}
const caseOf = async (id: bigint) => (await db.select().from(cases).where(and(eq(cases.agreementId, id), eq(cases.round, 1))))[0];
const judge = (model: FakeJudge, maxAttempts = 3) => processNextCase({
  db, store, keys, actor: 'system:judge', model, owner: 'e2e',
  panel: { round1: { size: 3, maxRuns: 6, reviewSpread: 50, warmCache: false }, round2: { size: 5, maxRuns: 10, reviewSpread: 50, warmCache: false } },
  leaseMs: 60_000, maxAttempts, retryBaseMs: 60_000,
});

// A webhook receiver standing in for Slack / PagerDuty.
const hooks: { text: string; alert: { status: string; key: string; rule: string; severity: string } }[] = [];
let hookFails = false;
const hookServer = createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
    if (hookFails) { res.writeHead(500).end(); return; }
    hooks.push(JSON.parse(b)); res.writeHead(204).end();
  });
}).listen(0, '127.0.0.1');
await new Promise((r) => hookServer.once('listening', r));
const webhookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/hook`;
const ops = (over: Partial<OpsDeps> = {}) => runOps({
  db, client: pub as never, relayer: account.address, caseAgeHours: 168, judgingMinutes: 60, relayerMinWei: 10n ** 16n, repeatHours: 6, webhookUrl, ...over,
});
const sent = (key: string, status = 'firing') => hooks.filter((h) => h.alert.key === key && h.alert.status === status).length;

const { p, c } = await loggedIn();
const [A, B, C] = await createAgreements(p, c, 3, 'Bookkeeping') as [bigint, bigint, bigint];
const none = await until('agreement indexed', async () => { const r = await c.call('GET', `/agreements/${A}/case`); return r.json?.error !== 'not_found' && r; });
expect(none.status === 404 && none.json.error === 'case_not_found', 'no dispute yet: 404 case_not_found');
for (const id of [A, B, C]) {
  await send(providerAcct, VAULT, vaultAbi, 'markDelivered', [id]);
  await send(clientAcct, VAULT, vaultAbi, 'openDispute', [id]);
}
await until('three cases open', async () => (await Promise.all([A, B, C].map(caseOf))).every(Boolean));

console.log('\n=== A: the parties\' view');
const s1 = (await p.call('GET', `/agreements/${A}/case`)).json;
const r1 = s1.rounds[0];
expect(s1.state === 'Disputed' && s1.rounds.length === 1 && r1.stage === 'collecting_evidence' && r1.ruling === null && s1.appealWindowClosesAt === null, 'collecting_evidence, no ruling');
expect(new Date(r1.rulingDeadline).getTime() - new Date(r1.openedAt).getTime() === 14 * 86_400_000 && r1.ifNoRuling === 'split_50_50', 'contract deadline: 14 days, else 50/50');
expect(Math.abs(new Date(r1.evidenceDeadline).getTime() - new Date(r1.openedAt).getTime() - 72 * 3_600_000) < 1000 && r1.expectedRulingBy > r1.evidenceDeadline, 'evidence window 72h; ruling expected after it');
const rc = await c.call('POST', `/agreements/${A}/case/ready`);
const rc2 = await c.call('POST', `/agreements/${A}/case/ready`);
expect(rc.status === 200 && rc.json.ready.client && !rc.json.ready.provider && rc.json.evidenceDeadline === r1.evidenceDeadline && rc2.status === 200, 'client ready (twice is fine): window still open');
const rp = await p.call('POST', `/agreements/${A}/case/ready`);
expect(rp.status === 200 && rp.json.ready.provider && new Date(rp.json.evidenceDeadline).getTime() <= Date.now(), 'provider ready too: the deadline moves up to now');
const closed = await p.call('POST', `/agreements/${A}/case/ready`);
expect(closed.status === 409 && closed.json.error === 'evidence_window_not_open', 'ready after the window closed: 409');
await markDueCasesReady(db);
expect((await p.call('GET', `/agreements/${A}/case`)).json.rounds[0].stage === 'deliberating', 'deliberating');
await judge(new FakeJudge({ script: { 0: 35, 1: 35, 2: 35 } }));
expect((await p.call('GET', `/agreements/${A}/case`)).json.rounds[0].stage === 'submitting_ruling', 'submitting_ruling (opinion stored, not yet on chain)');
expect((await p.call('GET', `/agreements/${A}/case`)).json.rounds[0].ruling === null, 'the split is not shown before it is on chain');
await signDueVerdicts({ db, client: pub as never, signer, chainId: CHAIN_ID, executor: EXECUTOR, ttlSec: 3600 });
const relay = () => relayOnce({ db, pool, client: pub as never, chain: { ...foundry, id: CHAIN_ID }, account, vault: VAULT, executor: EXECUTOR, court: COURT, confirmations: 1, rebroadcastMs: 0 });
await relay(); await mine(2); await relay();
await until('A ruled', async () => (await caseOf(A))?.status === 'ruled');
const s4 = (await c.call('GET', `/agreements/${A}/case`)).json;
expect(s4.state === 'Ruled' && s4.rounds[0].stage === 'ruled' && s4.rounds[0].ruling.clientPct === 35 && s4.rounds[0].ruling.opinion === `/agreements/${A}/opinion/1` && s4.rounds[0].expectedRulingBy === null,
  'ruled: split, tx and opinion link');
expect(new Date(s4.appealWindowClosesAt).getTime() - new Date(s4.rounds[0].ruling.at).getTime() === 48 * 3_600_000, 'appeal window closes 48h after the ruling');

console.log('\n=== B: forced failure pages the operator');
await db.update(cases).set({ evidenceDeadline: new Date() }).where(and(eq(cases.agreementId, B), eq(cases.round, 1)));
await markDueCasesReady(db);
const fb = await judge(new FakeJudge({ script: { 0: 'error', 1: 'error', 2: 'error', 3: 'error', 4: 'error', 5: 'error' } }), 1);
expect(fb?.agreementId === B && (await caseOf(B))!.status === 'failed', 'every judge errored: case failed');
const sb = await p.call('GET', `/agreements/${B}/case`);
expect(sb.json.rounds[0].stage === 'under_review' && !JSON.stringify(sb.json).includes('fake judge') && !('attempts' in sb.json.rounds[0]), 'parties see under_review, no internals');
hookFails = true;
const o1 = await ops();
expect(o1.fired.length === 0 && hooks.length === 0, 'webhook down: nothing counted as sent');
hookFails = false;
const o2 = await ops();
expect(o2.fired.includes(`case_failed:${B}:1`) && sent(`case_failed:${B}:1`) === 1, 'webhook back: the case_failed page is sent');
const page = hooks.find((h) => h.alert.key === `case_failed:${B}:1`)!;
expect(page.text.startsWith('[PAGE] Case') && page.text.includes('needs an operator') && page.alert.severity === 'page', `page text: ${page.text.slice(0, 90)}...`);
const o3 = await ops();
expect(o3.fired.length === 0 && sent(`case_failed:${B}:1`) === 1, 'still failing: not sent again within the repeat interval');

console.log('\n=== C: stale and slow');
await db.update(cases).set({ openedAt: new Date(Date.now() - 8 * 86_400_000), evidenceDeadline: new Date(Date.now() - 2 * 3_600_000) })
  .where(and(eq(cases.agreementId, C), eq(cases.round, 1)));
await markDueCasesReady(db);
const o4 = await ops();
expect(o4.fired.includes(`case_stale:${C}:1`) && o4.fired.includes(`judging_slow:${C}:1`), 'case_stale (page) and judging_slow (warn) fired');
const stale = hooks.find((h) => h.alert.key === `case_stale:${C}:1`)!;
expect(/open 8\.0 days .* deadline is in 6\.0 days/.test(stale.text), `stale text: ${stale.text}`);

console.log('\n=== R: relayer balance');
const dry = '0x000000000000000000000000000000000000dEaD' as Address;
const o5 = await ops({ relayer: dry });
expect(o5.fired.includes(`relayer_low:${dry.toLowerCase()}`), 'relayer_low fired for an empty account');
const o6 = await ops();
expect(o6.resolved.includes(`relayer_low:${dry.toLowerCase()}`) && sent(`relayer_low:${dry.toLowerCase()}`, 'resolved') === 1, 'resolved (and announced) once the watched account is funded');

console.log('\n=== B: operator retry');
const cli = (...a: string[]) => spawnSync('./node_modules/.bin/tsx', ['src/ops-cli.ts', ...a], { env: process.env, encoding: 'utf8' });
const st = cli('status');
expect(st.status === 0 && st.stdout.includes(`${B}/1  failed`) && st.stdout.includes(`case_failed:${B}:1`), 'ops status lists the failed case and its alert');
const bad = cli('retry', A.toString(), '1');
expect(bad.status === 1 && bad.stderr.includes('is ruled; only a failed case can be retried'), 'retry refuses a case that is not failed');
const rt = cli('retry', B.toString(), '1', '--by', 'e2e');
expect(rt.status === 0 && (await caseOf(B))!.status === 'ready' && (await caseOf(B))!.attempts === 0, 'ops retry: failed -> ready, attempts reset');
const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.agreementId, B), eq(auditLog.action, 'case.retry')));
expect(audit?.actor === 'operator:e2e' && (audit.details as any).previousError?.startsWith('no quorum'), 'retry recorded in the audit log with the old error');
const o7 = await ops();
expect(o7.resolved.includes(`case_failed:${B}:1`) && sent(`case_failed:${B}:1`, 'resolved') === 1, 'case_failed resolved');
const decided = [await judge(new FakeJudge()), await judge(new FakeJudge())];   // C (older deadline) and B
expect(decided.some((r) => r?.agreementId === B && r.outcome.status === 'opinion_stored'), 'the judge decides B on retry');

console.log('\n=== M: worker process: metrics, health, no repeat pages');
const before = hooks.length;
const w = spawn('./node_modules/.bin/tsx', ['src/index.ts'], {
  env: { ...process.env, NODE_ENV: 'development', OPS: 'on', OPS_POLL_MS: '300', OPS_PORT: '9464', ALERT_WEBHOOK_URL: webhookUrl },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
w.stdout.on('data', (b) => { out += b; }); w.stderr.on('data', (b) => { out += b; });
await until('ops server', async () => /"msg":"ops server listening"/.test(out));
await sleep(1500);   // several ops passes
const health = await fetch('http://127.0.0.1:9464/health');
const metrics = await (await fetch('http://127.0.0.1:9464/metrics')).text();
expect(health.status === 200, '/health 200');
expect(/tribunal_cases\{status="ruled"\} 1/.test(metrics) && /tribunal_cases\{status="opinion_stored"\} 2/.test(metrics), 'metrics: cases by status');
expect(/tribunal_judge_runs_24h\{status="error"\} [1-9]/.test(metrics) && /tribunal_judge_runs_24h\{status="ok"\} [1-9]/.test(metrics), 'metrics: judge runs and failures');
expect(/tribunal_panel_spread_points_7d\{stat="max"\} \d/.test(metrics) && /tribunal_case_cost_usd_30d\{stat="cases"\} [1-9]/.test(metrics), 'metrics: panel spread and cost per case');
expect(/tribunal_case_oldest_open_seconds\{round="1"\} \d{6}/.test(metrics) && /tribunal_alerts_active\{rule="case_stale"\} 1/.test(metrics), 'metrics: oldest open case (8 days) and active alerts');
expect(hooks.length === before, 'the worker did not re-send alerts already sent');
w.kill('SIGTERM');
const code = await new Promise<number | null>((r) => w.on('exit', r));
expect(code === 0 && /"msg":"worker stopped"/.test(out), 'worker stops cleanly (ops server closed)');

hookServer.close();
await pool.end();
console.log('\nALL STATUS AND OPS CHECKS PASSED');
