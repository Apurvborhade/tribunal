
import { onchainTable, index } from 'ponder';

export const agreement = onchainTable('agreement', (t) => ({
  id: t.bigint().primaryKey(),
  client: t.hex().notNull(),
  provider: t.hex().notNull(),
  amount: t.bigint().notNull(),
  deadline: t.integer().notNull(),
  termsHash: t.hex().notNull(),
  nonce: t.bigint().notNull(),          // the provider's offer nonce this agreement used
  state: t.text().notNull(),            // Funded | Delivered | Disputed | Ruled | Appealed | Resolved
  stateAt: t.integer().notNull(),
  clientPct: t.integer(),               // latest ruling split, if any
  settleReason: t.text(),
  toClient: t.bigint(),
  toProvider: t.bigint(),
  createdBlock: t.bigint().notNull(),
  createdTx: t.hex().notNull(),
}), (t) => ({ byClient: index().on(t.client), byProvider: index().on(t.provider), byState: index().on(t.state) }));

export const ruling = onchainTable('ruling', (t) => ({
  id: t.text().primaryKey(),            // `${agreementId}:${round}`
  agreementId: t.bigint().notNull(),
  round: t.integer().notNull(),
  clientPct: t.integer().notNull(),
  reasoningHash: t.hex().notNull(),
  at: t.integer().notNull(),
  tx: t.hex().notNull(),
}));
// One row per on-chain event about an agreement: the timeline shown in the UI.
// id = `${txHash}:${logIndex}` so a re-processed log (reorg replay) cannot duplicate.
export const agreementEvent = onchainTable('agreement_event', (t) => ({
  id: t.text().primaryKey(),
  agreementId: t.bigint().notNull(),
  kind: t.text().notNull(),             // Created | Delivered | DisputeOpened | EvidenceCommitted | RulingRecorded | AppealFiled | Appealed | Settled
  actor: t.hex(),                       // address that caused it, when the event says so
  data: t.json(),                       // event-specific fields, big numbers as decimal strings
  blockNumber: t.bigint().notNull(),
  logIndex: t.integer().notNull(),
  at: t.integer().notNull(),            // block timestamp, unix seconds
  tx: t.hex().notNull(),
}), (t) => ({ byAgreement: index().on(t.agreementId, t.blockNumber, t.logIndex) }));

// EvidenceCommitted, kept separately so the API can match on-chain hashes to uploaded files.
export const evidenceCommit = onchainTable('evidence_commit', (t) => ({
  id: t.text().primaryKey(),            // `${txHash}:${logIndex}`
  agreementId: t.bigint().notNull(),
  party: t.hex().notNull(),
  hash: t.hex().notNull(),              // sha256 of the plaintext file
  at: t.integer().notNull(),
  tx: t.hex().notNull(),
}), (t) => ({ byAgreement: index().on(t.agreementId), byHash: index().on(t.hash) }));

// Offers a provider withdrew on chain (EscrowVault.cancelNonce): the nonce can no longer be funded.
export const nonceCancel = onchainTable('nonce_cancel', (t) => ({
  id: t.text().primaryKey(),            // `${provider}:${nonce}`
  provider: t.hex().notNull(),
  nonce: t.bigint().notNull(),
  at: t.integer().notNull(),
  blockNumber: t.bigint().notNull(),
  tx: t.hex().notNull(),
}), (t) => ({ byProvider: index().on(t.provider) }));
