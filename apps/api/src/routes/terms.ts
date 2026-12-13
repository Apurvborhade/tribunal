import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '@repo/config';
import { terms } from '@repo/db';
import { CanonicalJsonError, ErrorCode, HttpError, termsHash } from '@repo/shared';
import { db } from '../lib/context.js';
import { requireSession } from '../lib/session.js';

// Minimum shape every terms document must have. Extra fields are kept and hashed too.
// The AI judges read these, so prefer clear prose in `description` and `acceptanceCriteria`.
const Terms = z.looseObject({
  title: z.string().min(1).max(200),
  description: z.string().min(1),
  deliverables: z.array(z.string().min(1)).optional(),
  acceptanceCriteria: z.string().optional(),
});

export const termsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post('/terms', {
    preHandler: requireSession,
    schema: {
      body: z.object({ terms: Terms }),
      response: { 200: z.object({ termsHash: z.string(), canonical: z.string(), created: z.boolean() }) },
    },
  }, async (req) => {
    let result: ReturnType<typeof termsHash>;
    try {
      result = termsHash(req.body.terms);
    } catch (e) {
      if (e instanceof CanonicalJsonError) throw new HttpError(422, ErrorCode.invalid_terms, e.message);
      throw e;
    }
    const bytes = Buffer.byteLength(result.canonical, 'utf8');
    if (bytes > env.TERMS_MAX_BYTES) {
      throw new HttpError(413, ErrorCode.terms_too_large, `Terms are ${bytes} bytes; max is ${env.TERMS_MAX_BYTES}`);
    }

    // Content-addressed: uploading identical terms twice is harmless and returns the same hash.
    const inserted = await db.insert(terms)
      .values({ hash: result.hash, canonical: result.canonical, createdBy: req.session!.address })
      .onConflictDoNothing()
      .returning({ hash: terms.hash });

    return { termsHash: result.hash, canonical: result.canonical, created: inserted.length > 0 };
  });
};
