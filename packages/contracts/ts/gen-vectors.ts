// Regenerates ts/vectors/accept.json. Only run this when the typed data INTENTIONALLY changes,
// then make sure `forge test --mt GoldenVectors` and `pnpm test:ts` still pass.
import { writeFileSync } from 'node:fs';
import { hashTypedData, keccak256, toBytes, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { acceptDomain, acceptTypes, verdictDomain, verdictTypes, type AcceptMessage, type VerdictMessage } from './eip712.js';

// Deterministic, PUBLIC test keys. Never fund these.
const providerKey = keccak256(toBytes('tribunal.golden.provider'));
const provider = privateKeyToAccount(providerKey);
const client = privateKeyToAccount(keccak256(toBytes('tribunal.golden.client'))).address;

const cases: { name: string; chainId: number; vault: Address; message: Omit<AcceptMessage, 'provider' | 'client'> }[] = [
  {
    name: 'basic base-sepolia offer',
    chainId: 84532,
    vault: '0x34a1d3fff3958843c43ad80f30b94c510645c316',
    message: { amount: 100_000_000n, deadline: 1_900_000_000, termsHash: keccak256(toBytes('{"title":"logo"}')), nonce: 1n },
  },
  {
    name: 'edge values (uint48 max deadline, huge nonce, mainnet chain id)',
    chainId: 8453,
    vault: '0x00000000000000000000000000000000000000aa',
    message: { amount: 1n, deadline: 2 ** 48 - 1, termsHash: ('0x' + 'ff'.repeat(32)) as Hex, nonce: (1n << 255n) + 12345n },
  },
];

const vectors = await Promise.all(cases.map(async (c) => {
  const message: AcceptMessage = { ...c.message, client, provider: provider.address };
  const domain = acceptDomain(c.chainId, c.vault);
  const digest = hashTypedData({ domain, types: acceptTypes, primaryType: 'Accept', message });
  const signature = await provider.signTypedData({ domain, types: acceptTypes, primaryType: 'Accept', message });
  return {
    name: c.name,
    chainId: c.chainId,
    verifyingContract: c.vault,
    client,
    provider: provider.address,
    amount: message.amount.toString(),
    deadline: message.deadline.toString(),
    termsHash: message.termsHash,
    nonce: message.nonce.toString(),
    digest,
    signature,
  };
}));

writeFileSync(new URL('./vectors/accept.json', import.meta.url), JSON.stringify({ providerKey, vectors }, null, 2) + '\n');
console.log(`wrote ${vectors.length} accept vectors`);

// ---- verdicts
const signerKey = keccak256(toBytes('tribunal.golden.verdict-signer'));
const signer = privateKeyToAccount(signerKey);
const verdictCases: { name: string; chainId: number; executor: Address; message: VerdictMessage }[] = [
  { name: 'round 1, 30% to client', chainId: 84532, executor: '0x5b73c5498c1e3b4dba84de0f1833c4a029d90519',
    message: { agreementId: 42n, round: 1, clientPct: 30, reasoningHash: keccak256(toBytes('opinion')), validUntil: 1_900_000_000 } },
  { name: 'round 2, edge values', chainId: 8453, executor: '0x00000000000000000000000000000000000000bb',
    message: { agreementId: (1n << 200n) + 7n, round: 2, clientPct: 100, reasoningHash: ('0x' + 'ee'.repeat(32)) as Hex, validUntil: 2 ** 48 - 1 } },
];
const verdicts = await Promise.all(verdictCases.map(async (c) => {
  const args = { domain: verdictDomain(c.chainId, c.executor), types: verdictTypes, primaryType: 'Verdict', message: c.message } as const;
  return {
    name: c.name, chainId: c.chainId, verifyingContract: c.executor, signer: signer.address,
    agreementId: c.message.agreementId.toString(), round: c.message.round, clientPct: c.message.clientPct,
    reasoningHash: c.message.reasoningHash, validUntil: c.message.validUntil.toString(),
    digest: hashTypedData(args), signature: await signer.signTypedData(args),
  };
}));
writeFileSync(new URL('./vectors/verdict.json', import.meta.url), JSON.stringify({ signerKey, vectors: verdicts }, null, 2) + '\n');
console.log(`wrote ${verdicts.length} verdict vectors`);
