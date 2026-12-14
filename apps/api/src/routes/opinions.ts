import { and, eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { chainRuling, opinions } from '@repo/db';
import { ErrorCode, HttpError, Opinion, hashCanonical } from '@repo/shared';
import { assertParty, loadAgreement } from '../lib/agreements.js';
import { db } from '../lib/context.js';
import { UIntString } from '../lib/schemas.js';
import { requireSession } from '../lib/session.js';

export const opinionRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get('/agreements/:id/opinion/:round', {
    preHandler: requireSession,
    schema: {
      tags: ['agreements'],
      description: 'The written reasoning for a ruling. Served only after the ruling is on chain, and only if '
        + 'keccak256(canonical opinion) equals the reasoningHash the chain recorded.',
      params: z.object({ id: UIntString, round: z.coerce.number().int().min(1).max(2) }),
      response: {
        200: z.object({
          agreementId: z.string(),
          round: z.number(),
          clientPct: z.number(),
          reasoningHash: z.string(),
          rulingTx: z.string(),
          ruledAt: z.number(),
          verified: z.literal(true),
          opinion: Opinion,
        }),
      },
    },
  }, async (req) => {
    const agreement = await loadAgreement(BigInt(req.params.id));
    assertParty(req.session!, agreement);
    const round = req.params.round;

    // 1. What the chain says. This, not our database, decides which opinion is the real one.
    const [ruling] = await db.select().from(chainRuling)
      .where(and(eq(chainRuling.agreementId, agreement.id), eq(chainRuling.round, round))).limit(1);
    if (!ruling) throw new HttpError(404, ErrorCode.opinion_not_found, `No ruling recorded for round ${round} yet`);

    // 2. The text whose hash the chain recorded.
    const reasoningHash = ruling.reasoningHash.toLowerCase();
    const [row] = await db.select().from(opinions).where(eq(opinions.reasoningHash, reasoningHash)).limit(1);
    const unavailable = (why: string) => {
      req.log.error({ agreementId: agreement.id.toString(), round, reasoningHash, why }, 'opinion integrity failure');
      return new HttpError(503, ErrorCode.opinion_unavailable, 'The written opinion for this ruling is not available');
    };
    if (!row) throw unavailable('no stored opinion with the on-chain hash');

    // 3. Re-verify everything before serving: never show reasoning that does not match the ruling.
    if (hashCanonical(row.canonical) !== reasoningHash) throw unavailable('stored text does not hash to reasoningHash');
    const parsed = Opinion.safeParse(JSON.parse(row.canonical));
    if (!parsed.success) throw unavailable('stored text is not a valid opinion');
    const doc = parsed.data;
    if (doc.agreementId !== agreement.id.toString() || doc.round !== round) throw unavailable('opinion is for another ruling');
    if (doc.clientPct !== ruling.clientPct) throw unavailable(`opinion says ${doc.clientPct}%, chain says ${ruling.clientPct}%`);

    return {
      agreementId: agreement.id.toString(),
      round,
      clientPct: ruling.clientPct,
      reasoningHash,
      rulingTx: ruling.tx,
      ruledAt: ruling.at,
      verified: true as const,
      opinion: doc,
    };
  });
};
