import { env } from '@repo/config';
import { createDb } from '@repo/db';
import { LocalKeyWrapper, type KeyWrapper } from '@repo/shared';
import { createPublicClient, http, type Chain } from 'viem';
import { anvil, base, baseSepolia } from 'viem/chains';
import { FsBlobStore, R2BlobStore, type BlobStore } from './blobstore.js';

const chains: Record<number, Chain> = { [base.id]: base, [baseSepolia.id]: baseSepolia, [anvil.id]: anvil };
const chain = chains[env.CHAIN_ID];
if (!chain) throw new Error(`Unsupported CHAIN_ID ${env.CHAIN_ID}`);

export const { db, pool } = createDb(env.DATABASE_URL);

// Used to verify signatures. For smart accounts it calls the account contract
// (ERC-1271) or simulates its deployment (ERC-6492), so it needs a working RPC.
export const publicClient = createPublicClient({ chain, transport: http(env.RPC_URL) });

// Encrypted evidence bytes: local disk in dev, R2 in prod.
export const blobStore: BlobStore = env.BLOB_STORE === 'r2'
  ? new R2BlobStore({
      accountId: env.R2_ACCOUNT_ID!, accessKeyId: env.R2_ACCESS_KEY_ID!,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY!, bucket: env.R2_BUCKET!,
    })
  : new FsBlobStore(env.BLOB_DIR);

// Wraps per-file data keys. TODO(prod): AWS KMS implementation of KeyWrapper.
export const keyWrapper: KeyWrapper = new LocalKeyWrapper(env.EVIDENCE_MASTER_KEY);
