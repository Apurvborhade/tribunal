// One real agreement on Base Sepolia, end to end: offer -> fund -> deliver -> dispute -> evidence -> ruling on chain.
// Needs the indexer, API, worker (signer + relayer on) and judge running. See packages/contracts/DEPLOY.md.
//
//   pnpm --filter api testnet:wallets        create the two test wallets (first time), show what to fund
//   pnpm --filter api testnet:smoke          run it, about 3 minutes
//   pnpm --filter api testnet:smoke 7        look at agreement 7 again (e.g. settled, 48 hours after the ruling)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createPublicClient, createWalletClient, formatEther, formatUnits, http, parseAbi, parseEther, parseEventLogs, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { REPO_ROOT } from '@repo/config/storage';
import { acceptDomain, acceptTypes } from '@repo/contracts';
import { API, CHAIN_ID, client as apiClient, expect } from './_client.js';

const need = (k: string) => { const v = process.env[k]; if (!v) { console.error(`set ${k} in the root .env`); process.exit(1); } return v; };
const RPC = need('RPC_URL');
const VAULT = need('ESCROW_VAULT_ADDRESS') as Address;
const USDC = need('USDC_ADDRESS') as Address;
const AMOUNT = 1_000_000n;                     // 1 USDC
const PROVIDER_GAS = parseEther('0.0001');     // the client wallet passes this on, so only one wallet needs funding
const CLIENT_GAS = parseEther('0.0005');
const WALLETS = process.env.SMOKE_WALLETS ?? resolve(REPO_ROOT, '.data/testnet-wallets.json');   // gitignored
const tx = (h: string) => `https://sepolia.basescan.org/tx/${h}`;

const chain = { ...baseSepolia, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 6, retryDelay: 500 }) });
const usdcAbi = parseAbi(['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);
const vaultAbi = parseAbi([
  'function createAgreement(address provider,uint128 amount,uint48 deadline,bytes32 termsHash,uint256 nonce,bytes providerSig) returns (uint256)',
  'function markDelivered(uint256 id)', 'function openDispute(uint256 id)', 'function commitEvidence(uint256 id, bytes32 hash)',
  'function feeBps() view returns (uint16)',
  'event AgreementCreated(uint256 indexed id, address indexed client, address indexed provider, uint128 amount, uint48 deadline, bytes32 termsHash, uint256 nonce)',
]);

// ---- wallets: made for this test only, kept in a gitignored file, never used for anything of value
if (!existsSync(WALLETS)) {
  mkdirSync(dirname(WALLETS), { recursive: true });
  writeFileSync(WALLETS, JSON.stringify({ client: generatePrivateKey(), provider: generatePrivateKey() }, null, 2), { mode: 0o600 });
}
const saved = JSON.parse(readFileSync(WALLETS, 'utf8')) as { client: Hex; provider: Hex };
const clientAcct = privateKeyToAccount(saved.client);
const providerAcct = privateKeyToAccount(saved.provider);

const eth = (a: Address) => pub.getBalance({ address: a });
const usdc = (a: Address) => pub.readContract({ address: USDC, abi: usdcAbi, functionName: 'balanceOf', args: [a] });
const cost = AMOUNT + AMOUNT * BigInt(await pub.readContract({ address: VAULT, abi: vaultAbi, functionName: 'feeBps' })) / 10_000n;

async function funded() {
  const [e, u] = [await eth(clientAcct.address), await usdc(clientAcct.address)];
  console.log(`client   ${clientAcct.address}  ${formatEther(e)} ETH, ${formatUnits(u, 6)} USDC`);
  console.log(`provider ${providerAcct.address}  ${formatEther(await eth(providerAcct.address))} ETH (funded by the client wallet)`);
  const missing = [...(e < CLIENT_GAS ? ['0.001 ETH'] : []), ...(u < cost ? [`${formatUnits(cost, 6)} USDC or more (https://faucet.circle.com, Base Sepolia)`] : [])];
  if (missing.length) console.log(`\nSend to the CLIENT wallet: ${missing.join(' and ')}`);
  return missing.length === 0;
}

/** Simulate until it passes (public RPC nodes can lag a block behind each other), then send exactly once. */
async function send(acct: PrivateKeyAccount, address: Address, abi: any, functionName: string, args: unknown[]) {
  for (let i = 0; ; i++) {
    try { await pub.simulateContract({ account: acct, address, abi, functionName, args } as any); break; }
    catch (e) { if (i === 9) throw e; await new Promise((r) => setTimeout(r, 1500)); }
  }
  const w = createWalletClient({ account: acct, chain, transport: http(RPC) });
  const hash = await w.writeContract({ address, abi, functionName, args } as any);
  const r = await pub.waitForTransactionReceipt({ hash, confirmations: 2 });
  expect(r.status === 'success', `${functionName}  ${tx(hash)}`);
  return r;
}
async function until<T>(what: string, seconds: number, fn: () => Promise<T | null | undefined | false>): Promise<T> {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const v = await fn();
    if (v) { console.log('  ok -', what); return v; }
    if (Date.now() > end) { console.error(`\nFAIL: waited ${seconds}s for: ${what}`); process.exit(1); }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

if (process.argv[2] === 'wallets') { if (await funded()) console.log('\nFunded: ready to run testnet:smoke'); process.exit(0); }

expect(CHAIN_ID === 84532 && await pub.getChainId() === 84532, 'network is Base Sepolia');
const ready = await fetch(`${API}/ready`).then((r) => r.json(), () => null) as { ready?: boolean } | null;
expect(ready?.ready, `API and indexer ready (${ready ? JSON.stringify(ready) : `nothing answers at ${API}`})`);

const p = apiClient('provider'); const c = apiClient('client');
await p.login(providerAcct); await c.login(clientAcct);

if (process.argv[2]) {
  const a = await c.call('GET', `/agreements/${process.argv[2]}`);
  const k = await c.call('GET', `/agreements/${process.argv[2]}/case`);
  expect(a.status === 200, 'agreement found');
  console.log(`\nagreement ${process.argv[2]}: ${a.json.state}; appeal window closes: ${k.json?.appealWindowClosesAt ?? '-'}`);
  console.log(`client ${formatUnits(await usdc(clientAcct.address), 6)} USDC, provider ${formatUnits(await usdc(providerAcct.address), 6)} USDC`);
  process.exit(0);
}

if (!await funded()) process.exit(1);
if (await eth(providerAcct.address) < PROVIDER_GAS / 2n) {
  const hash = await createWalletClient({ account: clientAcct, chain, transport: http(RPC) }).sendTransaction({ to: providerAcct.address, value: PROVIDER_GAS });
  await pub.waitForTransactionReceipt({ hash, confirmations: 2 });
  console.log('  ok - provider wallet has gas');
}

console.log('\n=== offer and funding');
const { json: t } = await p.call('POST', '/terms', { terms: { title: 'Testnet smoke test: logo', description: `A logo as SVG and PNG. Run ${new Date().toISOString()}`, deliverables: ['logo.svg', 'logo.png'] } });
const offer = { client: clientAcct.address, amount: AMOUNT.toString(), deadline: Math.floor(Date.now() / 1000) + 86_400, termsHash: t.termsHash as Hex, nonce: String(Date.now()) };
const signature = await providerAcct.signTypedData({
  domain: acceptDomain(CHAIN_ID, VAULT), types: acceptTypes, primaryType: 'Accept',
  message: { ...offer, provider: providerAcct.address, amount: AMOUNT, nonce: BigInt(offer.nonce) },
});
const o = await p.call('POST', '/offers', { ...offer, signature });
expect(o.status === 201, 'offer stored');
if (await pub.readContract({ address: USDC, abi: usdcAbi, functionName: 'allowance', args: [clientAcct.address, VAULT] }) < cost) {
  await send(clientAcct, USDC, usdcAbi, 'approve', [VAULT, cost]);
}
const created = await send(clientAcct, VAULT, vaultAbi, 'createAgreement', [providerAcct.address, AMOUNT, offer.deadline, offer.termsHash, BigInt(offer.nonce), signature]);
const id = parseEventLogs({ abi: vaultAbi, logs: created.logs, eventName: 'AgreementCreated' })[0]!.args.id;
console.log(`  agreement ${id}`);
await until('API shows the offer funded', 120, async () => (await c.call('GET', `/offers/${o.json.id}`)).json.agreementId === id.toString());

console.log('\n=== dispute and evidence');
await send(providerAcct, VAULT, vaultAbi, 'markDelivered', [id]);
await send(clientAcct, VAULT, vaultAbi, 'openDispute', [id]);
await until('case opened', 120, async () => (await c.call('GET', `/agreements/${id}/case`)).json.rounds?.length === 1);
for (const [who, acct, text] of [[p, providerAcct, 'Both files were delivered on time.'], [c, clientAcct, 'The PNG file is missing.']] as const) {
  const { put } = await who.upload(id, 'text/plain', Buffer.from(text), 'statement.txt');
  expect(put?.status === 200, 'evidence uploaded');
  await send(acct, VAULT, vaultAbi, 'commitEvidence', [id, put!.json.sha256]);
}
await until('both files committed on chain', 120, async () =>
  (await c.call('GET', `/agreements/${id}`)).json.evidence.filter((e: any) => e.status === 'committed').length === 2);
await p.call('POST', `/agreements/${id}/case/ready`);
await c.call('POST', `/agreements/${id}/case/ready`);

console.log('\n=== ruling: judge, signer and relayer');
const round = await until('ruling on chain', 300, async () => {
  const r = (await c.call('GET', `/agreements/${id}/case`)).json.rounds[0];
  if (r.stage === 'under_review') { console.error('\nFAIL: the judge gave up; see its log, or `ops status`'); process.exit(1); }
  return r.ruling && r;
});
const op = await c.call('GET', `/agreements/${id}/opinion/1`);
expect(op.status === 200, 'the opinion behind the ruling can be read');
const after = (await c.call('GET', `/agreements/${id}/case`)).json;
console.log(`
SMOKE TEST PASSED
  agreement ${id}: ${round.ruling.clientPct}% back to the client, ${100 - round.ruling.clientPct}% to the provider
  ruling    ${tx(round.ruling.tx)}
  The money moves after the appeal window, at ${after.appealWindowClosesAt}. The worker does it if it is running then.
  Check with:  pnpm --filter api testnet:smoke ${id}`);
process.exit(0);
