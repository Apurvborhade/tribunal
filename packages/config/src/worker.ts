// Worker settings: change feed and verdict signer (relayer outbox later).
import { z } from "zod";
import { Address, BaseEnv } from './base.js';

const WorkerEnv = BaseEnv.extend({
  FEED_POLL_MS: z.coerce.number().int().positive().default(1000),
  FEED_BATCH: z.coerce.number().int().positive().max(5000).default(500),
  // Only act on events this many blocks deep, so a small reorg cannot leave app state
  // pointing at an event that no longer exists. Base reorgs are rare and shallow.
  FEED_CONFIRMATIONS: z.coerce.number().int().nonnegative().default(3),
  // How long both parties get to upload and commit evidence after a dispute (or appeal) opens,
  // unless both say they are ready sooner. Must stay well inside the contract's 14-day VERDICT_TIMEOUT.
  EVIDENCE_WINDOW_HOURS: z.coerce.number().positive().max(24 * 7).default(72),

  // Verdict signer: signs a Verdict for each stored opinion and queues it for the relayer.
  // off: no signing (default). local: a private key here (development only). kms: an AWS KMS
  // ECC_SECG_P256K1 key; credentials and region come from the usual AWS environment.
  VERDICT_SIGNER: z.enum(['off', 'local', 'kms']).default('off'),
  VERDICT_SIGNER_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'must be a 0x 32-byte hex key').optional(),
  VERDICT_KMS_KEY_ID: z.string().min(1).optional(),
  VERDICT_EXECUTOR_ADDRESS: Address.optional(),
  // How long a signed verdict stays valid on chain. Short enough that a stale one dies quickly.
  VERDICT_TTL_HOURS: z.coerce.number().positive().max(24 * 7).default(24),
  VERDICT_POLL_MS: z.coerce.number().int().positive().default(2000),
}).superRefine((e, ctx) => {
  const need = (k: keyof typeof e, why: string) => { if (!e[k]) ctx.addIssue({ code: 'custom', path: [k], message: why }); };
  if (e.VERDICT_SIGNER !== 'off') need('VERDICT_EXECUTOR_ADDRESS', 'required when VERDICT_SIGNER is on');
  if (e.VERDICT_SIGNER === 'local') need('VERDICT_SIGNER_KEY', 'required for VERDICT_SIGNER=local');
  if (e.VERDICT_SIGNER === 'kms') need('VERDICT_KMS_KEY_ID', 'required for VERDICT_SIGNER=kms');
  if (e.VERDICT_SIGNER === 'local' && e.NODE_ENV === 'production') {
    ctx.addIssue({ code: 'custom', path: ['VERDICT_SIGNER'], message: 'a local key cannot sign verdicts in production; use kms' });
  }
});

export type WorkerEnv = z.infer<typeof WorkerEnv>;
export const env: WorkerEnv = WorkerEnv.parse(process.env);
