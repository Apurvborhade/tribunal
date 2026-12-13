import { and, eq, gt, isNull, lt } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { generateSiweNonce, parseSiweMessage } from 'viem/siwe';
import { z } from 'zod';
import { env } from '@repo/config';
import { authNonces, sessions } from '@repo/db';
import { ErrorCode, HttpError } from '@repo/shared';
import { db, publicClient } from '../lib/context.js';
import {
  SESSION_COOKIE, SESSION_TTL_MS, cookieOptions, hashToken, newToken, requireSession,
} from '../lib/session.js';

const NONCE_TTL_MS = 5 * 60 * 1000;
const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x address');
const Hex = z.string().regex(/^0x[0-9a-fA-F]*$/, 'must be 0x hex');

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  // ---------------------------------------------------------------- 1. nonce
  app.post('/auth/nonce', {
    schema: {
      body: z.object({ address: Address }),
      response: { 200: z.object({ nonce: z.string(), expiresAt: z.string() }) },
    },
  }, async (req) => {
    const nonce = generateSiweNonce();                          // 96 random alphanumeric chars
    const expiresAt = new Date(Date.now() + NONCE_TTL_MS);

    // Housekeeping: drop nonces that died over an hour ago.
    await db.delete(authNonces).where(lt(authNonces.expiresAt, new Date(Date.now() - 60 * 60 * 1000)));
    await db.insert(authNonces).values({ nonce, address: req.body.address.toLowerCase(), expiresAt });

    return { nonce, expiresAt: expiresAt.toISOString() };
  });

  // ---------------------------------------------------------------- 3+4. verify
  app.post('/auth/verify', {
    schema: {
      body: z.object({ message: z.string().min(1).max(4096), signature: Hex }),
      response: {
        200: z.object({ address: z.string(), chainId: z.number(), csrfToken: z.string(), expiresAt: z.string() }),
      },
    },
  }, async (req, reply) => {
    const { message, signature } = req.body;
    const fields = parseSiweMessage(message);

    if (!fields.address || !fields.domain || !fields.chainId || !fields.nonce || !fields.expirationTime) {
      throw new HttpError(400, ErrorCode.invalid_siwe_message,
        'Message must be EIP-4361 and include domain, address, chain id, nonce and expiration time');
    }
    // The domain stops a phishing site from reusing a signature it collected for itself.
    if (fields.domain !== env.SIWE_DOMAIN) {
      throw new HttpError(401, ErrorCode.siwe_domain_mismatch, `Domain must be ${env.SIWE_DOMAIN}`);
    }
    if (fields.chainId !== env.CHAIN_ID) {
      throw new HttpError(401, ErrorCode.siwe_chain_mismatch, `Chain id must be ${env.CHAIN_ID}`);
    }
    const now = new Date();
    if (fields.expirationTime <= now || (fields.notBefore && fields.notBefore > now)) {
      throw new HttpError(401, ErrorCode.siwe_expired, 'Message is expired or not yet valid');
    }

    const address = fields.address.toLowerCase() as `0x${string}`;

    // Cheap check first (no RPC call): the nonce exists, belongs to this address, is fresh and unused.
    const [nonceRow] = await db.select().from(authNonces).where(eq(authNonces.nonce, fields.nonce)).limit(1);
    if (!nonceRow || nonceRow.address !== address || nonceRow.usedAt || nonceRow.expiresAt <= now) {
      throw new HttpError(401, ErrorCode.nonce_invalid, 'Nonce is unknown, used or expired. Request a new one.');
    }

    // Signature. Works for EOAs (ecrecover), deployed smart accounts (ERC-1271)
    // and not-yet-deployed smart accounts (ERC-6492).
    const valid = await publicClient.verifyMessage({
      address: fields.address,
      message,
      signature: signature as `0x${string}`,
    });
    if (!valid) throw new HttpError(401, ErrorCode.bad_signature, 'Signature does not match the address');

    // Consume the nonce and create the session atomically. The conditional UPDATE means
    // two concurrent requests with the same signed message cannot both win.
    const token = newToken();
    const csrfToken = newToken();
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

    await db.transaction(async (tx) => {
      const consumed = await tx.update(authNonces)
        .set({ usedAt: now })
        .where(and(eq(authNonces.nonce, fields.nonce!), isNull(authNonces.usedAt), gt(authNonces.expiresAt, now)))
        .returning({ nonce: authNonces.nonce });
      if (consumed.length === 0) {
        throw new HttpError(401, ErrorCode.nonce_invalid, 'Nonce was already used');
      }
      await tx.insert(sessions).values({
        id: hashToken(token),
        address,
        chainId: fields.chainId!,
        csrfToken,
        userAgent: req.headers['user-agent']?.slice(0, 512) ?? null,
        ip: req.ip,
        expiresAt,
      });
    });

    reply.setCookie(SESSION_COOKIE, token, cookieOptions);
    return { address, chainId: fields.chainId, csrfToken, expiresAt: expiresAt.toISOString() };
  });

  // ---------------------------------------------------------------- 5. logout
  app.post('/auth/logout', {
    preHandler: requireSession,
    schema: { response: { 204: z.null() } },
  }, async (req, reply) => {
    await db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, req.session!.id));
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return reply.code(204).send(null);
  });
};
