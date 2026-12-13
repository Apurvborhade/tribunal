// Full local integration: anvil chain + deployed contracts + Ponder indexer + API.
// Provider makes offers via the API, client funds them on chain, indexer picks them up,
// then we check GET /agreements, GET /agreements/:id, assertParty and evidence visibility.
// Needs: API_URL api, RPC_URL anvil, ESCROW_VAULT_ADDRESS, USDC_ADDRESS, DATABASE_URL.
import { createPublicClient, createWalletClient, http, keccak256, parseAbi, toBytes, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { ulid } from 'ulid';
import { acceptDomain, acceptTypes } from '@repo/contracts';
import { createDb, evidence } from '@repo/db';
import { CHAIN_ID, client as apiClient, expect } from './_client.js';

const RPC = process.env.RPC_URL!;
const VAULT = process.env.ESCROW_VAULT_ADDRESS as Address;
const USDC = process.env.USDC_ADDRESS as Address;

// Anvil's well-known public dev keys (accounts 2, 3, 4). Local chain only.
const providerAcct = privateKeyToAccount('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a');
const clientAcct = privateKeyToAccount('0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6');
const strangerAcct = privateKeyToAccount('0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a');

const chain = { ...baseSepolia, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const wallet = (a: typeof providerAcct) => createWalletClient({ account: a, chain, transport: http(RPC) });
const vaultAbi = parseAbi([
  'function createAgreement(address provider,uint128 amount,uint48 deadline,bytes32 termsHash,uint256 nonce,bytes providerSig) returns (uint256)',
  'function markDelivered(uint256 id)',
  'function openDispute(uint256 id)',
  'function commitEvidence(uint256 id, bytes32 hash)',
  'function nextId() view returns (uint256)',
]);
const usdcAbi = parseAbi(['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)']);

async function send(acct: typeof providerAcct, address: Address, abi: any, functionName: string, args: unknown[]) {
  const hash = await wallet(acct).writeContract({ address, abi, functionName, args } as any);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${functionName} reverted`);
}

// ---------------------------------------------------------------- setup: offers via API, funding on chain
const p = apiClient('provider'); await p.login(providerAcct);
const c = apiClient('client'); await c.login(clientAcct);
const s = apiClient('stranger'); await s.login(strangerAcct);

const { json: t } = await p.call('POST', '/terms', { terms: { title: 'E2E job', description: 'integration test ' + Date.now() } });
const firstId = await pub.readContract({ address: VAULT, abi: vaultAbi, functionName: 'nextId' });

await send(clientAcct, USDC, usdcAbi, 'mint', [clientAcct.address, 1_000_000n]);
await send(clientAcct, USDC, usdcAbi, 'approve', [VAULT, 1_000_000n]);

const ids: bigint[] = [];
for (let i = 0; i < 3; i++) {
  // NOTE: amounts are tiny because Deploy.s.sol sets maxTotal = 4000 base units.
  const offer = { client: clientAcct.address, amount: '1000', deadline: Math.floor(Date.now() / 1000) + 86400,
    termsHash: t.termsHash as Hex, nonce: String(Date.now() * 10 + i) };
  const signature = await providerAcct.signTypedData({
    domain: acceptDomain(CHAIN_ID, VAULT), types: acceptTypes, primaryType: 'Accept',
    message: { ...offer, provider: providerAcct.address, amount: BigInt(offer.amount), nonce: BigInt(offer.nonce) },
  });
  const { json: o } = await p.call('POST', '/offers', { ...offer, signature });
  const { json: view } = await c.call('GET', `/offers/${o.id}`);           // client opens the link
  await send(clientAcct, VAULT, vaultAbi, 'createAgreement',
    [view.provider, BigInt(view.amount), view.deadline, view.termsHash, BigInt(view.nonce), view.signature]);
  ids.push(firstId + BigInt(i));
}
const [a1, a2] = ids as [bigint, bigint, bigint];

// a1: delivered -> disputed -> both commit evidence
await send(providerAcct, VAULT, vaultAbi, 'markDelivered', [a1]);
await send(clientAcct, VAULT, vaultAbi, 'openDispute', [a1]);
const provHash = keccak256(toBytes('provider-file'));
const cliHash = keccak256(toBytes('client-file'));
await send(providerAcct, VAULT, vaultAbi, 'commitEvidence', [a1, provHash]);
await send(clientAcct, VAULT, vaultAbi, 'commitEvidence', [a1, cliHash]);

// Evidence upload API is not built yet: insert the rows it would create.
const { db, pool } = createDb(process.env.DATABASE_URL!);
const row = (agreementId: bigint, by: string, sha256: string) => ({
  id: ulid(), agreementId, submittedBy: by.toLowerCase(), kind: 'file' as const, r2Key: 'x', sha256, size: 10,
  mime: 'application/pdf', wrappedKey: 'x', status: 'uploaded' as const,
});
await db.insert(evidence).values([
  row(a1, providerAcct.address, provHash), row(a1, clientAcct.address, cliHash),
  row(a2, providerAcct.address, keccak256(toBytes('delivery-proof'))), row(a2, clientAcct.address, keccak256(toBytes('client-early'))),
]);
await pool.end();

// wait for the indexer
for (let i = 0; i < 40; i++) {
  const r = await c.call('GET', `/agreements/${a1}`);
  if (r.json?.timeline?.length === 5) break;
  await new Promise((res) => setTimeout(res, 500));
}

// ---------------------------------------------------------------- assertions
console.log('\n=== checks');
const mineC = await c.call('GET', '/agreements?limit=100');
expect(ids.every((id) => mineC.json.items.some((x: any) => x.id === id.toString())), 'client sees all 3 agreements');
expect(mineC.json.items.every((x: any) => x.role === 'client'), 'role = client for client');
const mineP = await p.call('GET', '/agreements?role=provider&limit=100');
expect(mineP.json.items.filter((x: any) => ids.map(String).includes(x.id)).length === 3, 'provider sees them with role=provider');
const asClientOnly = await p.call('GET', '/agreements?role=client');
expect(asClientOnly.json.items.length === 0, 'provider has no agreements as client');
const strangerList = await s.call('GET', '/agreements');
expect(strangerList.json.items.length === 0, 'stranger sees nothing in their list');

const disputed = await c.call('GET', '/agreements?state=Disputed&limit=100');
expect(disputed.json.items.some((x: any) => x.id === String(a1)) && !disputed.json.items.some((x: any) => x.id === String(a2)), 'state filter works');
const bad = await c.call('GET', '/agreements?state=Nope');
expect(bad.status === 400, 'unknown state -> 400');

// pagination
const pg1 = await c.call('GET', '/agreements?limit=2');
const pg2 = await c.call('GET', `/agreements?limit=2&cursor=${pg1.json.nextCursor}`);
const seen = [...pg1.json.items, ...pg2.json.items].map((x: any) => x.id);
expect(pg1.json.items.length === 2 && pg1.json.nextCursor, 'page 1 has 2 + a cursor');
expect(new Set(seen).size === seen.length, 'pages do not overlap');
expect(BigInt(pg1.json.items[0].id) > BigInt(pg1.json.items[1].id), 'newest first');

// detail + authorisation
const d1 = await c.call('GET', `/agreements/${a1}`);
expect(d1.json.state === 'Disputed' && d1.json.terms?.title === 'E2E job', 'detail: state + terms');
expect(JSON.stringify(d1.json.timeline.map((e: any) => e.kind)) ===
  JSON.stringify(['Created', 'Delivered', 'DisputeOpened', 'EvidenceCommitted', 'EvidenceCommitted']), 'timeline in order');
expect(d1.json.timeline[1].actor === providerAcct.address.toLowerCase(), 'Delivered actor = provider');
expect(d1.json.timeline[2].actor === clientAcct.address.toLowerCase(), 'DisputeOpened actor = client');
expect((await s.call('GET', `/agreements/${a1}`)).status === 403, 'stranger -> 403 on detail');
expect((await c.call('GET', '/agreements/999999')).status === 404, 'unknown id -> 404');
expect((await apiClient('anon').call('GET', `/agreements/${a1}`)).status === 401, 'no session -> 401');

// evidence visibility
expect(d1.json.evidence.length === 2 && d1.json.evidence.every((e: any) => e.status === 'committed' && e.committedTx),
  'disputed: both files visible and marked committed from chain');
const d2c = await c.call('GET', `/agreements/${a2}`);
const d2p = await p.call('GET', `/agreements/${a2}`);
expect(d2c.json.evidence.length === 2, 'before dispute: client sees own + provider delivery proof');
expect(d2p.json.evidence.length === 1 && d2p.json.evidence[0].mine, 'before dispute: provider sees only own file');
expect(d2c.json.evidence.every((e: any) => e.status === 'uploaded'), 'not on chain -> still uploaded');

console.log('\nALL AGREEMENT CHECKS PASSED');
