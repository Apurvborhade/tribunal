// Full local integration: anvil + contracts + Ponder + API.
// GET /agreements, GET /agreements/:id, assertParty and evidence visibility.
// Env: API_URL, RPC_URL, ESCROW_VAULT_ADDRESS, USDC_ADDRESS (see apps/api/scripts/README.md).
import { client as apiClient, expect } from './_client.js';
import { VAULT, clientAcct, createAgreements, loggedIn, providerAcct, send, vaultAbi, waitFor } from './_chain.js';

const { p, c, s } = await loggedIn();
const ids = await createAgreements(p, c, 3, 'E2E job');
const [a1, a2] = ids as [bigint, bigint, bigint];

// a1: delivered -> disputed -> both upload and commit evidence
await send(providerAcct, VAULT, vaultAbi, 'markDelivered', [a1]);
await send(clientAcct, VAULT, vaultAbi, 'openDispute', [a1]);
// The API reads state from the indexer, which trails the chain by a moment.
await waitFor(async () => (await c.call('GET', `/agreements/${a1}`)).json?.state === 'Disputed', 'Disputed indexed');
for (const [who, acct, text] of [[p, providerAcct, 'provider says done'], [c, clientAcct, 'client says not done']] as const) {
  const { put } = await who.upload(a1, 'text/plain', Buffer.from(text));
  await send(acct, VAULT, vaultAbi, 'commitEvidence', [a1, put!.json.sha256]);
}
// a2: delivered only; both upload, nobody commits
await send(providerAcct, VAULT, vaultAbi, 'markDelivered', [a2]);
await waitFor(async () => (await c.call('GET', `/agreements/${a2}`)).json?.state === 'Delivered', 'Delivered indexed');
await p.upload(a2, 'text/plain', Buffer.from('delivery proof'));
await c.upload(a2, 'text/plain', Buffer.from('client early note'));

await waitFor(async () => (await c.call('GET', `/agreements/${a1}`)).json?.timeline?.length === 5, 'indexer');

console.log('\n=== checks');
const mineC = await c.call('GET', '/agreements?limit=100');
expect(ids.every((id) => mineC.json.items.some((x: any) => x.id === id.toString())), 'client sees all 3 agreements');
expect(mineC.json.items.every((x: any) => x.role === 'client'), 'role = client for client');
const mineP = await p.call('GET', '/agreements?role=provider&limit=100');
expect(mineP.json.items.filter((x: any) => ids.map(String).includes(x.id)).length === 3, 'provider sees them with role=provider');
expect((await p.call('GET', '/agreements?role=client')).json.items.length === 0, 'provider has no agreements as client');
expect((await s.call('GET', '/agreements')).json.items.length === 0, 'stranger sees nothing in their list');

const disputed = await c.call('GET', '/agreements?state=Disputed&limit=100');
expect(disputed.json.items.some((x: any) => x.id === String(a1)) && !disputed.json.items.some((x: any) => x.id === String(a2)), 'state filter works');
expect((await c.call('GET', '/agreements?state=Nope')).status === 400, 'unknown state -> 400');

const pg1 = await c.call('GET', '/agreements?limit=2');
const pg2 = await c.call('GET', `/agreements?limit=2&cursor=${pg1.json.nextCursor}`);
const seen = [...pg1.json.items, ...pg2.json.items].map((x: any) => x.id);
expect(pg1.json.items.length === 2 && pg1.json.nextCursor, 'page 1 has 2 + a cursor');
expect(new Set(seen).size === seen.length, 'pages do not overlap');
expect(BigInt(pg1.json.items[0].id) > BigInt(pg1.json.items[1].id), 'newest first');

const d1 = await c.call('GET', `/agreements/${a1}`);
expect(d1.json.state === 'Disputed' && d1.json.terms?.title === 'E2E job', 'detail: state + terms');
expect(JSON.stringify(d1.json.timeline.map((e: any) => e.kind)) ===
  JSON.stringify(['Created', 'Delivered', 'DisputeOpened', 'EvidenceCommitted', 'EvidenceCommitted']), 'timeline in order');
expect(d1.json.timeline[1].actor === providerAcct.address.toLowerCase(), 'Delivered actor = provider');
expect(d1.json.timeline[2].actor === clientAcct.address.toLowerCase(), 'DisputeOpened actor = client');
expect((await s.call('GET', `/agreements/${a1}`)).status === 403, 'stranger -> 403 on detail');
expect((await c.call('GET', '/agreements/999999')).status === 404, 'unknown id -> 404');
expect((await apiClient('anon').call('GET', `/agreements/${a1}`)).status === 401, 'no session -> 401');

expect(d1.json.evidence.length === 2 && d1.json.evidence.every((e: any) => e.status === 'committed' && e.committedTx),
  'disputed: both files visible and marked committed from chain');
const d2c = await c.call('GET', `/agreements/${a2}`);
const d2p = await p.call('GET', `/agreements/${a2}`);
expect(d2c.json.evidence.length === 2, 'before dispute: client sees own + provider delivery proof');
expect(d2p.json.evidence.length === 1 && d2p.json.evidence[0].mine, 'before dispute: provider sees only own file');
expect(d2c.json.evidence.every((e: any) => e.status === 'uploaded' && e.stale === false), 'not on chain -> uploaded, not stale yet');

console.log('\nALL AGREEMENT CHECKS PASSED');
