import { sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '@repo/config';
import { EVIDENCE_MIME } from '@repo/shared';
import { db, publicClient } from '../lib/context.js';
import { CSRF_HEADER } from '../lib/session.js';
import { getVaultParams, offerCap } from '../lib/vault.js';

const Check = z.object({ ok: z.boolean(), ms: z.number(), error: z.string().optional() });
const Ready = z.object({
  ready: z.boolean(),
  checks: z.object({
    database: Check,
    indexer: Check.extend({
      backfilled: z.boolean().optional(),     // Ponder finished historical sync
      indexedBlock: z.number().optional(),
      headBlock: z.number().optional(),
      lagBlocks: z.number().optional(),
    }),
  }),
});

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number } & ({ ok: true; value: T } | { ok: false; error: string })> {
  const t = performance.now();
  try {
    const value = await fn();
    return { ok: true, value, ms: Math.round(performance.now() - t) };
  } catch (e) {
    return { ok: false, error: (e as Error).message, ms: Math.round(performance.now() - t) };
  }
}

async function fetchJson(url: string) {
  const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
  return { status: r.status, body: r.headers.get('content-type')?.includes('json') ? await r.json() : null };
}

export const systemRoutes: FastifyPluginAsyncZod = async (app) => {
  // Liveness: the process is up. Never touches dependencies (a DB blip must not get us restarted).
  app.get('/health', {
    schema: { tags: ['system'], response: { 200: z.object({ ok: z.literal(true) }) } },
  }, async () => ({ ok: true as const }));

  // Readiness: should a load balancer send traffic here? Needs the DB and an indexer that is
  // caught up, because every agreement read comes from indexed tables.
  app.get('/ready', {
    schema: { tags: ['system'], response: { 200: Ready, 503: Ready } },
  }, async (_req, reply) => {
    const [database, indexer] = await Promise.all([
      timed(() => db.execute(sql`select 1`)),
      timed(async () => {
        const [status, ready, head] = await Promise.all([
          fetchJson(`${env.INDEXER_URL}/status`),
          fetchJson(`${env.INDEXER_URL}/ready`),
          publicClient.getBlockNumber(),
        ]);
        const entry = Object.values((status.body ?? {}) as Record<string, { id: number; block: { number: number } }>)
          .find((c) => c.id === env.CHAIN_ID);
        if (!entry) throw new Error(`indexer reports no progress for chain ${env.CHAIN_ID}`);
        return {
          backfilled: ready.status === 200,
          indexedBlock: entry.block.number,
          headBlock: Number(head),
          lagBlocks: Math.max(0, Number(head) - entry.block.number),
        };
      }),
    ]);

    const indexerOk = indexer.ok && indexer.value.backfilled && indexer.value.lagBlocks <= env.READY_MAX_LAG_BLOCKS;
    const body = {
      ready: database.ok && indexerOk,
      checks: {
        database: { ok: database.ok, ms: database.ms, ...(database.ok ? {} : { error: database.error }) },
        indexer: indexer.ok
          ? {
              ok: indexerOk, ms: indexer.ms, ...indexer.value,
              ...(indexerOk ? {} : { error: indexer.value.backfilled ? `lagging ${indexer.value.lagBlocks} blocks` : 'historical sync not finished' }),
            }
          : { ok: false, ms: indexer.ms, error: indexer.error },
      },
    };
    return reply.code(body.ready ? 200 : 503).send(body);
  });

  // Everything the frontend needs to talk to the chain. Values come from the vault itself.
  app.get('/config/public', {
    schema: {
      tags: ['system'],
      response: {
        200: z.object({
          chainId: z.number(),
          siweDomain: z.string(),
          csrfHeader: z.string(),
          contracts: z.object({ vault: z.string(), usdc: z.string(), verdictExecutor: z.string(), appealCourt: z.string() }),
          usdcDecimals: z.number(),
          feeBps: z.number(),
          paused: z.boolean().describe('New agreements and deliveries are stopped; disputes, rulings and payouts continue'),
          caps: z.object({
            offerMax: z.string(),          // largest single agreement the API accepts
            maxEscrow: z.string(),         // vault per-agreement cap
            maxTotal: z.string(),          // vault total cap
            totalEscrowed: z.string(),
            remainingCapacity: z.string(), // maxTotal - totalEscrowed
          }),
          windows: z.object({ reviewSeconds: z.number(), appealSeconds: z.number(), deadlineGraceSeconds: z.number() }),
          evidence: z.object({ maxFileBytes: z.number(), maxPartyBytes: z.number(), mimeTypes: z.array(z.string()) }),
        }),
      },
    },
  }, async (_req, reply) => {
    const v = await getVaultParams();
    const remaining = v.maxTotal > v.totalEscrowed ? v.maxTotal - v.totalEscrowed : 0n;
    reply.header('cache-control', 'public, max-age=60');
    return {
      chainId: env.CHAIN_ID,
      siweDomain: env.SIWE_DOMAIN,
      csrfHeader: CSRF_HEADER,
      contracts: { vault: v.vault, usdc: v.usdc, verdictExecutor: v.verdictExecutor, appealCourt: v.appealCourt },
      usdcDecimals: 6,
      feeBps: v.feeBps,
      paused: v.paused,
      caps: {
        offerMax: (await offerCap()).toString(),
        maxEscrow: v.maxEscrow.toString(),
        maxTotal: v.maxTotal.toString(),
        totalEscrowed: v.totalEscrowed.toString(),
        remainingCapacity: remaining.toString(),
      },
      windows: { reviewSeconds: v.reviewWindowSeconds, appealSeconds: v.appealWindowSeconds, deadlineGraceSeconds: v.deadlineGraceSeconds },
      evidence: { maxFileBytes: env.EVIDENCE_MAX_FILE_BYTES, maxPartyBytes: env.EVIDENCE_MAX_PARTY_BYTES, mimeTypes: [...EVIDENCE_MIME] },
    };
  });
};
