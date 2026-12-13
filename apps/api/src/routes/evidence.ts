import { and, eq, inArray, lt, not, or, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Readable } from 'node:stream';
import { ulid } from 'ulid';
import { z } from 'zod';
import { env } from '@repo/config';
import { auditLog, evidence } from '@repo/db';
import { EVIDENCE_MIME, ErrorCode, HttpError } from '@repo/shared';
import {
  EVIDENCE_OPEN_STATES, assertParty, canSeeEvidence, everDisputed, loadAgreement,
} from '../lib/agreements.js';
import { db } from '../lib/context.js';
import { EvidenceRejected, readEvidence, sanitiseFilename, storeEvidence } from '../lib/evidence.js';
import { Bytes32, UIntString } from '../lib/schemas.js';
import { requireSession } from '../lib/session.js';

const UPLOAD_TTL_MS = 60 * 60 * 1000;   // a pending upload slot lives 1 hour

const Params = z.object({ id: UIntString, eid: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, 'not an evidence id') });

export const evidenceRoutes: FastifyPluginAsyncZod = async (app) => {
  // Raw file bytes arrive as application/octet-stream. Hand the stream to the route untouched
  // (scoped to this plugin, so JSON parsing elsewhere is unaffected).
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));

  const commitInstructions = (agreementId: string, sha256: string) => ({
    chainId: env.CHAIN_ID,
    contract: env.ESCROW_VAULT_ADDRESS.toLowerCase(),
    function: 'commitEvidence(uint256,bytes32)',
    args: [agreementId, sha256],
  });

  async function loadOwnRow(agreementId: bigint, eid: string, me: string) {
    const [row] = await db.select().from(evidence)
      .where(and(eq(evidence.id, eid), eq(evidence.agreementId, agreementId))).limit(1);
    if (!row || row.submittedBy !== me) throw new HttpError(404, ErrorCode.evidence_not_found, 'No such evidence');
    return row;
  }

  // ---------------------------------------------------------------- 1. ask for an upload slot
  app.post('/agreements/:id/evidence', {
    preHandler: requireSession,
    schema: {
      params: z.object({ id: UIntString }),
      body: z.object({
        kind: z.enum(['file', 'statement']),
        mime: z.enum(EVIDENCE_MIME),
        size: z.number().int().min(1).max(env.EVIDENCE_MAX_FILE_BYTES),
        filename: z.string().min(1).max(500),
      }),
      response: {
        201: z.object({
          id: z.string(),
          status: z.literal('pending'),
          upload: z.object({ method: z.literal('PUT'), url: z.string(), contentType: z.string(), expiresAt: z.string() }),
        }),
      },
    },
  }, async (req, reply) => {
    const agreement = await loadAgreement(BigInt(req.params.id));
    assertParty(req.session!, agreement);
    const me = req.session!.address;

    if (!EVIDENCE_OPEN_STATES.has(agreement.state)) {
      throw new HttpError(409, ErrorCode.evidence_window_closed,
        `Evidence can be added while the agreement is Delivered, Disputed or Appealed (it is ${agreement.state})`);
    }

    // Quota: everything this party has (or is about to have) on this agreement, except rejected
    // rows and upload slots that expired unused.
    const now = new Date();
    const [{ used }] = await db.select({ used: sql<string>`coalesce(sum(${evidence.size}), 0)` }).from(evidence)
      .where(and(
        eq(evidence.agreementId, agreement.id),
        eq(evidence.submittedBy, me),
        not(eq(evidence.status, 'rejected')),
        not(and(inArray(evidence.status, ['pending', 'uploading']), lt(evidence.uploadExpiresAt, now))!),
      )) as [{ used: string }];
    if (Number(used) + req.body.size > env.EVIDENCE_MAX_PARTY_BYTES) {
      throw new HttpError(413, ErrorCode.evidence_quota_exceeded,
        `You have ${used} bytes of evidence on this agreement; the limit is ${env.EVIDENCE_MAX_PARTY_BYTES}`);
    }

    const id = ulid();
    const expiresAt = new Date(now.getTime() + UPLOAD_TTL_MS);
    await db.insert(evidence).values({
      id,
      agreementId: agreement.id,
      submittedBy: me,
      kind: req.body.kind,
      filename: sanitiseFilename(req.body.filename),
      mime: req.body.mime,
      size: req.body.size,
      r2Key: `evidence/${agreement.id}/${id}`,
      uploadExpiresAt: expiresAt,
    });

    return reply.code(201).send({
      id,
      status: 'pending' as const,
      upload: {
        method: 'PUT' as const,
        url: `/agreements/${agreement.id}/evidence/${id}/content`,
        contentType: 'application/octet-stream',
        expiresAt: expiresAt.toISOString(),
      },
    });
  });

  // ---------------------------------------------------------------- 2. send the bytes
  app.put('/agreements/:id/evidence/:eid/content', {
    preHandler: requireSession,
    schema: {
      params: Params,
      response: {
        200: z.object({
          id: z.string(), status: z.literal('uploaded'), sha256: z.string(), size: z.number(),
          commit: z.object({ chainId: z.number(), contract: z.string(), function: z.string(), args: z.array(z.string()) }),
        }),
      },
    },
  }, async (req) => {
    if (req.headers['content-type'] !== 'application/octet-stream') {
      throw new HttpError(415, ErrorCode.bad_request, 'Send the file as application/octet-stream');
    }
    const agreement = await loadAgreement(BigInt(req.params.id));
    assertParty(req.session!, agreement);
    const me = req.session!.address;
    const row = await loadOwnRow(agreement.id, req.params.eid, me);

    // Claim the slot atomically so two parallel PUTs cannot both write.
    const now = new Date();
    const [claimed] = await db.update(evidence).set({ status: 'uploading' })
      .where(and(eq(evidence.id, row.id), eq(evidence.status, 'pending'), sql`${evidence.uploadExpiresAt} > ${now}`))
      .returning();
    if (!claimed) {
      if (row.status === 'pending') throw new HttpError(410, ErrorCode.upload_expired, 'Upload slot expired; request a new one');
      throw new HttpError(409, ErrorCode.evidence_not_pending, `Evidence is already ${row.status}`);
    }

    let stored;
    try {
      stored = await storeEvidence(claimed, req.body as Readable);
    } catch (e) {
      if (e instanceof EvidenceRejected) {
        await db.update(evidence).set({ status: 'rejected', rejectReason: e.message }).where(eq(evidence.id, row.id));
        throw new HttpError(422, ErrorCode.evidence_rejected, e.message);
      }
      // Aborted / storage error: give the slot back so the client can retry.
      await db.update(evidence).set({ status: 'pending' }).where(eq(evidence.id, row.id));
      throw e;
    }

    await db.transaction(async (tx) => {
      await tx.update(evidence).set({
        status: 'uploaded', sha256: stored.sha256, iv: stored.iv, tag: stored.tag,
        wrappedKey: stored.wrappedKey, uploadedAt: new Date(),
      }).where(eq(evidence.id, row.id));
      await tx.insert(auditLog).values({
        id: ulid(), actor: me, action: 'evidence.upload', agreementId: agreement.id, evidenceId: row.id,
        ip: req.ip, requestId: req.id, details: { sha256: stored.sha256, size: stored.size, mime: row.mime },
      });
    });

    return {
      id: row.id, status: 'uploaded' as const, sha256: stored.sha256, size: stored.size,
      commit: commitInstructions(agreement.id.toString(), stored.sha256),
    };
  });

  // ---------------------------------------------------------------- 3. confirm the hash
  // The client hashes the file locally too. If both agree, it is safe to put that hash on chain.
  app.post('/agreements/:id/evidence/:eid/complete', {
    preHandler: requireSession,
    schema: {
      params: Params,
      body: z.object({ sha256: Bytes32 }),
      response: {
        200: z.object({
          id: z.string(), status: z.string(), sha256: z.string(),
          commit: z.object({ chainId: z.number(), contract: z.string(), function: z.string(), args: z.array(z.string()) }),
        }),
      },
    },
  }, async (req) => {
    const agreement = await loadAgreement(BigInt(req.params.id));
    assertParty(req.session!, agreement);
    const row = await loadOwnRow(agreement.id, req.params.eid, req.session!.address);
    if (row.status !== 'uploaded' && row.status !== 'committed') {
      throw new HttpError(409, ErrorCode.evidence_not_pending, `Evidence is ${row.status}, not uploaded`);
    }
    if (row.sha256 !== req.body.sha256.toLowerCase()) {
      throw new HttpError(409, ErrorCode.hash_mismatch,
        'Your hash differs from what the server received. The upload was corrupted: upload it again.');
    }
    return { id: row.id, status: row.status, sha256: row.sha256, commit: commitInstructions(agreement.id.toString(), row.sha256) };
  });

  // ---------------------------------------------------------------- 4. download
  app.get('/agreements/:id/evidence/:eid', {
    preHandler: requireSession,
    schema: { params: Params },
  }, async (req, reply) => {
    const agreement = await loadAgreement(BigInt(req.params.id));
    const role = assertParty(req.session!, agreement);
    const me = req.session!.address;

    const [row] = await db.select().from(evidence)
      .where(and(
        eq(evidence.id, req.params.eid),
        eq(evidence.agreementId, agreement.id),
        or(eq(evidence.status, 'uploaded'), eq(evidence.status, 'committed')),
      )).limit(1);
    // Same 404 whether it does not exist or you may not see it yet: do not leak its existence.
    if (!row || !canSeeEvidence({ address: me, role }, agreement, row.submittedBy, await everDisputed(agreement))) {
      throw new HttpError(404, ErrorCode.evidence_not_found, 'No such evidence');
    }

    const plain = await readEvidence(row);
    await db.insert(auditLog).values({
      id: ulid(), actor: me, action: 'evidence.download', agreementId: agreement.id, evidenceId: row.id,
      ip: req.ip, requestId: req.id, details: { submittedBy: row.submittedBy },
    });

    return reply
      .header('content-type', row.mime)
      .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(row.filename)}`)
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, no-store')
      .header('x-evidence-sha256', row.sha256!)
      .send(plain);
  });
};
