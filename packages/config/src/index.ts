// API settings. Importing this module validates process.env and throws on bad config.
// Worker processes import '@repo/config/worker' instead, so they need none of the API-only values.
import { z } from "zod";
import { BaseEnv } from './base.js';

const Env = BaseEnv.extend({
  API_PORT: z.coerce.number().default(4000),

  // Sign-In With Ethereum: the message's `domain` must equal SIWE_DOMAIN,
  // and the browser origin allowed to call the API with cookies is WEB_ORIGIN.
  SIWE_DOMAIN: z.string().default('localhost:3000'),
  WEB_ORIGIN: z.string().url().default('http://localhost:3000'),

  SESSION_TTL_DAYS: z.coerce.number().int().positive().default(7),

  // Offers are capped by the vault's on-chain maxEscrow. Set this only to cap LOWER (base units).
  OFFER_MAX_AMOUNT: z.string().regex(/^\d+$/).transform(BigInt).optional(),

  // Indexer (Ponder) HTTP, used by /ready to measure how far behind the chain it is.
  INDEXER_URL: z.string().url().default('http://localhost:42069'),
  READY_MAX_LAG_BLOCKS: z.coerce.number().int().nonnegative().default(30),   // ~1 min on Base
  TERMS_MAX_BYTES: z.coerce.number().int().positive().default(64 * 1024),

  // Evidence. Master key wraps per-file data keys: 32 random bytes, base64.
  //   generate: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
  // Production should use AWS KMS instead (not wired yet).
  EVIDENCE_MASTER_KEY: z.string()
    .transform((s) => Buffer.from(s, 'base64'))
    .refine((b) => b.length === 32, 'EVIDENCE_MASTER_KEY must be 32 bytes, base64-encoded'),
  EVIDENCE_MAX_FILE_BYTES: z.coerce.number().int().positive().default(25 * 1024 * 1024),
  EVIDENCE_MAX_PARTY_BYTES: z.coerce.number().int().positive().default(100 * 1024 * 1024),

  // Blob storage for encrypted evidence: local disk in dev, Cloudflare R2 in prod.
  BLOB_STORE: z.enum(['fs', 'r2']).default('fs'),
  BLOB_DIR: z.string().default('.data/blobs'),
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET: z.string().optional(),
}).superRefine((e, ctx) => {
  if (e.BLOB_STORE === 'r2') {
    for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET'] as const) {
      if (!e[k]) ctx.addIssue({ code: 'custom', path: [k], message: `${k} is required when BLOB_STORE=r2` });
    }
  }
});

export type Env = z.infer<typeof Env>;
export const env: Env = Env.parse(process.env);
