import type { FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { ErrorCode, HttpError, type ApiError } from '@repo/shared';

/** Turns every thrown error into { error, message, details? }. */
export function registerErrorHandling(app: FastifyInstance) {
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) {
      const body: ApiError = { error: err.code, message: err.message, details: err.details };
      return reply.code(err.statusCode).send(body);
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      const body: ApiError = { error: ErrorCode.validation_failed, message: 'Request is invalid', details: err.validation };
      return reply.code(400).send(body);
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      const body: ApiError = { error: ErrorCode.bad_request, message: (err as Error).message };
      return reply.code(status).send(body);
    }
    req.log.error({ err }, 'unhandled error');
    const body: ApiError = { error: ErrorCode.internal, message: 'Internal error' };
    return reply.code(500).send(body);
  });

  app.setNotFoundHandler((_req, reply) => {
    const body: ApiError = { error: ErrorCode.not_found, message: 'Route not found' };
    return reply.code(404).send(body);
  });
}
