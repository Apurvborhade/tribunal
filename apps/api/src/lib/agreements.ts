import { eq } from 'drizzle-orm';
import { chainAgreement } from '@repo/db';
import { ErrorCode, HttpError } from '@repo/shared';
import { db } from './context.js';
import type { SessionInfo } from './session.js';

export type Agreement = typeof chainAgreement.$inferSelect;
export type Role = 'client' | 'provider';

export async function loadAgreement(id: bigint): Promise<Agreement> {
  const [row] = await db.select().from(chainAgreement).where(eq(chainAgreement.id, id)).limit(1);
  if (!row) throw new HttpError(404, ErrorCode.not_found, 'No such agreement (or the indexer has not seen it yet)');
  return row;
}

/**
 * THE authorisation rule for agreement data: only its client and provider may see it.
 * Every route that takes an agreement id calls this. Do not re-implement the check inline.
 * Returns the caller's role so routes can apply per-role rules (e.g. evidence visibility).
 * Phase 5: admins pass here too.
 */
export function assertParty(session: SessionInfo, agreement: Agreement): Role {
  if (session.address === agreement.client) return 'client';
  if (session.address === agreement.provider) return 'provider';
  throw new HttpError(403, ErrorCode.forbidden, 'Only the client and provider can see this agreement');
}

/** Has a dispute ever been opened? After that, both sides see each other's evidence. */
export const DISPUTED_STATES = new Set(['Disputed', 'Ruled', 'Appealed']);
