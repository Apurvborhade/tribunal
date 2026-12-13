import { and, eq } from 'drizzle-orm';
import { chainAgreement, chainAgreementEvent } from '@repo/db';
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

/** States in which parties may add evidence. */
export const EVIDENCE_OPEN_STATES = new Set(['Delivered', 'Disputed', 'Appealed']);

const DISPUTED_STATES = new Set(['Disputed', 'Ruled', 'Appealed']);

/** Has a dispute ever been opened? (A Resolved agreement may or may not have had one.) */
export async function everDisputed(agreement: Agreement): Promise<boolean> {
  if (DISPUTED_STATES.has(agreement.state)) return true;
  if (agreement.state !== 'Resolved') return false;
  const [e] = await db.select({ id: chainAgreementEvent.id }).from(chainAgreementEvent)
    .where(and(eq(chainAgreementEvent.agreementId, agreement.id), eq(chainAgreementEvent.kind, 'DisputeOpened')))
    .limit(1);
  return !!e;
}

/**
 * THE evidence visibility rule (used by the detail view and the download route):
 *  - your own files: always
 *  - once a dispute has been opened: everything from both sides
 *  - before that: the client may see the provider's files (delivery proof); nothing else crosses over
 */
export function canSeeEvidence(
  viewer: { address: string; role: Role }, agreement: Agreement, submittedBy: string, disputed: boolean,
): boolean {
  if (submittedBy === viewer.address) return true;
  if (disputed) return true;
  return viewer.role === 'client' && submittedBy === agreement.provider;
}
