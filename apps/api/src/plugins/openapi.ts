// OpenAPI document generated from the same Zod schemas that validate requests,
// so the docs (and the Phase 4 generated client) cannot drift from the code.
//   GET /openapi.json   always
//   GET /docs           interactive UI, not in production
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { FastifyInstance, RouteOptions } from 'fastify';
import { jsonSchemaTransform, jsonSchemaTransformObject } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '@repo/config';
import { ErrorCode } from '@repo/shared';
import { CSRF_HEADER, SESSION_COOKIE, requireSession } from '../lib/session.js';

const ApiErrorSchema = z.object({
  error: z.enum(Object.values(ErrorCode) as [string, ...string[]]),
  message: z.string(),
  details: z.unknown().optional(),
});

const TAGS: [RegExp, string][] = [
  [/^\/auth\b|^\/me\b/, 'auth'],
  [/^\/terms\b|^\/offers\b/, 'offers'],
  [/^\/agreements\/[^/]+\/evidence\b/, 'evidence'],
  [/^\/agreements\b/, 'agreements'],
];

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

export async function registerOpenApi(app: FastifyInstance) {
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Tribunal API',
        version: '0.2.0',
        description: [
          'Escrow with AI arbitration. Users send their own money transactions from their wallet;',
          'this API stores offers and evidence and answers reads from the indexed chain state.',
          '',
          `Auth: Sign-In With Ethereum (POST /auth/nonce, POST /auth/verify) sets the \`${SESSION_COOKIE}\` cookie.`,
          `Every state-changing request also needs the \`${CSRF_HEADER}\` header (value from /auth/verify or GET /me).`,
          'Errors are always `{ error, message, details? }`. Amounts and ids are decimal strings.',
        ].join('\n'),
      },
      components: {
        securitySchemes: {
          session: { type: 'apiKey', in: 'cookie', name: SESSION_COOKIE },
          csrf: { type: 'apiKey', in: 'header', name: CSRF_HEADER },
        },
      },
      tags: [
        { name: 'auth' }, { name: 'offers' }, { name: 'agreements' }, { name: 'evidence' }, { name: 'system' },
      ],
    },
    transform: jsonSchemaTransform,
    transformObject: (doc) => {
      const out = jsonSchemaTransformObject(doc) as any;
      // The upload route streams raw bytes, which has no Zod body schema: describe it here.
      const put = out.paths?.['/agreements/{id}/evidence/{eid}/content']?.put;
      if (put) {
        put.requestBody = {
          required: true,
          description: 'The file bytes, exactly `size` bytes as declared when the slot was requested.',
          content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
        };
      }
      const dl = out.paths?.['/agreements/{id}/evidence/{eid}']?.get;
      if (dl) {
        dl.responses = {
          ...dl.responses,
          200: {
            description: 'Decrypted file as an attachment. `x-evidence-sha256` carries the on-chain hash.',
            content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
          },
        };
      }
      return out;
    },
  });

  // Every route: a tag, the shared error shape, and its auth requirement. Runs before routes register.
  app.addHook('onRoute', (route: RouteOptions) => {
    if (route.url.startsWith('/docs') || route.url === '/openapi.json') return;
    const schema = (route.schema ??= {}) as Record<string, any>;
    schema.tags ??= [TAGS.find(([re]) => re.test(route.url))?.[1] ?? 'system'];
    schema.response = { ...(schema.response ?? {}), '4XX': ApiErrorSchema, '5XX': ApiErrorSchema };

    const pre = [route.preHandler].flat();
    if (pre.includes(requireSession as any)) {
      const methods = [route.method].flat();
      schema.security = methods.every((m) => SAFE.has(m)) ? [{ session: [] }] : [{ session: [], csrf: [] }];
    }
  });

  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());
  if (env.NODE_ENV !== 'production') {
    await app.register(swaggerUi, { routePrefix: '/docs' });
  }
}
