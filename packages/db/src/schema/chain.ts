// READ-ONLY mirror of the tables the Ponder indexer (apps/indexer/ponder.schema.ts) writes.
// The API never writes here and drizzle-kit never migrates it (drizzle.config.ts only targets `app`).
//
// Ponder writes into the Postgres schema given by --schema. Run it so readers see a stable `chain` schema:
//   dev:   ponder dev   --schema chain
//   prod:  ponder start --schema chain_<deployment> --views-schema chain
// Ponder conventions: snake_case columns, bigint -> numeric(78,0), hex -> text.
import { pgSchema, text, numeric, integer, jsonb } from 'drizzle-orm/pg-core';

export const CHAIN_SCHEMA = 'chain';
export const chain = pgSchema(CHAIN_SCHEMA);

const u256 = (name: string) => numeric(name, { precision: 78, scale: 0, mode: 'bigint' });

export const AGREEMENT_STATES = ['Funded', 'Delivered', 'Disputed', 'Ruled', 'Appealed', 'Resolved'] as const;
export type AgreementState = (typeof AGREEMENT_STATES)[number];

export const chainAgreement = chain.table('agreement', {
  id: u256('id').primaryKey(),
  client: text('client').notNull(),                  // lowercase hex
  provider: text('provider').notNull(),
  amount: u256('amount').notNull(),
  deadline: integer('deadline').notNull(),           // unix seconds
  termsHash: text('terms_hash').notNull(),
  nonce: u256('nonce').notNull(),
  state: text('state', { enum: AGREEMENT_STATES }).notNull(),
  stateAt: integer('state_at').notNull(),
  clientPct: integer('client_pct'),
  settleReason: text('settle_reason'),
  toClient: u256('to_client'),
  toProvider: u256('to_provider'),
  createdBlock: u256('created_block').notNull(),
  createdTx: text('created_tx').notNull(),
});

export const chainRuling = chain.table('ruling', {
  id: text('id').primaryKey(),
  agreementId: u256('agreement_id').notNull(),
  round: integer('round').notNull(),
  clientPct: integer('client_pct').notNull(),
  reasoningHash: text('reasoning_hash').notNull(),
  at: integer('at').notNull(),
  tx: text('tx').notNull(),
});

export const chainAgreementEvent = chain.table('agreement_event', {
  id: text('id').primaryKey(),
  agreementId: u256('agreement_id').notNull(),
  kind: text('kind').notNull(),
  actor: text('actor'),
  data: jsonb('data'),
  blockNumber: u256('block_number').notNull(),
  logIndex: integer('log_index').notNull(),
  at: integer('at').notNull(),
  tx: text('tx').notNull(),
});

export const chainEvidenceCommit = chain.table('evidence_commit', {
  id: text('id').primaryKey(),
  agreementId: u256('agreement_id').notNull(),
  party: text('party').notNull(),
  hash: text('hash').notNull(),
  at: integer('at').notNull(),
  tx: text('tx').notNull(),
});

export const chainNonceCancel = chain.table('nonce_cancel', {
  id: text('id').primaryKey(),
  provider: text('provider').notNull(),
  nonce: u256('nonce').notNull(),
  at: integer('at').notNull(),
  blockNumber: u256('block_number').notNull(),
  tx: text('tx').notNull(),
});
