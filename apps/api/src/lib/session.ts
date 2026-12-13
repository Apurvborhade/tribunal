import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { env } from '@repo/config';
import { sessions } from '@repo/db';
import { ErrorCode, HttpError } from '@repo/shared';
import { db } from './context.js';

export const SESSION_COOKIE = 'tribunal_sid';
export const CSRF_HEADER = 'x-tribunal-csrf';
export const SESSION_TTL_MS = env.SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;

export interface SessionInfo {
  id: string;
  address: `0x${string}`;      // lowercase
  chainId: number;
  csrfToken: string;
  expiresAt: Date;
}

declare module 'fastify' {
  interface FastifyRequest {
    session?: SessionInfo;
  }
}

/** Random URL-safe token. 32 bytes = 256 bits, unguessable. */
export const newToken = () => randomBytes(32).toString('base64url');

/** The DB stores only the hash of the cookie value. */
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export const cookieOptions = {
  httpOnly: true,                                   // page JavaScript can never read it
  secure: env.NODE_ENV === 'production',            // HTTPS only in prod; plain http on localhost in dev
  sameSite: 'lax' as const,                         // not sent on cross-site POSTs
  path: '/',
  maxAge: SESSION_TTL_MS / 1000,                    // seconds
};

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function safeEqual(a: string, b: string) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Looks up the session from the cookie. Returns undefined if there is none or it is dead. */
export async function loadSession(req: FastifyRequest): Promise<SessionInfo | undefined> {
  const token = req.cookies[SESSION_COOKIE];
  if (!token) return undefined;

  const [row] = await db
    .select()
    .from(sessions)
    .where(and(eq(sessions.id, hashToken(token)), isNull(sessions.revokedAt), gt(sessions.expiresAt, new Date())))
    .limit(1);
  if (!row) return undefined;

  return {
    id: row.id,
    address: row.address as `0x${string}`,
    chainId: row.chainId,
    csrfToken: row.csrfToken,
    expiresAt: row.expiresAt,
  };
}

/**
 * preHandler for any route that needs a logged-in user.
 * On state-changing methods it also enforces the CSRF header.
 */
export async function requireSession(req: FastifyRequest, _reply: FastifyReply) {
  const session = await loadSession(req);
  if (!session) throw new HttpError(401, ErrorCode.unauthenticated, 'Sign in first');

  if (!SAFE_METHODS.has(req.method)) {
    const header = req.headers[CSRF_HEADER];
    if (typeof header !== 'string' || !safeEqual(header, session.csrfToken)) {
      throw new HttpError(403, ErrorCode.csrf_failed, `Missing or wrong ${CSRF_HEADER} header`);
    }
  }

  req.session = session;
}
