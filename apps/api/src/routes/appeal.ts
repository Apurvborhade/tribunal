// Appeal statements: the appellant's written argument and the other party's reply.
//
// An appeal is decided on the round-1 record plus these two statements: files committed after the
// round-1 cutoff are not used. Each party may write one, and replace it, until the round-2 evidence
// deadline (AppealFiled + the evidence window). Like evidence, a statement counts only once its author
// anchors it: vault.commitEvidence(id, sha256) while the agreement is Appealed, before that deadline.
// Editing the text changes the hash, so an edit needs a new commit. The judges read only anchored text.
import { createHash } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '@repo/config';
import { appealStatements, cases, chainAgreementEvent, chainEvidenceCommit } from '@repo/db';
import { ErrorCode, HttpError } from '@repo/shared';
import { assertParty, loadAgreement, type Agreement } from '../lib/agreements.js';
import { db } from '../lib/context.js';
import { UIntString } from '../lib/schemas.js';
import { requireSession } from '../lib/session.js';

export const APPEAL_STATEMENT_MAX_CHARS = 10_000;

const Statement = z.object({
  party: z.string(),
  role: z.enum(['appellant', 'respondent']),
  text: z.string(),
  sha256: z.string(),
  updatedAt: z.string(),
  // anchored = the author committed this exact text's hash on chain before the statements closed
  anchored: z.boolean(),
  committedTx: z.string().nullable(),
});

const CommitTx = z.object({
  chainId: z.number(),
  contract: z.string(),
  function: z.literal('commitEvidence(uint256,bytes32)'),
  args: z.tuple([z.string(), z.string()]),
});

/** The on-chain commit anchoring `sha256` for `party`, if one landed by `closeAt`. */
async function anchorOf(agreementId: bigint, party: string, sha256: string, closeAt: Date) {
  const rows = await db.select({ party: chainEvidenceCommit.party, hash: chainEvidenceCommit.hash, at: chainEvidenceCommit.at, tx: chainEvidenceCommit.tx })
    .from(chainEvidenceCommit).where(eq(chainEvidenceCommit.agreementId, agreementId));
  return rows.find((r) => r.party.toLowerCase() === party && r.hash.toLowerCase() === sha256.toLowerCase()
    && r.at <= Math.floor(closeAt.getTime() / 1000)) ?? null;
}

async function appealOf(agreement: Agreement) {
  const [ev] = await db.select({ actor: chainAgreementEvent.actor, data: chainAgreementEvent.data }).from(chainAgreementEvent)
    .where(and(eq(chainAgreementEvent.agreementId, agreement.id), eq(chainAgreementEvent.kind, 'Appealed')))
    .orderBy(asc(chainAgreementEvent.blockNumber)).limit(1);
  const [c] = await db.select().from(cases).where(and(eq(cases.agreementId, agreement.id), eq(cases.round, 2))).limit(1);
  if (!ev?.actor || !c) return null;    // not appealed, or the indexer / feed has not caught up yet
  return { appellant: ev.actor.toLowerCase(), bond: String((ev.data as { bond?: string } | null)?.bond ?? '0'), case: c };
}

export const appealRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get('/agreements/:id/appeal', {
    preHandler: requireSession,
    schema: {
      tags: ['agreements'],
      description: 'The appeal of a round-1 ruling: who appealed, the bond, both written statements, and until when they can be changed.',
      params: z.object({ id: UIntString }),
      response: {
        200: z.object({
          appellant: z.string(),
          bond: z.string(),
          statementsCloseAt: z.string(),
          open: z.boolean(),
          statements: z.array(Statement),
        }),
      },
    },
  }, async (req) => {
    const agreement = await loadAgreement(BigInt(req.params.id));
    assertParty(req.session!, agreement);
    const a = await appealOf(agreement);
    if (!a) throw new HttpError(404, ErrorCode.appeal_not_open, 'This agreement has not been appealed');
    const rows = await db.select().from(appealStatements)
      .where(and(eq(appealStatements.agreementId, agreement.id), eq(appealStatements.round, 2)));
    return {
      appellant: a.appellant,
      bond: a.bond,
      statementsCloseAt: a.case.evidenceDeadline.toISOString(),
      open: a.case.status === 'waiting_evidence' && Date.now() < a.case.evidenceDeadline.getTime(),
      statements: await Promise.all(rows.map(async (r) => {
        const anchor = await anchorOf(agreement.id, r.party, r.sha256, a.case.evidenceDeadline);
        return {
          party: r.party, role: r.party === a.appellant ? 'appellant' as const : 'respondent' as const,
          text: r.text, sha256: r.sha256, updatedAt: r.updatedAt.toISOString(),
          anchored: anchor !== null, committedTx: anchor?.tx ?? null,
        };
      })),
    };
  });

  app.put('/agreements/:id/appeal/statement', {
    preHandler: requireSession,
    schema: {
      tags: ['agreements'],
      description: 'Write or replace your statement for the appeal: the argument if you appealed, your reply if not. '
        + `Plain text, at most ${APPEAL_STATEMENT_MAX_CHARS} characters, until the statements close. `
        + 'Then send `commit` from your wallet: the judges only read a statement whose hash you committed on chain in time.',
      params: z.object({ id: UIntString }),
      body: z.object({ text: z.string().trim().min(1).max(APPEAL_STATEMENT_MAX_CHARS) }),
      response: { 200: Statement.extend({ commit: CommitTx }) },
    },
  }, async (req) => {
    const agreement = await loadAgreement(BigInt(req.params.id));
    assertParty(req.session!, agreement);
    const me = req.session!.address;
    const a = await appealOf(agreement);
    if (!a || agreement.state !== 'Appealed') throw new HttpError(409, ErrorCode.appeal_not_open, 'There is no open appeal on this agreement');
    if (a.case.status !== 'waiting_evidence' || Date.now() >= a.case.evidenceDeadline.getTime()) {
      throw new HttpError(409, ErrorCode.appeal_not_open, `Appeal statements closed at ${a.case.evidenceDeadline.toISOString()}`);
    }

    const text = req.body.text;
    const sha256 = '0x' + createHash('sha256').update(text, 'utf8').digest('hex');
    const now = new Date();
    const [row] = await db.insert(appealStatements).values({ agreementId: agreement.id, round: 2, party: me, text, sha256, updatedAt: now })
      .onConflictDoUpdate({ target: [appealStatements.agreementId, appealStatements.round, appealStatements.party], set: { text, sha256, updatedAt: now } })
      .returning();
    req.log.info({ agreementId: agreement.id.toString(), party: me, sha256, chars: text.length }, 'appeal statement saved');
    // Saving the same text again keeps an earlier anchor (same hash); new text needs a new commit.
    const anchor = await anchorOf(agreement.id, me, row!.sha256, a.case.evidenceDeadline);
    return {
      party: me, role: me === a.appellant ? 'appellant' as const : 'respondent' as const,
      text: row!.text, sha256: row!.sha256, updatedAt: row!.updatedAt.toISOString(),
      anchored: anchor !== null, committedTx: anchor?.tx ?? null,
      commit: {
        chainId: env.CHAIN_ID, contract: env.ESCROW_VAULT_ADDRESS.toLowerCase(),
        function: 'commitEvidence(uint256,bytes32)' as const, args: [agreement.id.toString(), row!.sha256] as [string, string],
      },
    };
  });
};
