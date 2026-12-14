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
  opinion_stored: ['verdict_queued', 'failed', 'ruled', 'obsolete'],           // failed = the signer refused it
  verdict_queued: ['ruled', 'opinion_stored', 'failed', 'obsolete'],      // opinion_stored = verdict expired, re-sign; failed = kept failing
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
 * Returns the updated row, or null if the case was not in any of `from` (someone else moved it first),
 * or, with `guard.leaseOwner`, if that owner no longer holds the lease.
 * Throws if a `from` -> `to` move is not allowed at all: that is a bug, not a race.
 */
export async function transitionCase(
  db: Executor, agreementId: bigint, round: number,
  from: CaseStatus | readonly CaseStatus[], to: CaseStatus, patch: CasePatch = {},
  guard: { leaseOwner?: string } = {},
): Promise<Case | null> {
  const froms = typeof from === 'string' ? [from] : from;
  for (const f of froms) {
    if (!CASE_TRANSITIONS[f].includes(to)) throw new CaseTransitionError(`case ${agreementId}/${round}: ${f} -> ${to} is not allowed`);
  }
  const [row] = await db.update(cases)
    .set({ ...patch, status: to, updatedAt: new Date() })
    .where(and(
      eq(cases.agreementId, agreementId), eq(cases.round, round), inArray(cases.status, [...froms]),
      // A judge finishing a case must still hold its lease: one whose lease expired and was taken over loses.
      guard.leaseOwner !== undefined ? eq(cases.leaseOwner, guard.leaseOwner) : undefined,
    ))
    .returning();
  return row ?? null;
}

/**
 * A party says it has no more evidence for this round. When the second party does, the evidence
 * deadline moves up to that moment, so the case's cutoff is fixed (the builder judges commits up to
 * the deadline, however late it runs). Only while the window is open; idempotent per party.
 * Returns the case, or null if the window is not open.
 */
export async function markPartyReady(db: Executor, agreementId: bigint, round: number, party: 'client' | 'provider'): Promise<Case | null> {
  const mine = party === 'client' ? cases.clientReadyAt : cases.providerReadyAt;
  const other = party === 'client' ? cases.providerReadyAt : cases.clientReadyAt;
  const [row] = await db.update(cases).set({
    [party === 'client' ? 'clientReadyAt' : 'providerReadyAt']: sql`coalesce(${mine}, now())`,
    evidenceDeadline: sql`case when ${other} is not null then least(${cases.evidenceDeadline}, now()) else ${cases.evidenceDeadline} end`,
    updatedAt: new Date(),
  }).where(and(
    eq(cases.agreementId, agreementId), eq(cases.round, round),
    eq(cases.status, 'waiting_evidence'), sql`${cases.evidenceDeadline} > now()`,
  )).returning();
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

/** Extend `owner`'s lease on a judging case. False if the owner no longer holds it. */
export async function renewLease(db: Executor, agreementId: bigint, round: number, owner: string, until: Date): Promise<boolean> {
  const rows = await db.update(cases).set({ leaseUntil: until, updatedAt: new Date() })
    .where(and(eq(cases.agreementId, agreementId), eq(cases.round, round), eq(cases.status, 'judging'), eq(cases.leaseOwner, owner)))
    .returning({ round: cases.round });
  return rows.length === 1;
}

/**
 * Put a judging case aside until `until`: it stays `judging` with no owner, and claimCase takes it again
 * once the lease time passes. Used for retries after a temporary failure, so they back off.
 */
export async function deferCase(
  db: Executor, agreementId: bigint, round: number, owner: string, until: Date, lastError: string,
): Promise<boolean> {
  const rows = await db.update(cases).set({ leaseOwner: null, leaseUntil: until, lastError, updatedAt: new Date() })
    .where(and(eq(cases.agreementId, agreementId), eq(cases.round, round), eq(cases.status, 'judging'), eq(cases.leaseOwner, owner)))
    .returning({ round: cases.round });
  return rows.length === 1;
}
