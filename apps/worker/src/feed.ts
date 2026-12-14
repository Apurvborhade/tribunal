// Change feed: turns indexed chain events into app-state updates.
//
//   chain.agreement_event (written by Ponder)  ──►  this consumer  ──►  app.offers / app.evidence / app.cases
//   chain.nonce_cancel                         ──►  offers the provider withdrew on chain become `cancelled`
//
// One transaction per batch: take an advisory lock, read events after the saved cursor
// (only those FEED_CONFIRMATIONS blocks deep), apply them, move the cursor. A crash mid-batch
// rolls everything back and the batch is redone; every handler is idempotent anyway.
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Address, PublicClient } from 'viem';
import {
  OPEN_CASE_STATUSES, cases, chainAgreement, chainAgreementEvent, chainNonceCancel, evidence, feedCursor, offers, openCase, transitionCase,
  type Db,
} from '@repo/db';
import { log } from './log.js';

export const CURSOR = 'app-state';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Event = typeof chainAgreementEvent.$inferSelect;

export interface FeedDeps {
  db: Db;
  client: PublicClient;
  vault: Address;
  batch: number;
  confirmations: number;
  evidenceWindowMs: number;
}

/** Processes one batch. Returns how many events were applied (0 = caught up, or another worker holds the lock). */
export async function processBatch(d: FeedDeps): Promise<number> {
  const head = await d.client.getBlockNumber({ cacheTime: 0 });   // viem caches the head for 4s by default
  const safeBlock = head - BigInt(d.confirmations);
  if (safeBlock < 0n) return 0;

  return d.db.transaction(async (tx) => {
    const [{ locked }] = await tx.execute<{ locked: boolean }>(
      sql`select pg_try_advisory_xact_lock(hashtext(${'tribunal:feed:' + CURSOR})) as locked`,
    ).then((r) => r.rows as [{ locked: boolean }]);
    if (!locked) return 0;

    await syncCancelledOffers(tx, safeBlock);

    const [cur] = await tx.select().from(feedCursor).where(eq(feedCursor.name, CURSOR)).limit(1);
    const after = cur ?? { blockNumber: -1n, logIndex: -1 };

    const events = await tx.select().from(chainAgreementEvent)
      .where(and(
        sql`(${chainAgreementEvent.blockNumber}, ${chainAgreementEvent.logIndex}) > (${after.blockNumber}, ${after.logIndex})`,
        sql`${chainAgreementEvent.blockNumber} <= ${safeBlock}`,
      ))
      .orderBy(asc(chainAgreementEvent.blockNumber), asc(chainAgreementEvent.logIndex))
      .limit(d.batch);
    if (events.length === 0) return 0;

    for (const e of events) {
      if (e.kind === 'Created') await onCreated(tx, d, e);
      else if (e.kind === 'EvidenceCommitted') await onEvidenceCommitted(tx, e);
      else if (e.kind === 'DisputeOpened') await onCaseOpened(tx, d, e, 1);
      else if (e.kind === 'AppealFiled') await onCaseOpened(tx, d, e, 2);
      else if (e.kind === 'RulingRecorded') await onRulingRecorded(tx, e);
      else if (e.kind === 'Settled') await onSettled(tx, e);
    }

    const last = events[events.length - 1]!;
    await tx.insert(feedCursor)
      .values({ name: CURSOR, blockNumber: last.blockNumber, logIndex: last.logIndex })
      .onConflictDoUpdate({
        target: feedCursor.name,
        set: { blockNumber: last.blockNumber, logIndex: last.logIndex, updatedAt: new Date() },
      });
    log.debug('feed batch', { events: events.length, toBlock: last.blockNumber, safeBlock });
    return events.length;
  });
}

/**
 * Offers whose nonce the provider cancelled on chain (and deep enough) become `cancelled`. Set-based and
 * idempotent, so it needs no cursor: it runs every batch and only touches offers still `open`.
 */
async function syncCancelledOffers(tx: Tx, safeBlock: bigint) {
  const done = await tx.update(offers).set({ status: 'cancelled' })
    .from(chainNonceCancel)
    .where(and(
      eq(offers.status, 'open'),
      eq(offers.provider, chainNonceCancel.provider),
      sql`${offers.nonce} = ${chainNonceCancel.nonce}::text`,
      sql`${chainNonceCancel.blockNumber} <= ${safeBlock}`,
    ))
    .returning({ id: offers.id });
  for (const o of done) log.info('offer cancelled on chain', { offerId: o.id });
}

/** AgreementCreated -> the offer with that (provider, nonce) becomes `funded`. The pair is unique on chain. */
async function onCreated(tx: Tx, d: FeedDeps, e: Event) {
  const [a] = await tx.select().from(chainAgreement).where(eq(chainAgreement.id, e.agreementId)).limit(1);
  if (!a) { log.warn('Created event without agreement row', { agreementId: e.agreementId }); return; }

  // Idempotent: already linked (batch redone after a crash).
  const [linked] = await tx.select({ id: offers.id }).from(offers).where(eq(offers.agreementId, a.id)).limit(1);
  if (linked) return;

  const [offer] = await tx.select().from(offers)
    .where(and(eq(offers.provider, a.provider), eq(offers.nonce, a.nonce.toString()), isNull(offers.agreementId))).limit(1);
  if (!offer) {
    // Funded with a signature that never went through our API (or the offer was deleted).
    log.info('agreement has no matching offer', { agreementId: a.id, nonce: a.nonce });
    return;
  }
  if (offer.client !== a.client || offer.amount !== a.amount || offer.termsHash !== a.termsHash.toLowerCase()) {
    // Cannot happen with a valid signature (the vault checked these against it); never link a mismatch.
    log.error('offer does not match the agreement that used its nonce', { offerId: offer.id, agreementId: a.id });
    return;
  }

  await tx.update(offers)
    .set({ status: 'funded', agreementId: a.id, fundedTx: e.tx, fundedAt: new Date(e.at * 1000) })
    .where(and(eq(offers.id, offer.id), isNull(offers.agreementId)));
  log.info('offer funded', { offerId: offer.id, agreementId: a.id });
}

/** EvidenceCommitted -> the uploaded file with that hash, from that party, becomes `committed`. */
async function onEvidenceCommitted(tx: Tx, e: Event) {
  const hash = (e.data as { hash?: string } | null)?.hash?.toLowerCase();
  if (!hash || !e.actor) return;
  const updated = await tx.update(evidence)
    .set({ status: 'committed', committedTx: e.tx })
    .where(and(
      eq(evidence.agreementId, e.agreementId),
      eq(evidence.submittedBy, e.actor),
      eq(evidence.sha256, hash),
      inArray(evidence.status, ['uploaded', 'committed']),
      isNull(evidence.committedTx),
    ))
    .returning({ id: evidence.id });
  if (updated.length === 0) {
    const [already] = await tx.select({ id: evidence.id }).from(evidence).where(and(
      eq(evidence.agreementId, e.agreementId), eq(evidence.submittedBy, e.actor), eq(evidence.sha256, hash),
      eq(evidence.committedTx, e.tx),
    )).limit(1);
    if (already) return;                                  // replay of an event we already applied
    // A hash on chain with no file behind it is not evidence the judges can read. Record and move on.
    log.warn('evidence commit with no matching upload', { agreementId: e.agreementId, party: e.actor, hash });
  } else {
    log.info('evidence committed', { agreementId: e.agreementId, evidenceIds: updated.map((u) => u.id) });
  }
}

// ---------------------------------------------------------------- arbitration cases

/** DisputeOpened -> round-1 case, AppealFiled -> round-2 case. The evidence window starts at block time. */
async function onCaseOpened(tx: Tx, d: FeedDeps, e: Event, round: 1 | 2) {
  const created = await openCase(tx, {
    agreementId: e.agreementId, round, openedAt: new Date(e.at * 1000), openedTx: e.tx, evidenceWindowMs: d.evidenceWindowMs,
  });
  if (created) log.info('case opened', { agreementId: e.agreementId, round });
}

/**
 * RulingRecorded -> the case is `ruled`. The chain is the truth, so this applies from any open status.
 * A ruling we did not issue, or one that differs from our stored opinion, means the signer key was used
 * by someone else: that is logged as an error for an operator (revokeSigner), not silently accepted.
 */
async function onRulingRecorded(tx: Tx, e: Event) {
  const data = e.data as { round?: number; clientPct?: number; reasoningHash?: string } | null;
  const round = Number(data?.round);
  if (round !== 1 && round !== 2) { log.warn('RulingRecorded without a valid round', { agreementId: e.agreementId }); return; }
  const chainHash = data?.reasoningHash?.toLowerCase();

  const [before] = await tx.select().from(cases)
    .where(and(eq(cases.agreementId, e.agreementId), eq(cases.round, round))).limit(1);
  if (!before) {
    log.error('ruling for a case we never opened', { agreementId: e.agreementId, round, tx: e.tx });
    return;
  }
  if (before.status === 'ruled') return;                                  // replay
  if (!before.reasoningHash || before.reasoningHash !== chainHash || before.clientPct !== data?.clientPct) {
    log.error('ruling does not match our opinion', {
      agreementId: e.agreementId, round, status: before.status,
      ours: { clientPct: before.clientPct, reasoningHash: before.reasoningHash },
      chain: { clientPct: data?.clientPct, reasoningHash: chainHash }, tx: e.tx,
    });
  }
  const ruled = await transitionCase(tx, e.agreementId, round, OPEN_CASE_STATUSES, 'ruled', {
    rulingTx: e.tx, ruledAt: new Date(e.at * 1000), leaseOwner: null, leaseUntil: null,
  });
  if (ruled) log.info('case ruled', { agreementId: e.agreementId, round, clientPct: data?.clientPct });
  else log.warn('ruling for a closed case', { agreementId: e.agreementId, round, status: before.status });
}

/** Settled -> any case still open for this agreement will never be ruled (e.g. timeout split): `obsolete`. */
async function onSettled(tx: Tx, e: Event) {
  const open = await tx.select({ round: cases.round, status: cases.status }).from(cases)
    .where(and(eq(cases.agreementId, e.agreementId), inArray(cases.status, OPEN_CASE_STATUSES)));
  for (const c of open) {
    await transitionCase(tx, e.agreementId, c.round, c.status, 'obsolete', {
      lastError: `settled on chain (${(e.data as { reason?: string } | null)?.reason ?? 'unknown'}) before a ruling`,
      leaseOwner: null, leaseUntil: null,
    });
    log.warn('case obsolete', { agreementId: e.agreementId, round: c.round, was: c.status, reason: (e.data as { reason?: string } | null)?.reason });
  }
}
