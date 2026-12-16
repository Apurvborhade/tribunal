import { base, baseSepolia } from 'viem/chains';

// Next inlines these at build time, so each must be written out in full.
export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
export const PAYMASTER_URL = process.env.NEXT_PUBLIC_PAYMASTER_URL;

const known = Number(process.env.NEXT_PUBLIC_CHAIN_ID ?? baseSepolia.id) === base.id ? base : baseSepolia;
export const RPC_URL = process.env.NEXT_PUBLIC_RPC_URL ?? known.rpcUrls.default.http[0];
export const chain = { ...known, rpcUrls: { default: { http: [RPC_URL] } } };
export const IS_TESTNET = !!known.testnet;

/** Pretend wallets on a local chain. Never in a production build. */
export const DEV_WALLETS = process.env.NODE_ENV !== 'production' && process.env.NEXT_PUBLIC_DEV_WALLETS === '1';

export const txUrl = (hash: string) => `${known.blockExplorers.default.url}/tx/${hash}`;
export const addressUrl = (a: string) => `${known.blockExplorers.default.url}/address/${a}`;
