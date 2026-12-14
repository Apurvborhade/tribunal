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
  // Set by the change feed when the client funds it on chain:
  agreementId: bigint('agreement_id', { mode: 'bigint' }),
  fundedTx: text('funded_tx'),
  fundedAt: timestamp('funded_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('offers_provider_nonce').on(t.provider, t.nonce),
  uniqueIndex('offers_agreement').on(t.agreementId),            // one offer per agreement
  index('offers_client_status').on(t.client, t.status),
]);

export const evidence = app.table('evidence', {
  id: text('id').primaryKey(),                       // ulid
  agreementId: bigint('agreement_id', { mode: 'bigint' }).notNull(),
  submittedBy: text('submitted_by').notNull(),       // lowercase address
  kind: text('kind', { enum: ['file', 'statement'] }).notNull(),
  filename: text('filename').notNull(),              // display only, sanitised
  mime: text('mime').notNull(),                      // declared AND verified against magic bytes
  size: integer('size').notNull(),                   // declared size; upload must match exactly
  r2Key: text('r2_key').notNull(),                   // evidence/<agreementId>/<evidenceId>
  // Set when the bytes arrive (status -> uploaded):
  sha256: text('sha256'),                            // 0x hex of the PLAINTEXT, what goes on chain
  wrappedKey: text('wrapped_key'),                   // data key encrypted by the master key
  iv: text('iv'),                                    // base64, 12-byte GCM nonce
  tag: text('tag'),                                  // base64, 16-byte GCM auth tag
  uploadedAt: timestamp('uploaded_at', { withTimezone: true }),
  status: text('status', { enum: ['pending', 'uploading', 'uploaded', 'committed', 'rejected'] }).notNull().default('pending'),
  rejectReason: text('reject_reason'),
  committedTx: text('committed_tx'),
  uploadExpiresAt: timestamp('upload_expires_at', { withTimezone: true }).notNull(), // pending rows die after this
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index('evidence_agreement').on(t.agreementId),
  index('evidence_agreement_party').on(t.agreementId, t.submittedBy),
]);

// Written opinions behind rulings, produced by the Phase 3 judges BEFORE the verdict is signed.
// Keyed by hash: a round may have several drafts (e.g. a verdict expired before it was relayed);
// the API serves only the one whose hash the chain recorded in RulingRecorded.
export const opinions = app.table('opinions', {
  reasoningHash: text('reasoning_hash').primaryKey(),   // keccak256(canonical), the on-chain value
  agreementId: bigint('agreement_id', { mode: 'bigint' }).notNull(),
  round: integer('round').notNull(),
  clientPct: integer('client_pct').notNull(),
  canonical: text('canonical').notNull(),               // exact bytes that were hashed
  createdBy: text('created_by').notNull(),              // e.g. 'system:judge-panel'
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('opinions_agreement_round').on(t.agreementId, t.round)]);

// Where each change-feed consumer is up to in chain.agreement_event, ordered by (block, log index).
export const feedCursor = app.table('feed_cursor', {
  name: text('name').primaryKey(),                   // e.g. 'app-state'
  blockNumber: bigint('block_number', { mode: 'bigint' }).notNull(),
  logIndex: integer('log_index').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// Append-only record of sensitive actions (evidence uploads and every download).
export const auditLog = app.table('audit_log', {
  id: text('id').primaryKey(),                       // ulid (time-ordered)
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  actor: text('actor').notNull(),                    // lowercase address (or 'system:<worker>')
  action: text('action').notNull(),                  // evidence.upload | evidence.download | ...
  agreementId: bigint('agreement_id', { mode: 'bigint' }),
  evidenceId: text('evidence_id'),
  ip: text('ip'),
  requestId: text('request_id'),
  details: jsonb('details'),
}, (t) => [index('audit_agreement').on(t.agreementId, t.at)]);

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
