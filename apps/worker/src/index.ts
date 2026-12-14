// Worker: the change feed, and (when VERDICT_SIGNER is on) the verdict signer. Each is its own loop
// with its own backoff, so a KMS outage does not stall the feed and vice versa.
import { createPublicClient, http, type Address, type Chain, type Hex } from 'viem';
import { anvil, base, baseSepolia } from 'viem/chains';
import { env } from '@repo/config/worker';
import { createDb } from '@repo/db';
import { createVerdictSigner } from '@repo/signer';
import { processBatch } from './feed.js';
import { log } from './log.js';
import { signDueVerdicts } from './verdicts.js';

const chains: Record<number, Chain> = { [base.id]: base, [baseSepolia.id]: baseSepolia, [anvil.id]: anvil };
const chain = chains[env.CHAIN_ID];
if (!chain) throw new Error(`Unsupported CHAIN_ID ${env.CHAIN_ID}`);

const { db, pool } = createDb(env.DATABASE_URL);
const client = createPublicClient({ chain, transport: http(env.RPC_URL) });
const feedDeps = { db, client, vault: env.ESCROW_VAULT_ADDRESS as Address, batch: env.FEED_BATCH, confirmations: env.FEED_CONFIRMATIONS,
  evidenceWindowMs: env.EVIDENCE_WINDOW_HOURS * 3_600_000 };

let running = true;
const wakers = new Set<() => void>();
const sleep = (ms: number) => new Promise<void>((r) => {
  const done = () => { clearTimeout(t); wakers.delete(done); r(); };
  const t = setTimeout(done, ms); wakers.add(done);
});

/** Run `step` until shutdown. `step` returns true when it should run again at once (more work waiting). */
async function loop(name: string, pollMs: number, step: () => Promise<boolean>) {
  let failures = 0;
  while (running) {
    try {
      const more = await step();
      failures = 0;
      if (!more) await sleep(pollMs);
    } catch (err) {
      failures++;
      const backoff = Math.min(30_000, 1000 * 2 ** Math.min(failures, 5));
      log.error(`${name} failed`, { err, failures, retryInMs: backoff });
      await sleep(backoff);
    }
  }
}

async function main() {
  const loops = [loop('feed batch', env.FEED_POLL_MS, async () => (await processBatch(feedDeps)) >= env.FEED_BATCH)];
  log.info('change feed started', { chainId: env.CHAIN_ID, confirmations: env.FEED_CONFIRMATIONS });

  if (env.VERDICT_SIGNER !== 'off') {
    const signer = createVerdictSigner(env.VERDICT_SIGNER === 'local'
      ? { VERDICT_SIGNER: 'local', VERDICT_SIGNER_KEY: env.VERDICT_SIGNER_KEY as Hex }
      : { VERDICT_SIGNER: 'kms', VERDICT_KMS_KEY_ID: env.VERDICT_KMS_KEY_ID! });
    const verdictDeps = { db, client, signer, chainId: env.CHAIN_ID,
      executor: env.VERDICT_EXECUTOR_ADDRESS as Address, ttlSec: Math.round(env.VERDICT_TTL_HOURS * 3600) };
    const address = await signer.address().catch((err) => { log.error('verdict signer key unavailable; will keep trying', { err }); return null; });
    log.info('verdict signer started', { kind: signer.kind, address, executor: verdictDeps.executor });
    let notSigner = false;
    loops.push(loop('verdict signing', env.VERDICT_POLL_MS, async () => {
      const r = await signDueVerdicts(verdictDeps);
      if (r.notSigner && !notSigner) {
        log.error('verdict signer is not the executor\'s signer; signing nothing', { onChain: r.onChainSigner, us: await signer.address(), waiting: r.waiting });
      }
      if (r.notSigner === undefined && r.signed + r.refused + r.waiting > 0 && notSigner) log.info('verdict signer authorised again');
      if (r.signed + r.refused + r.waiting > 0) notSigner = !!r.notSigner;
      return r.signed > 0;
    }));
  } else {
    log.info('verdict signer off');
  }

  await Promise.all(loops);
  await pool.end();
  log.info('worker stopped');
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { running = false; for (const w of [...wakers]) w(); });
await main();
