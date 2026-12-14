// Change feed: turns indexed chain events into app-state updates.
//
//   chain.agreement_event (written by Ponder)  ──►  this consumer  ──►  app.offers / app.evidence
//
// One transaction per batch: take an advisory lock, read events after the saved cursor
// (only those FEED_CONFIRMATIONS blocks deep), apply them, move the cursor. A crash mid-batch
// rolls everything back and the batch is redone; every handler is idempotent anyway.
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { parseAbi, type Address, type PublicClient } from 'viem';
import { chainAgreement, chainAgreementEvent, evidence, feedCursor, offers, type Db } from '@repo/db';
import { log } from './log.js';

export const CURSOR = 'app-state';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Event = typeof chainAgreementEvent.$inferSelect;

const vaultAbi = parseAbi(['function usedNonce(address provider, uint256 nonce) view returns (bool)']);

export interface FeedDeps {
  db: Db;
  client: PublicClient;
  vault: Address;
  batch: number;
  confirmations: number;
}

/** Processes one batch. Returns how many events were applied (0 = caught up, or another worker holds the lock). */
export async function processBatch(d: FeedDeps): Promise<number> {
  const head = await d.client.getBlockNumber();
  const safeBlock = head - BigInt(d.confirmations);
  if (safeBlock < 0n) return 0;

  return d.db.transaction(async (tx) => {
    const [{ locked }] = await tx.execute<{ locked: boolean }>(
      sql`select pg_try_advisory_xact_lock(hashtext(${'tribunal:feed:' + CURSOR})) as locked`,
    ).then((r) => r.rows as [{ locked: boolean }]);
    if (!locked) return 0;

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
 * AgreementCreated -> the offer it came from becomes `funded`.
 * The event has no nonce, so match on (provider, client, amount, deadline, termsHash). If several open
 * offers are identical except for the nonce, ask the vault which nonces were actually used.
 */
async function onCreated(tx: Tx, d: FeedDeps, e: Event) {
  const [a] = await tx.select().from(chainAgreement).where(eq(chainAgreement.id, e.agreementId)).limit(1);
  if (!a) { log.warn('Created event without agreement row', { agreementId: e.agreementId }); return; }

  // Idempotent: already linked (batch redone after a crash).
  const [linked] = await tx.select({ id: offers.id }).from(offers).where(eq(offers.agreementId, a.id)).limit(1);
  if (linked) return;

  const candidates = await tx.select().from(offers).where(and(
    eq(offers.provider, a.provider),
    eq(offers.client, a.client),
    eq(offers.amount, a.amount),
    eq(offers.deadline, new Date(a.deadline * 1000)),
    eq(offers.termsHash, a.termsHash),
    isNull(offers.agreementId),
  )).orderBy(asc(offers.createdAt));

  let offer = candidates.length === 1 ? candidates[0] : undefined;
  if (candidates.length > 1) {
    const used = await Promise.all(candidates.map((o) => d.client.readContract({
      address: d.vault, abi: vaultAbi, functionName: 'usedNonce', args: [a.provider as Address, BigInt(o.nonce)],
    })));
    offer = candidates.find((_, i) => used[i]);
  }
  if (!offer) {
    // Funded with a signature that never went through our API (or the offer was deleted).
    log.info('agreement has no matching offer', { agreementId: a.id, candidates: candidates.length });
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
