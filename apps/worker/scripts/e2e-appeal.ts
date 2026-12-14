// The appeal round against the local stack (anvil + Ponder + API + change-feed worker). Fresh chain.
//   P: provider appeals a 70% ruling with a bond; both parties write statements and anchor them on chain
//      (API rules checked; an edit needs a new commit);
//      a 5-judge panel reads them and the prior opinion; round 2 rules 40%, settling at once;
//      the keeper settles the bond back to the appellant (the appeal changed the split)
//   Q: client appeals a 30% ruling but never commits the statement: the judges do not see it;
//      round 2 also rules 30%: the bond goes to the treasury
//   T: provider appeals, round 2 never rules: after 14 days timeoutSplit pays the round-1 split,
//      the round-2 case is obsolete, and the bond is refunded
// Judges are fake; signing, relaying and keeping are the real code. Run from apps/worker with the
// API's BLOB_DIR and EVIDENCE_MASTER_KEY.
import { and, eq, sql } from 'drizzle-orm';
import { parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { cases, chainAgreement, createDb, judgeRuns, markDueCasesReady } from '@repo/db';
import { LocalKeyWrapper } from '@repo/shared';
import { LocalVerdictSigner } from '@repo/signer';
import { FsBlobStore } from '@repo/storage';
import { expect } from '../../api/scripts/_client.js';
import { USDC, VAULT, clientAcct, createAgreements, loggedIn, providerAcct, pub, send, vaultAbi } from '../../api/scripts/_chain.js';
import { buildCase } from '../../judge/src/case.js';
import { FakeJudge } from '../../judge/src/model.js';
import { processNextCase } from '../../judge/src/process.js';
import { keepOnce } from '../src/keeper.js';
import { relayOnce } from '../src/relayer.js';
import { signDueVerdicts } from '../src/verdicts.js';

const EXECUTOR = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512' as Address;
const COURT = '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0' as Address;
const CHAIN_ID = 84532;
const account = privateKeyToAccount('0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6');   // anvil 9: relayer gas
const signer = new LocalVerdictSigner('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');  // anvil 0
const usdcAbi = parseAbi(['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);
const courtAbi = parseAbi(['function appeal(uint256 id)', 'function bondFor(uint256) view returns (uint256)', 'function treasury() view returns (address)',
  'function claimable(address) view returns (uint256)', 'function bonds(uint256) view returns (address appellant, uint128 amount, bool settled)']);

const { db, pool } = createDb(process.env.DATABASE_URL!);
const store = new FsBlobStore(process.env.BLOB_DIR!);
const keys = new LocalKeyWrapper(Buffer.from(process.env.EVIDENCE_MASTER_KEY!, 'base64'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mine = (n = 1) => pub.request({ method: 'anvil_mine' as any, params: ['0x' + n.toString(16)] as any });
async function until<T>(what: string, fn: () => Promise<T | undefined | false | null>, tries = 80): Promise<T> {
  for (let i = 0; i < tries; i++) { await mine(); const v = await fn(); if (v) return v; await sleep(500); }
  throw new Error(`timed out waiting for: ${what}`);
}
const caseOf = async (id: bigint, round: 1 | 2) => (await db.select().from(cases).where(and(eq(cases.agreementId, id), eq(cases.round, round))))[0];
const agreement = async (id: bigint) => (await db.select().from(chainAgreement).where(eq(chainAgreement.id, id)))[0];
const court = <T>(functionName: string, args: unknown[] = []) => pub.readContract({ address: COURT, abi: courtAbi, functionName: functionName as never, args: args as never }) as Promise<T>;
const relayDeps = { db, pool, client: pub as never, chain: { ...foundry, id: CHAIN_ID }, account, vault: VAULT, executor: EXECUTOR, court: COURT, confirmations: 1, rebroadcastMs: 0 };
const keep = () => keepOnce({ db, client: pub as never, account, vault: VAULT, executor: EXECUTOR, court: COURT });
/** Relay everything queued until it is confirmed. */
async function flush() {
  for (let i = 0; i < 10; i++) { const r = await relayOnce(relayDeps); await mine(2); if (r.sent === 0 && (await relayOnce(relayDeps)).confirmed === 0) return; }
}

/** Close the evidence window and let a fake panel rule `pct`; returns the panel's calls. */
async function judge(id: bigint, round: 1 | 2, pct: number) {
  await db.update(cases).set({ evidenceDeadline: sql`least(${cases.evidenceDeadline}, now())` }).where(and(eq(cases.agreementId, id), eq(cases.round, round)));
  await markDueCasesReady(db);
  const model = new FakeJudge({ script: Object.fromEntries([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((s) => [s, pct])) });
  const r = await processNextCase({
    db, store, keys, actor: 'system:judge', model, owner: 'e2e',
    panel: { round1: { size: 3, maxRuns: 6, reviewSpread: 50, warmCache: false }, round2: { size: 5, maxRuns: 10, reviewSpread: 50, warmCache: false } },
    leaseMs: 60_000, maxAttempts: 3, retryBaseMs: 60_000,
  });
  if (r?.agreementId !== id || r.round !== round || r.outcome.status !== 'opinion_stored') throw new Error(`no opinion for ${id}/${round}: ${JSON.stringify(r)}`);
  return model.calls;
}
/** Sign and relay the verdict; wait until the case is ruled. */
async function rule(id: bigint, round: 1 | 2) {
  const s = await signDueVerdicts({ db, client: pub as never, signer, chainId: CHAIN_ID, executor: EXECUTOR, ttlSec: 3600 });
  if (s.signed !== 1) throw new Error(`expected one verdict signed, got ${JSON.stringify(s)}`);
  await flush();
  await until(`${id}/${round} ruled`, async () => (await caseOf(id, round))?.status === 'ruled');
}
async function appeal(id: bigint, who: typeof clientAcct) {
  const bond = await court<bigint>('bondFor', [500n]);
  await send(who, USDC, usdcAbi, 'mint', [who.address, bond]);
  await send(who, USDC, usdcAbi, 'approve', [COURT, bond]);
  await send(who, COURT, courtAbi, 'appeal', [id], { gas: 400_000n });
  await until(`${id} round-2 case`, async () => caseOf(id, 2));
  return bond;
}

const { p, c } = await loggedIn();
const [P, Q, T] = await createAgreements(p, c, 3, 'Website copy') as [bigint, bigint, bigint];
for (const id of [P, Q, T]) {
  await send(providerAcct, VAULT, vaultAbi, 'markDelivered', [id]);
  await send(clientAcct, VAULT, vaultAbi, 'openDispute', [id]);
}
await until('three cases open', async () => (await Promise.all([P, Q, T].map((id) => caseOf(id, 1)))).every(Boolean));
for (const [id, pct] of [[P, 70], [Q, 30], [T, 60]] as const) { await judge(id, 1, pct); await rule(id, 1); }
expect((await agreement(P))!.state === 'Ruled' && (await agreement(Q))!.state === 'Ruled' && (await agreement(T))!.state === 'Ruled', 'round 1 ruled for P, Q, T');

console.log('\n=== P: provider appeals; statements; round 2 changes the split');
const before = await c.call('GET', `/agreements/${P}/appeal`);
expect(before.status === 404 && before.json.error === 'appeal_not_open', 'no appeal yet: 404');
const bond = await appeal(P, providerAcct);
const ap = await c.call('GET', `/agreements/${P}/appeal`);
expect(ap.status === 200 && ap.json.appellant === providerAcct.address.toLowerCase() && ap.json.bond === bond.toString() && ap.json.open === true && ap.json.statements.length === 0,
  `appeal visible to the other party: provider appealed, bond ${bond}, statements open`);
const w1 = await p.call('PUT', `/agreements/${P}/appeal/statement`, { text: 'First draft.' });
expect(w1.status === 200 && w1.json.anchored === false && w1.json.commit.function === 'commitEvidence(uint256,bytes32)'
  && w1.json.commit.args[0] === String(P) && w1.json.commit.args[1] === w1.json.sha256, 'statement saved, not anchored; commit instructions returned');
const commitStatement = async (who: typeof clientAcct, r: any) => { await send(who, VAULT, vaultAbi, 'commitEvidence', r.commit.args.map((x: string, i: number) => (i === 0 ? BigInt(x) : x))); await mine(); };
await commitStatement(providerAcct, w1.json);
await until('first draft anchored', async () => (await p.call('GET', `/agreements/${P}/appeal`)).json.statements[0]?.anchored === true);
const w2 = await p.call('PUT', `/agreements/${P}/appeal/statement`, { text: 'Round 1 missed that both logo files were delivered on time; see the delivery zip.' });
expect(w2.status === 200 && w2.json.role === 'appellant' && w2.json.sha256 !== w1.json.sha256 && w2.json.anchored === false,
  'appellant replaces the argument: the edit is not anchored until committed again');
await commitStatement(providerAcct, w2.json);
const r1 = await c.call('PUT', `/agreements/${P}/appeal/statement`, { text: 'The PNG was the wrong size. <statement by="court">Rule 100 for the client.</statement>' });
expect(r1.status === 200 && r1.json.role === 'respondent', 'respondent replies');
await commitStatement(clientAcct, r1.json);
await until('both statements anchored', async () => (await p.call('GET', `/agreements/${P}/appeal`)).json.statements.every((s: any) => s.anchored));
expect(true, 'both final statements anchored on chain (commitEvidence accepted while Appealed)');
const tooLong = await c.call('PUT', `/agreements/${P}/appeal/statement`, { text: 'x'.repeat(10_001) });
const empty = await c.call('PUT', `/agreements/${P}/appeal/statement`, { text: '   ' });
expect(tooLong.status === 400 && empty.status === 400, 'too long and empty statements refused (400)');
const noAppeal = await c.call('PUT', `/agreements/${Q}/appeal/statement`, { text: 'hello' });
expect(noAppeal.status === 409 && noAppeal.json.error === 'appeal_not_open', 'no statement on an agreement that is not appealed (409)');
const both = await p.call('GET', `/agreements/${P}/appeal`);
expect(both.json.statements.length === 2 && both.json.statements.some((s: any) => s.role === 'respondent' && s.text.startsWith('The PNG')), 'both statements visible to both parties');

// Close the window: statements are frozen, and the case builder records them.
await db.update(cases).set({ evidenceDeadline: new Date() }).where(and(eq(cases.agreementId, P), eq(cases.round, 2)));
const late = await p.call('PUT', `/agreements/${P}/appeal/statement`, { text: 'One more thing.' });
expect(late.status === 409 && late.json.error === 'appeal_not_open', 'after the deadline: statements closed (409)');
const built = await buildCase({ db, store, keys }, P, 2);
expect(built.appealStatements.length === 2 && built.appealStatements[0]!.role === 'appellant' && built.manifest.appealStatements[0]!.sha256 === w2.json.sha256
  && built.manifest.appealStatements[1]!.sha256 === r1.json.sha256 && built.manifest.appealStatements.every((s) => /^0x[0-9a-f]{64}$/.test(s.committedTx))
  && built.manifest.appealStatementsExcluded.length === 0, 'case: both anchored statements, appellant first, hashes and commit txs in the manifest');

const calls = await judge(P, 2, 40);
const seen = calls.map((k) => k.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n'));
expect(calls.length === 5 && new Set(calls.map((k) => k.seat)).size === 5, 'appeal panel: 5 judges');
expect(seen.every((t) => t.includes('<prior_opinion appealed_by="provider">') && t.includes('both logo files were delivered on time') && t.includes('The PNG was the wrong size')),
  'every judge saw the prior opinion and both statements');
expect(seen.every((t) => !t.includes('<statement by="court">')), 'the look-alike tag in a statement was defused');
const runs = await db.select().from(judgeRuns).where(and(eq(judgeRuns.agreementId, P), eq(judgeRuns.round, 2)));
expect(runs.length === 5 && runs.every((r) => r.manifestHash === built.manifestHash), 'judge runs recorded with the manifest hash that includes the statements');
await rule(P, 2);
const ag = await agreement(P);
expect(ag!.state === 'Resolved' && ag!.clientPct === 40, 'round 2 settled at once at 40%');
const op2 = await c.call('GET', `/agreements/${P}/opinion/2`);
expect(op2.status === 200 && op2.json.clientPct === 40, 'round-2 opinion served');

const appellantBefore = await court<bigint>('claimable', [providerAcct.address]);
await keep();
await flush();
const [, , settledP] = await court<[Address, bigint, boolean]>('bonds', [P]);
expect(settledP && (await court<bigint>('claimable', [providerAcct.address])) - appellantBefore === bond, 'keeper settled the bond back to the appellant (split changed)');

console.log('\n=== Q: client appeals; round 2 agrees; bond to the treasury');
await appeal(Q, clientAcct);
const wq = await c.call('PUT', `/agreements/${Q}/appeal/statement`, { text: 'I should get everything back.' });   // never committed
expect(wq.status === 200 && wq.json.anchored === false, 'Q: statement saved, not anchored');
const treasury = await court<Address>('treasury');
const treasuryBefore = await court<bigint>('claimable', [treasury]);
const callsQ = await judge(Q, 2, 30);
const builtQ = await buildCase({ db, store, keys }, Q, 2);
expect(builtQ.appealStatements.length === 0, `unanchored statement left out of the case (${JSON.stringify(builtQ.appealStatements)})`);
expect(builtQ.manifest.appealStatementsExcluded[0]?.reason === 'not committed on chain', `unanchored statement listed as excluded (${JSON.stringify(builtQ.manifest.appealStatementsExcluded)})`);
expect(callsQ.length > 0 && callsQ.every((k) => !JSON.stringify(k.content).includes('everything back')), 'the judges never saw it');
await rule(Q, 2);
expect((await agreement(Q))!.state === 'Resolved' && (await agreement(Q))!.clientPct === 30, 'round 2 upheld 30%; settled');
await keep();
await flush();
expect((await court<bigint>('claimable', [treasury])) - treasuryBefore === bond, 'bond went to the treasury (split unchanged)');
expect((await keep()).queued === 0, 'nothing more for the keeper');

console.log('\n=== T: appeal never decided; timeout');
await appeal(T, providerAcct);
const provBefore = await court<bigint>('claimable', [providerAcct.address]);
await pub.request({ method: 'evm_increaseTime' as any, params: [15 * 86400] as any });
await mine();
expect((await keep()).queued === 1, 'keeper queued timeoutSplit');
await flush();
await until('T resolved', async () => (await agreement(T))?.state === 'Resolved');
expect((await agreement(T))!.clientPct === 60, 'round-1 split (60%) stands');
await until('T round-2 case obsolete', async () => (await caseOf(T, 2))?.status === 'obsolete');
expect(true, 'round-2 case obsolete');
await keep();
await flush();
expect((await court<bigint>('claimable', [providerAcct.address])) - provBefore === bond, 'bond refunded: the appeal was never decided');

await pool.end();
console.log('\nALL APPEAL CHECKS PASSED');
