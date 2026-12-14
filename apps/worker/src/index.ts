// Worker: the change feed, and when configured the verdict signer, relayer, keeper and ops. Each is its own
// loop with its own backoff, so a KMS or RPC problem in one does not stall the others.
import { createPublicClient, http, parseAbi, type Address, type Chain, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { anvil, base, baseSepolia } from 'viem/chains';
import { env } from '@repo/config/worker';
import { createDb } from '@repo/db';
import { createVerdictSigner } from '@repo/signer';
import { processBatch } from './feed.js';
import { log } from './log.js';
import { createServer } from 'node:http';
import { keepOnce } from './keeper.js';
import { collectMetrics, metricsText, runOps } from './ops.js';
import { relayOnce } from './relayer.js';
import { signDueVerdicts } from './verdicts.js';

const chains: Record<number, Chain> = { [base.id]: base, [baseSepolia.id]: baseSepolia, [anvil.id]: anvil };
const chain: Chain = chains[env.CHAIN_ID] ?? (() => { throw new Error(`Unsupported CHAIN_ID ${env.CHAIN_ID}`); })();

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

  if (env.RELAYER_KEY) {
    const account = privateKeyToAccount(env.RELAYER_KEY as Hex);
    const executor = env.VERDICT_EXECUTOR_ADDRESS as Address;
    const vault = env.ESCROW_VAULT_ADDRESS as Address;
    const court = await client.readContract({ address: vault, abi: parseAbi(['function appealCourt() view returns (address)']), functionName: 'appealCourt' });
    const relayDeps = { db, pool, client, chain, account, vault, executor, court,
      confirmations: env.RELAYER_CONFIRMATIONS, rebroadcastMs: env.RELAYER_REBROADCAST_MS };
    const balance = await client.getBalance({ address: account.address }).catch(() => null);
    log.info('relayer started', { address: account.address, balanceWei: balance, court });
    if (balance === 0n) log.warn('relayer account has no ETH; transactions will fail until it is funded', { address: account.address });
    loops.push(loop('relayer pass', env.RELAYER_POLL_MS, async () => (await relayOnce(relayDeps)).sent > 0));
    if (env.KEEPER === 'on') {
      log.info('keeper started');
      loops.push(loop('keeper pass', env.KEEPER_POLL_MS, async () => { await keepOnce({ db, client, account, vault, executor, court }); return false; }));
    }
  } else {
    log.info('relayer off (no RELAYER_KEY)');
  }

  const opsDeps = { db, client, relayer: env.RELAYER_KEY ? privateKeyToAccount(env.RELAYER_KEY as Hex).address : undefined,
    caseAgeHours: env.ALERT_CASE_AGE_HOURS, judgingMinutes: env.ALERT_JUDGING_MINUTES, relayerMinWei: env.ALERT_RELAYER_MIN_WEI,
    repeatHours: env.ALERT_REPEAT_HOURS, webhookUrl: env.ALERT_WEBHOOK_URL };
  if (env.OPS === 'on') {
    log.info('ops started', { webhook: !!env.ALERT_WEBHOOK_URL, pollMs: env.OPS_POLL_MS });
    loops.push(loop('ops pass', env.OPS_POLL_MS, async () => { await runOps(opsDeps); return false; }));
  }
  let server: ReturnType<typeof createServer> | undefined;
  if (env.OPS_PORT) {
    server = createServer((req, res) => {
      if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true })); return; }
      if (req.url !== '/metrics') { res.writeHead(404).end(); return; }
      collectMetrics(opsDeps).then(
        (m) => res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' }).end(metricsText(m)),
        (err) => { log.error('metrics failed', { err }); res.writeHead(503).end(); },
      );
    }).listen(env.OPS_PORT, env.OPS_HOST, () => log.info('ops server listening', { host: env.OPS_HOST, port: env.OPS_PORT }));
  }

  await Promise.all(loops);
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  await pool.end();
  log.info('worker stopped');
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { running = false; for (const w of [...wakers]) w(); });
await main();
