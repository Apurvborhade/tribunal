
import { onchainTable, index } from 'ponder';

export const agreement = onchainTable('agreement', (t) => ({
  id: t.bigint().primaryKey(),
  client: t.hex().notNull(),
  provider: t.hex().notNull(),
  amount: t.bigint().notNull(),
  deadline: t.integer().notNull(),
  termsHash: t.hex().notNull(),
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