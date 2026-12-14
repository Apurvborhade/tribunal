// packages/db/src/schema/app.ts
import { pgSchema, text, bigint, integer, timestamp, jsonb, uniqueIndex, index, primaryKey, foreignKey, check } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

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

// ---------- Arbitration (Phase 3) ----------

// One row per agreement and round. Opened by the change feed on DisputeOpened (round 1) or
// AppealFiled (round 2); moved along by the judge service and closed by RulingRecorded.
// Allowed moves live in src/cases.ts (CASE_TRANSITIONS); always change status through there.
export const CASE_STATUSES = [
  'waiting_evidence',   // evidence window open
  'ready',              // window closed (or both parties ready): waiting for a judge worker
  'judging',            // a worker holds the lease and is running the panel
  'opinion_stored',     // opinion saved; reasoning_hash and client_pct set
  'verdict_queued',     // verdict signed and in the outbox
  'ruled',              // RulingRecorded seen on chain (terminal)
  'failed',             // gave up after retries; needs an operator
  'obsolete',           // chain moved on without us (timeout split, etc.) (terminal)
] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];

export const cases = app.table('cases', {
  agreementId: bigint('agreement_id', { mode: 'bigint' }).notNull(),
  round: integer('round').notNull(),                                  // 1 = dispute, 2 = appeal
  status: text('status', { enum: CASE_STATUSES }).notNull().default('waiting_evidence'),
  openedAt: timestamp('opened_at', { withTimezone: true }).notNull(),       // block time of the opening event
  openedTx: text('opened_tx').notNull(),
  evidenceDeadline: timestamp('evidence_deadline', { withTimezone: true }).notNull(),
  clientReadyAt: timestamp('client_ready_at', { withTimezone: true }),      // party says "no more evidence"
  providerReadyAt: timestamp('provider_ready_at', { withTimezone: true }),
  // Lease: a judge worker owns the case until lease_until; an expired lease can be taken over.
  leaseOwner: text('lease_owner'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  manifestHash: text('manifest_hash'),                                // hash of the exact inputs judged
  clientPct: integer('client_pct'),                                   // panel median
  reasoningHash: text('reasoning_hash').references(() => opinions.reasoningHash),
  verdictValidUntil: timestamp('verdict_valid_until', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  rulingTx: text('ruling_tx'),
  ruledAt: timestamp('ruled_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.agreementId, t.round] }),
  index('cases_status_deadline').on(t.status, t.evidenceDeadline),
  check('cases_round', sql`${t.round} in (1, 2)`),
  check('cases_client_pct', sql`${t.clientPct} between 0 and 100`),
  check('cases_status', sql`${t.status} in ('waiting_evidence','ready','judging','opinion_stored','verdict_queued','ruled','failed','obsolete')`),
]);

// One row per model call, kept forever: the audit trail behind every ruling.
export const judgeRuns = app.table('judge_runs', {
  id: text('id').primaryKey(),                                        // ulid
  agreementId: bigint('agreement_id', { mode: 'bigint' }).notNull(),
  round: integer('round').notNull(),
  role: text('role', { enum: ['panel', 'chair'] }).notNull(),
  seat: integer('seat').notNull(),                                    // panel seat 0..n-1; chair = 0
  attempt: integer('attempt').notNull(),                              // case attempt this run belongs to
  model: text('model').notNull(),
  promptVersion: text('prompt_version').notNull(),
  manifestHash: text('manifest_hash').notNull(),
  status: text('status', { enum: ['ok', 'invalid', 'error'] }).notNull(),
  clientPct: integer('client_pct'),                                   // set when status = ok and role = panel
  output: jsonb('output'),                                            // parsed, validated output
  rawText: text('raw_text'),                                          // what the model returned, for debugging
  error: text('error'),
  inputTokens: integer('input_tokens'),
  outputTokens: integer('output_tokens'),
  latencyMs: integer('latency_ms'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  foreignKey({ columns: [t.agreementId, t.round], foreignColumns: [cases.agreementId, cases.round] }),
  index('judge_runs_case').on(t.agreementId, t.round, t.attempt),
  check('judge_runs_client_pct', sql`${t.clientPct} between 0 and 100`),
]);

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

// Transactions the relayer sends. Verdicts come from the signer; the rest from the keeper.
export const OUTBOX_KINDS = ['submitVerdict', 'settleRuling', 'timeoutSplit', 'claimAfterReview', 'refundUndelivered', 'settleBond', 'commitEvidence'] as const;
export type OutboxKind = (typeof OUTBOX_KINDS)[number];

export const outbox = app.table('outbox', {
  id: text('id').primaryKey(),
  kind: text('kind', { enum: OUTBOX_KINDS }).notNull(),
  agreementId: bigint('agreement_id', { mode: 'bigint' }).notNull(),
  dedupeKey: text('dedupe_key').notNull(),           // e.g. 'verdict:42:1'
  payload: jsonb('payload').notNull(),
  status: text('status', { enum: ['queued', 'sending', 'sent', 'confirmed', 'failed'] }).notNull().default('queued'),
  attempts: integer('attempts').notNull().default(0),
  txHash: text('tx_hash'),
  // The signed transaction is stored before it is broadcast, so a crash in between loses nothing:
  // the relayer rebroadcasts the same bytes (same nonce, same hash) until a receipt appears.
  txNonce: integer('tx_nonce'),
  rawTx: text('raw_tx'),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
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

// Written statements for an appeal (round 2), one per party: the appellant's argument and the other
// party's reply. The chain cannot take new evidence once a ruling exists (commitEvidence is
// Disputed-only), so the appeal record is round-1 evidence plus these. Editable until the round-2
// evidence deadline; the case builder records each one's hash in the case manifest.
export const appealStatements = app.table('appeal_statements', {
  agreementId: bigint('agreement_id', { mode: 'bigint' }).notNull(),
  round: integer('round').notNull().default(2),
  party: text('party').notNull(),                    // lowercase address of the client or provider
  text: text('text').notNull(),
  sha256: text('sha256').notNull(),                  // 0x sha256 of the UTF-8 text
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.agreementId, t.round, t.party] })]);

// Operational alerts (worker ops loop). One row per alert key, e.g. `case_stale:12:1`. An alert is
// active while resolved_at is null; the row is reopened if the condition comes back. Conditional
// updates on this table make sure only one worker notifies for each change.
export const alerts = app.table('alerts', {
  key: text('key').primaryKey(),
  rule: text('rule').notNull(),                      // case_stale | case_failed | judging_slow | relayer_low | ...
  severity: text('severity', { enum: ['page', 'warn'] }).notNull(),
  message: text('message').notNull(),
  details: jsonb('details'),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  lastNotifiedAt: timestamp('last_notified_at', { withTimezone: true }),
  notifications: integer('notifications').notNull().default(0),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
}, (t) => [index('alerts_active').on(t.resolvedAt)]);
