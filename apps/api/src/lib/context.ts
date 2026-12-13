import { env } from '@repo/config';
import { createDb } from '@repo/db';
import { createPublicClient, http, type Chain } from 'viem';
import { anvil, base, baseSepolia } from 'viem/chains';

const chains: Record<number, Chain> = { [base.id]: base, [baseSepolia.id]: baseSepolia, [anvil.id]: anvil };
const chain = chains[env.CHAIN_ID];
if (!chain) throw new Error(`Unsupported CHAIN_ID ${env.CHAIN_ID}`);

export const { db, pool } = createDb(env.DATABASE_URL);

// Used to verify signatures. For smart accounts it calls the account contract
// (ERC-1271) or simulates its deployment (ERC-6492), so it needs a working RPC.
export const publicClient = createPublicClient({ chain, transport: http(env.RPC_URL) });
