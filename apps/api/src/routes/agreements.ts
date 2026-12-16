import { and, asc, desc, eq, inArray, lt, or } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  AGREEMENT_STATES, chainAgreement, chainAgreementEvent, chainEvidenceCommit, chainRuling, evidence, opinions, terms,
} from '@repo/db';
import { ErrorCode, HttpError } from '@repo/shared';
import { assertParty, canSeeEvidence, everDisputed, loadAgreement, type Agreement, type Role } from '../lib/agreements.js';
import { db } from '../lib/context.js';
import { UIntString } from '../lib/schemas.js';
import { requireSession } from '../lib/session.js';

const State = z.enum(AGREEMENT_STATES);

const AgreementSummary = z.object({
  id: z.string(),
  role: z.enum(['client', 'provider']),
  client: z.string(),
  provider: z.string(),
  amount: z.string(),
  deadline: z.number(),
  termsHash: z.string(),
  title: z.string().nullable(),          // from the terms; null if we do not hold them
  state: State,
  stateAt: z.number(),
  clientPct: z.number().nullable(),
  settleReason: z.string().nullable(),
  toClient: z.string().nullable(),
  toProvider: z.string().nullable(),
  createdTx: z.string(),
});

type TermsDoc = Record<string, unknown>;
const titleOf = (t: TermsDoc | null | undefined) => (typeof t?.title === 'string' ? t.title : null);

function summary(a: Agreement, role: Role, title: string | null) {
  return {
    id: a.id.toString(),
    role,
    client: a.client,
    provider: a.provider,
    amount: a.amount.toString(),
    deadline: a.deadline,
    termsHash: a.termsHash,
    title,
    state: a.state,
    stateAt: a.stateAt,
    clientPct: a.clientPct,
    settleReason: a.settleReason,
    toClient: a.toClient?.toString() ?? null,
    toProvider: a.toProvider?.toString() ?? null,
    createdTx: a.createdTx,
  };
}

// Cursor = the last id of the previous page, base64url so clients treat it as opaque.
const encodeCursor = (id: bigint) => Buffer.from(id.toString()).toString('base64url');
function decodeCursor(c: string): bigint {
  const s = Buffer.from(c, 'base64url').toString();
  if (!/^\d+$/.test(s)) throw new HttpError(400, ErrorCode.bad_request, 'Bad cursor');
  return BigInt(s);
}

export const agreementRoutes: FastifyPluginAsyncZod = async (app) => {
  // ---------------------------------------------------------------- list mine
  app.get('/agreements', {
    preHandler: requireSession,
    schema: {
      querystring: z.object({
        role: z.enum(['client', 'provider', 'any']).default('any'),
        state: z.string().optional()                       // comma list: ?state=Funded,Delivered
          .transform((s) => (s ? s.split(',') : undefined))
          .pipe(z.array(State).optional()),
        cursor: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
      }),
      response: { 200: z.object({ items: z.array(AgreementSummary), nextCursor: z.string().nullable() }) },
    },
  }, async (req) => {
    const me = req.session!.address;
    const { role, state, cursor, limit } = req.query;

    const mine = role === 'client' ? eq(chainAgreement.client, me)
      : role === 'provider' ? eq(chainAgreement.provider, me)
      : or(eq(chainAgreement.client, me), eq(chainAgreement.provider, me));

    // Newest first. Keyset pagination: "id < last id seen", never OFFSET,
    // so new agreements arriving between pages do not shift or duplicate rows.
    const rows = await db.select().from(chainAgreement)
      .where(and(
        mine,
        state ? inArray(chainAgreement.state, state) : undefined,
        cursor ? lt(chainAgreement.id, decodeCursor(cursor)) : undefined,
      ))
      .orderBy(desc(chainAgreement.id))
      .limit(limit + 1);                                    // one extra row tells us if there is a next page

    const page = rows.slice(0, limit);
    const docs = page.length === 0 ? [] : await db.select({ hash: terms.hash, canonical: terms.canonical }).from(terms)
      .where(inArray(terms.hash, [...new Set(page.map((a) => a.termsHash))]));
    const titles = new Map(docs.map((t) => [t.hash, titleOf(JSON.parse(t.canonical) as TermsDoc)]));
    return {
      items: page.map((a) => summary(a, a.client === me ? 'client' : 'provider', titles.get(a.termsHash) ?? null)),
      nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]!.id) : null,
    };
  });

  // ---------------------------------------------------------------- detail
  app.get('/agreements/:id', {
    preHandler: requireSession,
    schema: {
      params: z.object({ id: UIntString }),
      response: {
        200: AgreementSummary.extend({
          terms: z.record(z.string(), z.unknown()).nullable(),
          rulings: z.array(z.object({
            round: z.number(), clientPct: z.number(), reasoningHash: z.string(), at: z.number(), tx: z.string(),
            hasOpinion: z.boolean(),      // GET /agreements/:id/opinion/:round will return it
          })),
          evidence: z.array(z.object({
            id: z.string(),
            filename: z.string(),
            submittedBy: z.string(),
            mine: z.boolean(),
            kind: z.string(),
            mime: z.string(),
            size: z.number(),
            sha256: z.string(),
            status: z.string(),
            committedTx: z.string().nullable(),
            stale: z.boolean(),           // uploaded > 24h ago and never committed on chain: judges ignore it
            createdAt: z.string(),
          })),
          timeline: z.array(z.object({
            kind: z.string(), actor: z.string().nullable(), data: z.unknown(), at: z.number(), tx: z.string(),
          })),
        }),
      },
    },
  }, async (req) => {
    const agreement = await loadAgreement(BigInt(req.params.id));
    const role = assertParty(req.session!, agreement);
    const me = req.session!.address;

    const [termsRow, rulings, timeline, files, commits] = await Promise.all([
      db.select({ canonical: terms.canonical }).from(terms).where(eq(terms.hash, agreement.termsHash)).limit(1),
      db.select().from(chainRuling).where(eq(chainRuling.agreementId, agreement.id)).orderBy(asc(chainRuling.round)),
      db.select().from(chainAgreementEvent).where(eq(chainAgreementEvent.agreementId, agreement.id))
        .orderBy(asc(chainAgreementEvent.blockNumber), asc(chainAgreementEvent.logIndex)),
      db.select().from(evidence)
        .where(and(eq(evidence.agreementId, agreement.id), inArray(evidence.status, ['uploaded', 'committed'])))
        .orderBy(asc(evidence.createdAt)),
      db.select().from(chainEvidenceCommit).where(eq(chainEvidenceCommit.agreementId, agreement.id)),
    ]);

    const stored = rulings.length === 0 ? [] : await db.select({ h: opinions.reasoningHash }).from(opinions)
      .where(inArray(opinions.reasoningHash, rulings.map((r) => r.reasoningHash.toLowerCase())));
    const haveOpinion = new Set(stored.map((o) => o.h));
    const disputed = await everDisputed(agreement);
    const visible = files.filter((f) => canSeeEvidence({ address: me, role }, agreement, f.submittedBy, disputed));
    const staleBefore = Date.now() - 24 * 60 * 60 * 1000;

    // A file is evidence only once its hash is on chain from the same party.
    const onChain = new Map(commits.map((c) => [`${c.party}:${c.hash}`, c.tx]));

    const doc = termsRow[0] ? (JSON.parse(termsRow[0].canonical) as TermsDoc) : null;

    return {
      ...summary(agreement, role, titleOf(doc)),
      terms: doc,
      rulings: rulings.map((r) => ({
        round: r.round, clientPct: r.clientPct, reasoningHash: r.reasoningHash, at: r.at, tx: r.tx,
        hasOpinion: haveOpinion.has(r.reasoningHash.toLowerCase()),
      })),
      evidence: visible.map((f) => {
        const tx = onChain.get(`${f.submittedBy}:${f.sha256}`) ?? f.committedTx ?? null;
        return {
          id: f.id,
          filename: f.filename,
          submittedBy: f.submittedBy,
          mine: f.submittedBy === me,
          kind: f.kind,
          mime: f.mime,
          size: f.size,
          sha256: f.sha256!,
          status: tx ? 'committed' : f.status,
          committedTx: tx,
          stale: !tx && !!f.uploadedAt && f.uploadedAt.getTime() < staleBefore,
          createdAt: f.createdAt.toISOString(),
        };
      }),
      timeline: timeline.map((e) => ({ kind: e.kind, actor: e.actor, data: e.data, at: e.at, tx: e.tx })),
    };
  });
};
