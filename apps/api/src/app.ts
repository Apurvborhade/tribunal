import { randomUUID } from 'node:crypto';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { env } from '@repo/config';
import { registerErrorHandling } from './plugins/errors.js';
import { registerOpenApi } from './plugins/openapi.js';
import { systemRoutes } from './routes/system.js';
import { agreementRoutes } from './routes/agreements.js';
import { appealRoutes } from './routes/appeal.js';
import { caseRoutes } from './routes/case.js';
import { authRoutes } from './routes/auth.js';
import { evidenceRoutes } from './routes/evidence.js';
import { meRoutes } from './routes/me.js';
import { offerRoutes } from './routes/offers.js';
import { opinionRoutes } from './routes/opinions.js';
import { termsRoutes } from './routes/terms.js';
import { CSRF_HEADER } from './lib/session.js';

export async function buildApp() {
  const app = Fastify({
    logger: { level: env.LOG_LEVEL },
    // Every request gets an id: reuse a sane incoming one, else make one. Logged automatically.
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      return typeof incoming === 'string' && /^[\w-]{8,64}$/.test(incoming) ? incoming : randomUUID();
    },
    trustProxy: env.NODE_ENV === 'production',
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('onSend', async (req, reply) => { reply.header('x-request-id', req.id); });

  await app.register(cookie);
  await app.register(cors, {
    origin: env.WEB_ORIGIN,                 // only our frontend may call with cookies
    credentials: true,
    allowedHeaders: ['content-type', CSRF_HEADER, 'x-request-id'],
    methods: ['GET', 'HEAD', 'POST', 'PUT'],
    exposedHeaders: ['x-request-id', 'x-evidence-sha256', 'content-disposition'],
  });

  registerErrorHandling(app);
  await registerOpenApi(app);          // before routes: it hooks onRoute

  await app.register(systemRoutes);
  await app.register(authRoutes);
  await app.register(meRoutes);
  await app.register(termsRoutes);
  await app.register(offerRoutes);
  await app.register(agreementRoutes);
  await app.register(evidenceRoutes);
  await app.register(opinionRoutes);
  await app.register(appealRoutes);
  await app.register(caseRoutes);

  return app;
}
