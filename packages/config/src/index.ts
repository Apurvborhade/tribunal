import { z } from "zod";

const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x address');

const Env = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  API_PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.string().url(),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  // chain
  CHAIN_ID: z.coerce.number().int().default(84532),            // Base Sepolia
  RPC_URL: z.string().url().default('https://sepolia.base.org'),
  ESCROW_VAULT_ADDRESS: Address,                                // EIP-712 verifyingContract for offers

  // Sign-In With Ethereum: the message's `domain` must equal SIWE_DOMAIN,
  // and the browser origin allowed to call the API with cookies is WEB_ORIGIN.
  SIWE_DOMAIN: z.string().default('localhost:3000'),
  WEB_ORIGIN: z.string().url().default('http://localhost:3000'),

  SESSION_TTL_DAYS: z.coerce.number().int().positive().default(7),

  // Offers. Should mirror the vault's maxEscrow (USDC base units, 6 decimals): 5e6 = 5 USDC.
  OFFER_MAX_AMOUNT: z.string().regex(/^\d+$/).default('5000000').transform(BigInt),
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
