// After `forge script script/Deploy.s.sol --broadcast`: read the contracts back from the chain and check
// they are wired together and configured as intended. Read-only; needs no key.
//
//   pnpm --filter @repo/contracts check-deploy      # reads packages/contracts/.env, see DEPLOY.md
//
// On success (and not on a local RPC) it writes deployments/<chainId>.json, and prints the .env lines to copy.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createPublicClient, getAddress, http, isAddress, parseAbi, type Address, type Hex } from 'viem';

const root = fileURLToPath(new URL('..', import.meta.url));
const need = (name: string) => {
  const v = process.env[name];
  if (!v) { console.error(`set ${name}`); process.exit(1); }
  return v;
};
const addr = (name: string): Address => {
  const v = need(name);
  if (!isAddress(v)) { console.error(`${name} is not an address`); process.exit(1); }
  return getAddress(v);
};

const rpc = process.env.RPC_URL ?? need('BASE_SEPOLIA_RPC');
const local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(rpc).hostname);
const want = { usdc: addr('USDC'), owner: addr('OWNER'), treasury: addr('TREASURY'), signer: addr('VERDICT_SIGNER') };
const limits = {
  maxEscrow: BigInt(process.env.MAX_ESCROW ?? 1_000_000_000),
  maxTotal: BigInt(process.env.MAX_TOTAL ?? 100_000_000_000),
  feeBps: Number(process.env.FEE_BPS ?? 20),
};

const client = createPublicClient({ transport: http(rpc) });
const chainId = await client.getChainId();
const run = JSON.parse(readFileSync(`${root}broadcast/Deploy.s.sol/${chainId}/run-latest.json`, 'utf8')) as {
  transactions: { hash: Hex; contractName: string; contractAddress: Address; transactionType: string }[];
};

let failed = 0;
const check = (ok: boolean, what: string) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

// Without --slow, forge sends the transactions together and can record the wrong hash next to a contract.
// So match each contract to the receipt that really created its address.
const receipts = await Promise.all(run.transactions.map((t) => client.getTransactionReceipt({ hash: t.hash })));
async function deployed(name: string) {
  const tx = run.transactions.find((t) => t.contractName === name && t.transactionType === 'CREATE');
  if (!tx) throw new Error(`no ${name} in the broadcast file`);
  const address = getAddress(tx.contractAddress);
  const r = receipts.find((x) => x.contractAddress && getAddress(x.contractAddress) === address);
  if (r?.status !== 'success') throw new Error(`no successful transaction created ${name} at ${address}`);
  check(true, `${name} deployed at ${address} (block ${r.blockNumber})`);
  return { address, block: r.blockNumber, tx: r.transactionHash };
}
const executor = await deployed('VerdictExecutor');
const court = await deployed('AppealCourt');
const vault = await deployed('EscrowVault');

const abi = parseAbi([
  'function owner() view returns (address)', 'function treasury() view returns (address)', 'function token() view returns (address)',
  'function usdc() view returns (address)', 'function executor() view returns (address)', 'function appealCourt() view returns (address)',
  'function vault() view returns (address)', 'function signer() view returns (address)', 'function paused() view returns (bool)',
  'function feeBps() view returns (uint16)', 'function maxEscrow() view returns (uint128)', 'function maxTotal() view returns (uint128)',
]);
const read = (address: Address, functionName: string) => client.readContract({ address, abi, functionName: functionName as 'owner' }) as Promise<unknown>;
async function is(label: string, at: Address, fn: string, expected: unknown) {
  const got = await read(at, fn).catch(() => 'call failed');
  check(got === expected, `${label}.${fn} = ${got}${got === expected ? '' : ` (expected ${expected})`}`);
}

await is('vault', vault.address, 'token', want.usdc);
await is('vault', vault.address, 'executor', executor.address);
await is('vault', vault.address, 'appealCourt', court.address);
await is('vault', vault.address, 'treasury', want.treasury);
await is('vault', vault.address, 'owner', want.owner);
await is('vault', vault.address, 'feeBps', limits.feeBps);
await is('vault', vault.address, 'maxEscrow', limits.maxEscrow);
await is('vault', vault.address, 'maxTotal', limits.maxTotal);
await is('vault', vault.address, 'paused', false);
await is('executor', executor.address, 'vault', vault.address);
await is('executor', executor.address, 'signer', want.signer);
await is('executor', executor.address, 'owner', want.owner);
await is('court', court.address, 'vault', vault.address);
await is('court', court.address, 'usdc', want.usdc);
await is('court', court.address, 'treasury', want.treasury);
await is('court', court.address, 'owner', want.owner);

// Anvil's test keys are public: anyone could use them on a real network.
const PUBLIC_KEYS = ['0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'];
if (!local) for (const k of ['owner', 'treasury', 'signer'] as const) check(!PUBLIC_KEYS.includes(want[k]), `${k} is not a public Anvil test account`);

if (failed) { console.error(`\n${failed} check(s) failed: do not use this deployment`); process.exit(1); }

const startBlock = [executor.block, court.block, vault.block].reduce((a, b) => (a < b ? a : b));
if (!local) {
  mkdirSync(`${root}deployments`, { recursive: true });
  writeFileSync(`${root}deployments/${chainId}.json`, JSON.stringify({
    chainId, startBlock: Number(startBlock), vault: vault.address, verdictExecutor: executor.address, appealCourt: court.address,
    ...want, maxEscrow: limits.maxEscrow.toString(), maxTotal: limits.maxTotal.toString(), feeBps: limits.feeBps,
    txs: { vault: vault.tx, verdictExecutor: executor.tx, appealCourt: court.tx },
  }, null, 2) + '\n');
  console.log(`\nwrote packages/contracts/deployments/${chainId}.json`);
}
console.log(`\nALL DEPLOY CHECKS PASSED. For .env:\n
CHAIN_ID=${chainId}
ESCROW_VAULT_ADDRESS=${vault.address}
VERDICT_EXECUTOR_ADDRESS=${executor.address}
APPEAL_COURT_ADDRESS=${court.address}
USDC_ADDRESS=${want.usdc}
START_BLOCK=${startBlock}`);
