// Arbitration cases against the local stack: the change feed opens, rules and closes app.cases from chain events.
// Needs the worker running (FEED_CONFIRMATIONS small) and the local deploy (anvil account 0 = verdict signer).
import { parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { verdictDomain, verdictTypes } from '@repo/contracts';
import { cases, createDb, storeOpinion, transitionCase } from '@repo/db';
import { and, eq } from 'drizzle-orm';
import { CHAIN_ID, expect } from './_client.js';
import { USDC, VAULT, clientAcct, createAgreements, loggedIn, providerAcct, pub, send, strangerAcct, vaultAbi } from './_chain.js';

const EXECUTOR = (process.env.EXECUTOR_ADDRESS ?? '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512') as Address;
const COURT = (process.env.APPEAL_COURT_ADDRESS ?? '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0') as Address;
const WINDOW_H = Number(process.env.EVIDENCE_WINDOW_HOURS ?? 72);
// Anvil account 0: the VERDICT_SIGNER in the local deploy. Public dev key, local chain only.
const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const execAbi = parseAbi([
  'struct Verdict { uint256 agreementId; uint8 round; uint8 clientPct; bytes32 reasoningHash; uint48 validUntil; }',
  'function submitVerdict(Verdict verdict, bytes signature)',
]);
const courtAbi = parseAbi(['function appeal(uint256 id)', 'function bondFor(uint256) view returns (uint256)']);
const usdcAbi = parseAbi(['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)']);
const timeoutAbi = parseAbi(['function timeoutSplit(uint256 id)']);

const { db, pool } = createDb(process.env.DATABASE_URL!);
const getCase = async (id: bigint, round: number) =>
  (await db.select().from(cases).where(and(eq(cases.agreementId, id), eq(cases.round, round))))[0];

/** Mine past the worker's confirmation depth, then poll the database. */
async function until<T>(what: string, fn: () => Promise<T | undefined | false>): Promise<T> {
  await pub.request({ method: 'anvil_mine' as any, params: ['0x5'] as any });
  for (let i = 0; i < 60; i++) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

async function rule(agreementId: bigint, round: 1 | 2, clientPct: number, reasoningHash: Hex) {
  const block = await pub.getBlock();
  const verdict = { agreementId, round, clientPct, reasoningHash, validUntil: Number(block.timestamp) + 3600 };
  const signature = await signer.signTypedData({ domain: verdictDomain(CHAIN_ID, EXECUTOR), types: verdictTypes, primaryType: 'Verdict', message: verdict });
  await send(strangerAcct, EXECUTOR, execAbi, 'submitVerdict', [verdict, signature]);   // anyone may relay
}

/** What the judge service will do in steps 3-7, done by hand: store the opinion and walk the case to verdict_queued. */
async function judge(agreementId: bigint, round: 1 | 2, clientPct: number, termsHash: string) {
  const hash = await storeOpinion(db, {
    version: 1, agreementId: agreementId.toString(), round, clientPct, termsHash,
    summary: `Client receives ${clientPct}%.`, reasoning: 'Test reasoning.', findings: [], evidenceConsidered: [],
    issuedAt: new Date().toISOString(),
  }, 'test:judge');
  expect(!!await transitionCase(db, agreementId, round, 'waiting_evidence', 'ready'), `r${round}: waiting_evidence -> ready`);
  await transitionCase(db, agreementId, round, 'ready', 'judging');
  await transitionCase(db, agreementId, round, 'judging', 'opinion_stored', { clientPct, reasoningHash: hash });
  await transitionCase(db, agreementId, round, 'opinion_stored', 'verdict_queued');
  return hash;
}

const { p, c } = await loggedIn();
const [a1, a2, a3] = await createAgreements(p, c, 3, 'Case job') as [bigint, bigint, bigint];
for (const id of [a1, a2, a3]) {
  await send(providerAcct, VAULT, vaultAbi, 'markDelivered', [id]);
  await send(clientAcct, VAULT, vaultAbi, 'openDispute', [id]);
}

console.log('\n=== round 1 opened by DisputeOpened');
const c1 = await until('round-1 cases', async () => {
  const all = await Promise.all([a1, a2, a3].map((id) => getCase(id, 1)));
  return all.every(Boolean) ? all : undefined;
});
expect(c1.every((x) => x!.status === 'waiting_evidence' && x!.attempts === 0), 'three cases, waiting_evidence');
const k1 = c1[0]!;
expect(k1.evidenceDeadline.getTime() - k1.openedAt.getTime() === WINDOW_H * 3_600_000, `deadline = opened + ${WINDOW_H}h`);
expect(/^0x[0-9a-f]{64}$/.test(k1.openedTx), 'opened tx recorded');
expect(!(await getCase(a1, 2)), 'no round-2 case yet');
const { json: detail } = await c.call('GET', `/agreements/${a1}`);
expect(/^0x[0-9a-f]{64}$/.test(detail.termsHash), 'agreement indexed');

console.log('\n=== our ruling: case -> ruled');
const h1 = await judge(a1, 1, 40, detail.termsHash);
await rule(a1, 1, 40, h1);
const r1 = await until('a1 ruled', async () => { const x = await getCase(a1, 1); return x?.status === 'ruled' ? x : undefined; });
expect(r1.clientPct === 40 && r1.reasoningHash === h1, 'split and hash kept');
expect(/^0x[0-9a-f]{64}$/.test(r1.rulingTx ?? '') && !!r1.ruledAt, 'ruling tx and time recorded');

console.log('\n=== appeal opens round 2; round-2 ruling settles');
const bond = await pub.readContract({ address: COURT, abi: courtAbi, functionName: 'bondFor', args: [500n] });
await send(clientAcct, USDC, usdcAbi, 'mint', [clientAcct.address, bond]);
await send(clientAcct, USDC, usdcAbi, 'approve', [COURT, bond]);
await send(clientAcct, COURT, courtAbi, 'appeal', [a1]);
const k2 = await until('round-2 case', () => getCase(a1, 2));
expect(k2.status === 'waiting_evidence' && k2.round === 2, 'round-2 case, waiting_evidence');
const h2 = await judge(a1, 2, 60, detail.termsHash);
await rule(a1, 2, 60, h2);
const r2 = await until('a1 round 2 ruled', async () => { const x = await getCase(a1, 2); return x?.status === 'ruled' ? x : undefined; });
expect(r2.clientPct === 60, 'round 2 ruled at 60%');
await until('indexer Resolved', async () => (await c.call('GET', `/agreements/${a1}`)).json?.state === 'Resolved');
await until('feed past Settled', async () => true);
expect((await getCase(a1, 1))!.status === 'ruled' && (await getCase(a1, 2))!.status === 'ruled', 'Settled leaves ruled cases alone');

console.log('\n=== a ruling we did not issue');
await rule(a2, 1, 100, ('0x' + 'ee'.repeat(32)) as Hex);
const rogue = await until('a2 ruled', async () => { const x = await getCase(a2, 1); return x?.status === 'ruled' ? x : undefined; });
expect(rogue.reasoningHash === null && rogue.clientPct === null, 'recorded as ruled, our fields untouched (worker logs an error)');

console.log('\n=== timeout split makes the open case obsolete');
await pub.request({ method: 'evm_increaseTime' as any, params: [14 * 86400 + 60] as any });
await pub.request({ method: 'anvil_mine' as any, params: ['0x1'] as any });
await send(strangerAcct, VAULT, timeoutAbi, 'timeoutSplit', [a3]);
const ob = await until('a3 obsolete', async () => { const x = await getCase(a3, 1); return x?.status === 'obsolete' ? x : undefined; });
expect(/settled on chain \(Timeout\)/.test(ob.lastError ?? ''), `reason recorded: ${ob.lastError}`);

await pool.end();
console.log('\nALL CASE CHECKS PASSED');
