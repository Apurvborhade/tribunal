// Where a dispute stands, for the two parties (and the frontend's progress view).
//
// Deliberately coarse: a stage, the clocks that matter to the parties, and what the chain recorded.
// No model internals (panel runs, attempts, spreads, errors, which model) and no split before the
// ruling is on chain: a party must never learn the outcome before it is final on chain.
import { and, asc, eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { cases, chainRuling, markPartyReady, type Case } from '@repo/db';
import { ErrorCode, HttpError } from '@repo/shared';
import { assertParty, loadAgreement } from '../lib/agreements.js';
import { db } from '../lib/context.js';
import { UIntString } from '../lib/schemas.js';
import { requireSession } from '../lib/session.js';
import { getVaultParams } from '../lib/vault.js';

/** Typical time from the evidence cutoff to a ruling on chain (panel, signing, relaying). An estimate. */
const RULING_ESTIMATE_MS = 60 * 60 * 1000;

export const CASE_STAGES = ['collecting_evidence', 'deliberating', 'submitting_ruling', 'ruled', 'under_review', 'closed'] as const;
type Stage = (typeof CASE_STAGES)[number];

/** Internal status -> what a party is told. */
function stageOf(c: Case): Stage {
  switch (c.status) {
    case 'waiting_evidence': return 'collecting_evidence';
    case 'ready': case 'judging': return 'deliberating';
    case 'opinion_stored': case 'verdict_queued': return 'submitting_ruling';
    case 'ruled': return 'ruled';
    case 'failed': return 'under_review';        // an operator has to look; the chain's own deadline still holds
    case 'obsolete': return 'closed';            // the chain settled without this ruling (e.g. timeout split)
  }
}

const Round = z.object({
  round: z.number(),
  stage: z.enum(CASE_STAGES),
  openedAt: z.string(),
  evidenceDeadline: z.string().describe('Evidence (round 1) or appeal statements (round 2) close at this time'),
  ready: z.object({ client: z.boolean(), provider: z.boolean() }),
  expectedRulingBy: z.string().nullable().describe('Estimate; null once ruled or closed, or while under review'),
  rulingDeadline: z.string().describe('Contract deadline: after this anyone may settle without a ruling'),
  ifNoRuling: z.enum(['split_50_50', 'round_1_split_stands']),
  ruling: z.object({ clientPct: z.number(), tx: z.string(), at: z.string(), opinion: z.string() }).nullable(),
});

export const caseRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get('/agreements/:id/case', {
    preHandler: requireSession,
    schema: {
      tags: ['agreements'],
      description: 'Progress of the dispute and any appeal: stage, deadlines, and the ruling once it is on chain.',
      params: z.object({ id: UIntString }),
      response: {
        200: z.object({
          agreementId: z.string(),
          state: z.string(),
          appealWindowClosesAt: z.string().nullable().describe('Set while a round-1 ruling can be appealed'),
          rounds: z.array(Round),
        }),
      },
    },
  }, async (req) => {
    const agreement = await loadAgreement(BigInt(req.params.id));
    assertParty(req.session!, agreement);
    const rows = await db.select().from(cases).where(eq(cases.agreementId, agreement.id)).orderBy(asc(cases.round));
    if (!rows.length) throw new HttpError(404, ErrorCode.case_not_found, 'No dispute has been opened on this agreement');
    const rulings = await db.select().from(chainRuling).where(eq(chainRuling.agreementId, agreement.id));
    const v = await getVaultParams();
    const iso = (ms: number) => new Date(ms).toISOString();

    return {
      agreementId: agreement.id.toString(),
      state: agreement.state,
      appealWindowClosesAt: agreement.state === 'Ruled' ? iso((agreement.stateAt + v.appealWindowSeconds) * 1000) : null,
      rounds: rows.map((c) => {
        const stage = stageOf(c);
        const r = rulings.find((x) => x.round === c.round);
        const open = stage === 'collecting_evidence' || stage === 'deliberating' || stage === 'submitting_ruling';
        return {
          round: c.round,
          stage,
          openedAt: c.openedAt.toISOString(),
          evidenceDeadline: c.evidenceDeadline.toISOString(),
          ready: { client: !!c.clientReadyAt, provider: !!c.providerReadyAt },
          expectedRulingBy: open ? iso(Math.max(c.evidenceDeadline.getTime(), c.updatedAt.getTime()) + RULING_ESTIMATE_MS) : null,
          rulingDeadline: iso(c.openedAt.getTime() + v.verdictTimeoutSeconds * 1000),
          ifNoRuling: c.round === 1 ? 'split_50_50' as const : 'round_1_split_stands' as const,
          ruling: r ? { clientPct: r.clientPct, tx: r.tx, at: iso(r.at * 1000), opinion: `/agreements/${agreement.id}/opinion/${c.round}` } : null,
        };
      }),
    };
  });

  app.post('/agreements/:id/case/ready', {
    preHandler: requireSession,
    schema: {
      tags: ['agreements'],
      description: 'Say you have nothing more to add for the current round (evidence, or your appeal statement). '
        + 'When both parties have said so, the window closes at once instead of at its deadline. Cannot be undone.',
      params: z.object({ id: UIntString }),
      response: { 200: z.object({ round: z.number(), ready: z.object({ client: z.boolean(), provider: z.boolean() }), evidenceDeadline: z.string() }) },
    },
  }, async (req) => {
    const agreement = await loadAgreement(BigInt(req.params.id));
    const role = assertParty(req.session!, agreement);
    const [c] = await db.select().from(cases).where(and(eq(cases.agreementId, agreement.id), eq(cases.status, 'waiting_evidence'))).limit(1);
    const row = c ? await markPartyReady(db, agreement.id, c.round, role) : null;
    if (!row) throw new HttpError(409, ErrorCode.evidence_window_not_open, 'There is no open evidence window on this agreement');
    req.log.info({ agreementId: agreement.id.toString(), round: row.round, role }, 'party ready');
    return { round: row.round, ready: { client: !!row.clientReadyAt, provider: !!row.providerReadyAt }, evidenceDeadline: row.evidenceDeadline.toISOString() };
  });
};
