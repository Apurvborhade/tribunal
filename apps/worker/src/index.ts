import { createPublicClient, http, type Address, type Chain } from 'viem';
import { anvil, base, baseSepolia } from 'viem/chains';
import { env } from '@repo/config/worker';
import { createDb } from '@repo/db';
import { processBatch } from './feed.js';
import { log } from './log.js';

const chains: Record<number, Chain> = { [base.id]: base, [baseSepolia.id]: baseSepolia, [anvil.id]: anvil };
const chain = chains[env.CHAIN_ID];
if (!chain) throw new Error(`Unsupported CHAIN_ID ${env.CHAIN_ID}`);

const { db, pool } = createDb(env.DATABASE_URL);
const client = createPublicClient({ chain, transport: http(env.RPC_URL) });
const deps = { db, client, vault: env.ESCROW_VAULT_ADDRESS as Address, batch: env.FEED_BATCH, confirmations: env.FEED_CONFIRMATIONS,
  evidenceWindowMs: env.EVIDENCE_WINDOW_HOURS * 3_600_000 };

let running = true;
let wake: (() => void) | undefined;
const sleep = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; });

async function main() {
  log.info('change feed started', { chainId: env.CHAIN_ID, confirmations: env.FEED_CONFIRMATIONS });
  let failures = 0;
  while (running) {
    try {
      const n = await processBatch(deps);
      failures = 0;
      if (n < env.FEED_BATCH) await sleep(env.FEED_POLL_MS);   // full batch: there is more, go again now
    } catch (err) {
      failures++;
      const backoff = Math.min(30_000, 1000 * 2 ** Math.min(failures, 5));
      log.error('feed batch failed', { err, failures, retryInMs: backoff });
      await sleep(backoff);
    }
  }
  await pool.end();
  log.info('change feed stopped');
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { running = false; wake?.(); });
await main();
