import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireSession } from '../lib/session.js';

export const meRoutes: FastifyPluginAsyncZod = async (app) => {
  // Also how the frontend gets the CSRF token back after a page reload:
  // CORS stops other origins from reading this response.
  app.get('/me', {
    preHandler: requireSession,
    schema: {
      response: {
        200: z.object({ address: z.string(), chainId: z.number(), csrfToken: z.string(), sessionExpiresAt: z.string() }),
      },
    },
  }, async (req) => {
    const s = req.session!;
    return { address: s.address, chainId: s.chainId, csrfToken: s.csrfToken, sessionExpiresAt: s.expiresAt.toISOString() };
  });
};
