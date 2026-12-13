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

// ---------- Auth (Sign-In With Ethereum + server sessions) ----------

// One row per POST /auth/nonce. A nonce is single-use and lives 5 minutes.
export const authNonces = app.table('auth_nonces', {
  nonce: text('nonce').primaryKey(),                 // random, alphanumeric (EIP-4361 requires >= 8 chars)
  address: text('address').notNull(),                // lowercase 0x address the nonce was issued for
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),   // set once, atomically, by /auth/verify
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('auth_nonces_expires').on(t.expiresAt)]);

// One row per login. The cookie holds a random token; only its SHA-256 is stored here,
// so a leaked database cannot be replayed as cookies.
export const sessions = app.table('sessions', {
  id: text('id').primaryKey(),                       // hex sha256(cookie token)
  address: text('address').notNull(),                // lowercase 0x address that signed in
  chainId: integer('chain_id').notNull(),
  csrfToken: text('csrf_token').notNull(),           // must be echoed in x-tribunal-csrf on writes
  userAgent: text('user_agent'),
  ip: text('ip'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('sessions_address').on(t.address)]);

// ---------- Terms ----------

// Content-addressed: the primary key IS keccak256(canonical). Same terms -> same row.
export const terms = app.table('terms', {
  hash: text('hash').primaryKey(),                   // 0x keccak256 of `canonical`, the on-chain termsHash
  canonical: text('canonical').notNull(),            // exact canonical JSON string that was hashed
  createdBy: text('created_by').notNull(),           // lowercase address of the first uploader
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
