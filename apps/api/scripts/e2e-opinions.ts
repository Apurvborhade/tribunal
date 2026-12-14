// Opinions against the local stack: a real ruling via VerdictExecutor, then GET /agreements/:id/opinion/:round.
// Needs EXECUTOR_ADDRESS and the local verdict signer key (anvil account 0 in the local deploy).
import { parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { verdictDomain, verdictTypes } from '@repo/contracts';
import { createDb, storeOpinion } from '@repo/db';
import { CHAIN_ID, client as apiClient, expect } from './_client.js';
import { VAULT, clientAcct, createAgreements, loggedIn, providerAcct, send, strangerAcct, vaultAbi, waitFor } from './_chain.js';

const EXECUTOR = (process.env.EXECUTOR_ADDRESS ?? '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512') as Address;
// Anvil account 0: the VERDICT_SIGNER in the local deploy. Public dev key, local chain only.
const verdictSigner = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const execAbi = parseAbi([
  'struct Verdict { uint256 agreementId; uint8 round; uint8 clientPct; bytes32 reasoningHash; uint48 validUntil; }',
  'function submitVerdict(Verdict verdict, bytes signature)',
]);
const { db, pool } = createDb(process.env.DATABASE_URL!);

const { p, c, s } = await loggedIn();
const [a1, a2] = await createAgreements(p, c, 2, 'Opinion job') as [bigint, bigint];
for (const id of [a1, a2]) {
  await send(providerAcct, VAULT, vaultAbi, 'markDelivered', [id]);
  await send(clientAcct, VAULT, vaultAbi, 'openDispute', [id]);
}
await waitFor(async () => (await c.call('GET', `/agreements/${a2}`)).json?.state === 'Disputed', 'Disputed indexed');
const { json: detail0 } = await c.call('GET', `/agreements/${a1}`);

const draft = (agreementId: bigint, clientPct: number) => ({
  version: 1, agreementId: agreementId.toString(), round: 1, clientPct,
  termsHash: detail0.termsHash,
  summary: `Client receives ${clientPct}%.`,
  reasoning: `Delivery was partial. Weighing the evidence, ${clientPct}% of the escrow returns to the client.`,
  findings: [{ issue: 'Was the work delivered?', finding: 'Partly' }],
  evidenceConsidered: [],
  issuedAt: new Date().toISOString(),
});

async function rule(agreementId: bigint, clientPct: number, reasoningHash: Hex) {
  const verdict = { agreementId, round: 1, clientPct, reasoningHash, validUntil: Math.floor(Date.now() / 1000) + 3600 };
  const signature = await verdictSigner.signTypedData({
    domain: verdictDomain(CHAIN_ID, EXECUTOR), types: verdictTypes, primaryType: 'Verdict', message: verdict,
  });
  await send(strangerAcct, EXECUTOR, execAbi, 'submitVerdict', [verdict, signature]);   // anyone may relay
}

console.log('\n=== checks');
const before = await c.call('GET', `/agreements/${a1}/opinion/1`);
expect(before.status === 404 && before.json.error === 'opinion_not_found', 'before any ruling -> 404 opinion_not_found');

// Two drafts for round 1; the verdict picks the 40% one.
const hA = await storeOpinion(db, draft(a1, 30), 'test:judge');
const docB = draft(a1, 40);
const hB = await storeOpinion(db, docB, 'test:judge');
expect((await storeOpinion(db, docB, 'test:judge')) === hB, 'storeOpinion is idempotent');
expect((await c.call('GET', `/agreements/${a1}/opinion/1`)).status === 404, 'stored drafts are not served before the chain rules');
await rule(a1, 40, hB);
await waitFor(async () => (await c.call('GET', `/agreements/${a1}`)).json?.rulings?.length === 1, 'ruling indexed');

const got = await c.call('GET', `/agreements/${a1}/opinion/1`);
expect(got.status === 200 && got.json.verified === true, 'after ruling: 200, verified');
expect(got.json.reasoningHash === hB && got.json.reasoningHash !== hA, 'serves the draft the chain chose, not the other');
expect(got.json.clientPct === 40 && got.json.opinion.clientPct === 40 && got.json.opinion.summary === docB.summary, 'split and text match');
expect(/^0x[0-9a-f]{64}$/.test(got.json.rulingTx), 'ruling tx included');
expect((await p.call('GET', `/agreements/${a1}/opinion/1`)).status === 200, 'provider can read it too');
const d1 = await c.call('GET', `/agreements/${a1}`);
expect(d1.json.state === 'Ruled' && d1.json.rulings[0].hasOpinion === true, 'detail: Ruled, rulings[0].hasOpinion');

expect((await s.call('GET', `/agreements/${a1}/opinion/1`)).status === 403, 'stranger -> 403');
expect((await apiClient('anon').call('GET', `/agreements/${a1}/opinion/1`)).status === 401, 'no session -> 401');
expect((await c.call('GET', `/agreements/${a1}/opinion/2`)).json.error === 'opinion_not_found', 'round 2 not ruled -> 404');
expect((await c.call('GET', `/agreements/${a1}/opinion/3`)).status === 400, 'round 3 -> 400');

// Integrity: tampered text, missing text.
await pool.query(`update app.opinions set canonical = replace(canonical, '40%', '90%') where reasoning_hash = $1`, [hB]);
const tampered = await c.call('GET', `/agreements/${a1}/opinion/1`);
expect(tampered.status === 503 && tampered.json.error === 'opinion_unavailable', 'tampered text is never served');
await pool.query('delete from app.opinions where reasoning_hash = $1', [hB]);
expect((await c.call('GET', `/agreements/${a1}/opinion/1`)).status === 503, 'missing text -> 503');
await storeOpinion(db, docB, 'test:judge');
expect((await c.call('GET', `/agreements/${a1}/opinion/1`)).status === 200, 're-stored original -> served again');

// The chain's split disagrees with the opinion's: verdict says 40% but points at a 30% opinion.
const h30 = await storeOpinion(db, draft(a2, 30), 'test:judge');
await rule(a2, 40, h30);
await waitFor(async () => (await c.call('GET', `/agreements/${a2}`)).json?.rulings?.length === 1, 'ruling 2 indexed');
const mism = await c.call('GET', `/agreements/${a2}/opinion/1`);
expect(mism.status === 503, 'opinion split != on-chain split -> refused');
// hasOpinion means the text is stored; the opinion route still verifies it before serving.
expect((await c.call('GET', `/agreements/${a2}`)).json.rulings[0].hasOpinion === true, 'hasOpinion only says text exists, the route still verifies');

await pool.end();
console.log('\nALL OPINION CHECKS PASSED');
