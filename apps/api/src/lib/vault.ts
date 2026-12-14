// Live parameters read from the EscrowVault, cached briefly so we do not hit the RPC per request.
// Source of truth for caps, fee and the other contract addresses: no copies in env to drift.
import { parseAbi, type Address } from 'viem';
import { env } from '@repo/config';
import { publicClient } from './context.js';

const abi = parseAbi([
  'function token() view returns (address)',
  'function executor() view returns (address)',
  'function appealCourt() view returns (address)',
  'function feeBps() view returns (uint16)',
  'function maxEscrow() view returns (uint128)',
  'function maxTotal() view returns (uint128)',
  'function totalEscrowed() view returns (uint256)',
  'function REVIEW_WINDOW() view returns (uint48)',
  'function APPEAL_WINDOW() view returns (uint48)',
  'function DEADLINE_GRACE() view returns (uint48)',
  'function VERDICT_TIMEOUT() view returns (uint48)',
  'function paused() view returns (bool)',
]);

export interface VaultParams {
  vault: Address;
  usdc: Address;
  verdictExecutor: Address;
  appealCourt: Address;
  feeBps: number;
  maxEscrow: bigint;
  maxTotal: bigint;
  totalEscrowed: bigint;
  reviewWindowSeconds: number;
  appealWindowSeconds: number;
  deadlineGraceSeconds: number;
  verdictTimeoutSeconds: number;
  paused: boolean;                 // owner stopped new agreements and deliveries
  fetchedAt: Date;
}

const TTL_MS = 60_000;
let cache: { value: VaultParams; at: number } | undefined;
let inflight: Promise<VaultParams> | undefined;

async function fetchParams(): Promise<VaultParams> {
  const address = env.ESCROW_VAULT_ADDRESS as Address;
  const call = <F extends (typeof abi)[number]['name']>(functionName: F) =>
    publicClient.readContract({ address, abi, functionName } as any) as Promise<any>;
  // multicall would be one RPC round trip, but not every local chain has Multicall3 deployed
  const [usdc, executor, court, feeBps, maxEscrow, maxTotal, total, review, appeal, grace, timeout, paused] = await Promise.all([
    call('token'), call('executor'), call('appealCourt'), call('feeBps'), call('maxEscrow'), call('maxTotal'),
    call('totalEscrowed'), call('REVIEW_WINDOW'), call('APPEAL_WINDOW'), call('DEADLINE_GRACE'), call('VERDICT_TIMEOUT'), call('paused'),
  ]);
  return {
    vault: address.toLowerCase() as Address,
    usdc: (usdc as string).toLowerCase() as Address,
    verdictExecutor: (executor as string).toLowerCase() as Address,
    appealCourt: (court as string).toLowerCase() as Address,
    feeBps: Number(feeBps),
    maxEscrow, maxTotal, totalEscrowed: total,
    reviewWindowSeconds: Number(review), appealWindowSeconds: Number(appeal), deadlineGraceSeconds: Number(grace),
    verdictTimeoutSeconds: Number(timeout),
    paused: Boolean(paused),
    fetchedAt: new Date(),
  };
}

/** Cached for 60 s. If the RPC is down and we have an older value, serve that rather than fail. */
export async function getVaultParams(): Promise<VaultParams> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.value;
  inflight ??= fetchParams()
    .then((value) => { cache = { value, at: Date.now() }; return value; })
    .catch((e) => { if (cache) return cache.value; throw e; })
    .finally(() => { inflight = undefined; });
  return inflight;
}

/** Effective per-offer cap: the vault's maxEscrow, optionally tightened by OFFER_MAX_AMOUNT. */
export async function offerCap(): Promise<bigint> {
  const { maxEscrow } = await getVaultParams();
  return env.OFFER_MAX_AMOUNT !== undefined && env.OFFER_MAX_AMOUNT < maxEscrow ? env.OFFER_MAX_AMOUNT : maxEscrow;
}
