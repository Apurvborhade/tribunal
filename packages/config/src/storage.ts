// Evidence storage settings, shared by every process that reads or writes evidence (API, judge).
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// packages/config/src -> repo root. A relative BLOB_DIR is taken from here, so the API and the judge
// (which run from different folders) read the same files.
export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export const StorageEnv = z.object({
  // 32 random bytes, base64. Wraps every per-file data key. TODO(prod): KMS instead.
  EVIDENCE_MASTER_KEY: z.string()
    .transform((s) => Buffer.from(s, 'base64'))
    .refine((b) => b.length === 32, 'EVIDENCE_MASTER_KEY must be 32 bytes, base64-encoded'),

  // Blob storage for encrypted evidence: local disk in dev, Cloudflare R2 in prod.
  BLOB_STORE: z.enum(['fs', 'r2']).default('fs'),
  BLOB_DIR: z.string().default('.data/blobs').transform((d) => (isAbsolute(d) ? d : resolve(REPO_ROOT, d))),
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET: z.string().optional(),
});

type StorageFields = z.infer<typeof StorageEnv>;
export function refineStorage(e: Pick<StorageFields, 'BLOB_STORE' | 'R2_ACCOUNT_ID' | 'R2_ACCESS_KEY_ID' | 'R2_SECRET_ACCESS_KEY' | 'R2_BUCKET'>, ctx: z.RefinementCtx) {
  if (e.BLOB_STORE === 'r2') {
    for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET'] as const) {
      if (!e[k]) ctx.addIssue({ code: 'custom', path: [k], message: `${k} is required when BLOB_STORE=r2` });
    }
  }
}
