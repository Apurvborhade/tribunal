// The only way to create cases and change their status. Every write is conditional on the current
// status, so two workers (or a replayed feed) can race and at most one of them wins.
import { and, eq, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { cases, type CaseStatus } from './schema/app.js';
import type { Db } from './index.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type Executor = Db | Tx;
export type Case = typeof cases.$inferSelect;
type CasePatch = Partial<Omit<Case, 'agreementId' | 'round' | 'status' | 'createdAt' | 'updatedAt'>>;

/** Allowed moves. `ruled` and `obsolete` are terminal. */
export const CASE_TRANSITIONS: Record<CaseStatus, readonly CaseStatus[]> = {
  waiting_evidence: ['ready', 'ruled', 'obsolete'],
  ready: ['judging', 'ruled', 'obsolete'],
  judging: ['opinion_stored', 'ready', 'failed', 'ruled', 'obsolete'],   // ready = released for a retry
  opinion_stored: ['verdict_queued', 'ruled', 'obsolete'],
  verdict_queued: ['ruled', 'opinion_stored', 'obsolete'],                // opinion_stored = verdict expired, re-sign
  failed: ['ready', 'ruled', 'obsolete'],                                 // ready = operator retry
  ruled: [],
  obsolete: [],
};

/** Statuses a case can still leave. */
export const OPEN_CASE_STATUSES = (Object.keys(CASE_TRANSITIONS) as CaseStatus[]).filter((s) => CASE_TRANSITIONS[s].length > 0);

export class CaseTransitionError extends Error {}

export interface OpenCaseInput {
  agreementId: bigint;
  round: 1 | 2;
  openedAt: Date;          // block time of DisputeOpened / AppealFiled
  openedTx: string;
  evidenceWindowMs: number;
}

/** Idempotent: opening the same case twice (feed replay) changes nothing. Returns true if it was created. */
export async function openCase(db: Executor, input: OpenCaseInput): Promise<boolean> {
  const rows = await db.insert(cases).values({
    agreementId: input.agreementId,
    round: input.round,
    openedAt: input.openedAt,
    openedTx: input.openedTx,
    evidenceDeadline: new Date(input.openedAt.getTime() + input.evidenceWindowMs),
  }).onConflictDoNothing().returning({ round: cases.round });
  return rows.length === 1;
}

/**
 * Move a case from one of `from` to `to`, applying `patch` in the same statement.
 * Returns the updated row, or null if the case was not in any of `from` (someone else moved it first).
 * Throws if a `from` -> `to` move is not allowed at all: that is a bug, not a race.
 */
export async function transitionCase(
  db: Executor, agreementId: bigint, round: number,
  from: CaseStatus | readonly CaseStatus[], to: CaseStatus, patch: CasePatch = {},
): Promise<Case | null> {
  const froms = typeof from === 'string' ? [from] : from;
  for (const f of froms) {
    if (!CASE_TRANSITIONS[f].includes(to)) throw new CaseTransitionError(`case ${agreementId}/${round}: ${f} -> ${to} is not allowed`);
  }
  const [row] = await db.update(cases)
    .set({ ...patch, status: to, updatedAt: new Date() })
    .where(and(eq(cases.agreementId, agreementId), eq(cases.round, round), inArray(cases.status, [...froms])))
    .returning();
  return row ?? null;
}

/** Close the evidence window for every case whose deadline passed or whose parties are both ready. */
export async function markDueCasesReady(db: Executor, now = new Date()): Promise<Case[]> {
  return db.update(cases)
    .set({ status: 'ready', updatedAt: now })
    .where(and(
      eq(cases.status, 'waiting_evidence'),
      or(lte(cases.evidenceDeadline, now), and(sql`${cases.clientReadyAt} is not null`, sql`${cases.providerReadyAt} is not null`)),
    ))
    .returning();
}

/**
 * Take the oldest ready case (or a judging case whose lease expired) and lease it to `owner`.
 * FOR UPDATE SKIP LOCKED lets several judge workers poll at once without taking the same case.
 */
export async function claimCase(db: Db, owner: string, leaseMs: number, now = new Date()): Promise<Case | null> {
  return db.transaction(async (tx) => {
    const [pick] = await tx.select({ agreementId: cases.agreementId, round: cases.round })
      .from(cases)
      .where(or(
        eq(cases.status, 'ready'),
        and(eq(cases.status, 'judging'), or(isNull(cases.leaseUntil), lt(cases.leaseUntil, now))),
      ))
      .orderBy(cases.evidenceDeadline)
      .limit(1)
      .for('update', { skipLocked: true });
    if (!pick) return null;
    const [row] = await tx.update(cases)
      .set({
        status: 'judging', leaseOwner: owner, leaseUntil: new Date(now.getTime() + leaseMs),
        attempts: sql`${cases.attempts} + 1`, updatedAt: now,
      })
      .where(and(eq(cases.agreementId, pick.agreementId), eq(cases.round, pick.round)))
      .returning();
    return row ?? null;
  });
}
