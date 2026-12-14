// Local-chain helpers shared by the e2e scripts (anvil + deployed contracts + Ponder + API).
import { createPublicClient, createWalletClient, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { acceptDomain, acceptTypes } from '@repo/contracts';
import { CHAIN_ID, client as apiClient } from './_client.js';

export const RPC = process.env.RPC_URL!;
export const VAULT = process.env.ESCROW_VAULT_ADDRESS as Address;
export const USDC = process.env.USDC_ADDRESS as Address;

// Anvil's well-known public dev keys (accounts 2, 3, 4). Local chain only.
export const providerAcct = privateKeyToAccount('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a');
export const clientAcct = privateKeyToAccount('0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6');
export const strangerAcct = privateKeyToAccount('0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a');

const chain = { ...baseSepolia, rpcUrls: { default: { http: [RPC] } } };
export const pub = createPublicClient({ chain, transport: http(RPC) });
export const vaultAbi = parseAbi([
  'function createAgreement(address provider,uint128 amount,uint48 deadline,bytes32 termsHash,uint256 nonce,bytes providerSig) returns (uint256)',
  'function markDelivered(uint256 id)',
  'function openDispute(uint256 id)',
  'function commitEvidence(uint256 id, bytes32 hash)',
  'function cancelNonce(uint256 nonce)',
  'function usedNonce(address provider, uint256 nonce) view returns (bool)',
  'function nextId() view returns (uint256)',
]);
const usdcAbi = parseAbi(['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)']);

export async function send(acct: PrivateKeyAccount, address: Address, abi: any, functionName: string, args: unknown[], opts: { gas?: bigint } = {}) {
  const w = createWalletClient({ account: acct, chain, transport: http(RPC) });
  const hash = await w.writeContract({ address, abi, functionName, args, ...opts } as any);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${functionName} reverted`);
}

export async function loggedIn() {
  const p = apiClient('provider'); await p.login(providerAcct);
  const c = apiClient('client'); await c.login(clientAcct);
  const s = apiClient('stranger'); await s.login(strangerAcct);
  return { p, c, s };
}

/** Provider stores terms + signs offers through the API; client funds each on chain. Returns agreement ids. */
export async function createAgreements(p: ReturnType<typeof apiClient>, c: ReturnType<typeof apiClient>, n: number, title: string) {
  const { json: t } = await p.call('POST', '/terms', { terms: { title, description: `test ${Date.now()}` } });
  const firstId = await pub.readContract({ address: VAULT, abi: vaultAbi, functionName: 'nextId' });
  await send(clientAcct, USDC, usdcAbi, 'mint', [clientAcct.address, 1_000_000n]);
  await send(clientAcct, USDC, usdcAbi, 'approve', [VAULT, 1_000_000n]);
  const ids: bigint[] = [];
  for (let i = 0; i < n; i++) {
    // Tiny amounts (base units): plenty of room under the local caps.
    const offer = { client: clientAcct.address, amount: '500', deadline: Math.floor(Date.now() / 1000) + 86400,
      termsHash: t.termsHash as Hex, nonce: String(Date.now() * 10 + i) };
    const signature = await providerAcct.signTypedData({
      domain: acceptDomain(CHAIN_ID, VAULT), types: acceptTypes, primaryType: 'Accept',
      message: { ...offer, provider: providerAcct.address, amount: BigInt(offer.amount), nonce: BigInt(offer.nonce) },
    });
    const { json: o } = await p.call('POST', '/offers', { ...offer, signature });
    const { json: v } = await c.call('GET', `/offers/${o.id}`);
    await send(clientAcct, VAULT, vaultAbi, 'createAgreement',
      [v.provider, BigInt(v.amount), v.deadline, v.termsHash, BigInt(v.nonce), v.signature]);
    ids.push(firstId + BigInt(i));
  }
  return ids;
}

/** Poll the API until the indexer reflects a condition. */
export async function waitFor(fn: () => Promise<boolean>, what: string) {
  for (let i = 0; i < 60; i++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 500)); }
  throw new Error(`timed out waiting for: ${what}`);
}
