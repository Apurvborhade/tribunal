// packages/db/src/schema/app.ts
import { pgSchema, text, bigint, integer, timestamp, jsonb, uniqueIndex, index } from 'drizzle-orm/pg-core';

export const app = pgSchema('app');

export const offers = app.table('offers', {
  id: text('id').primaryKey(),                       // ulid
  provider: text('provider').notNull(),              // lowercase 0x address
  client: text('client').notNull(),
  amount: bigint('amount', { mode: 'bigint' }).notNull(),   // USDC base units (6 decimals)
  deadline: timestamp('deadline', { withTimezone: true }).notNull(),
  termsHash: text('terms_hash').notNull(),
  nonce: text('nonce').notNull(),                    // uint256 as decimal string
  signature: text('signature').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  status: text('status', { enum: ['open', 'funded', 'expired', 'cancelled'] }).notNull().default('open'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('offers_provider_nonce').on(t.provider, t.nonce),
  index('offers_client_status').on(t.client, t.status),
]);

export const evidence = app.table('evidence', {
  id: text('id').primaryKey(),
  agreementId: bigint('agreement_id', { mode: 'bigint' }).notNull(),
  submittedBy: text('submitted_by').notNull(),
  kind: text('kind', { enum: ['file', 'statement'] }).notNull(),
  r2Key: text('r2_key').notNull(),
  sha256: text('sha256').notNull(),                  // hex of the PLAINTEXT, what goes on chain
  size: integer('size').notNull(),
  mime: text('mime').notNull(),
  wrappedKey: text('wrapped_key').notNull(),         // data key encrypted by the master key
  status: text('status', { enum: ['pending', 'uploaded', 'committed', 'rejected'] }).notNull().default('pending'),
  committedTx: text('committed_tx'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('evidence_agreement').on(t.agreementId)]);

export const outbox = app.table('outbox', {
  id: text('id').primaryKey(),
  kind: text('kind', { enum: ['submitVerdict', 'settleRuling', 'timeoutSplit', 'commitEvidence'] }).notNull(),
  agreementId: bigint('agreement_id', { mode: 'bigint' }).notNull(),
  dedupeKey: text('dedupe_key').notNull(),           // e.g. 'verdict:42:1'
  payload: jsonb('payload').notNull(),
  status: text('status', { enum: ['queued', 'sending', 'sent', 'confirmed', 'failed'] }).notNull().default('queued'),
  attempts: integer('attempts').notNull().default(0),
  txHash: text('tx_hash'),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('outbox_dedupe').on(t.dedupeKey)]);