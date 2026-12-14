// Worker settings: change feed, verdict signer, relayer, keeper and ops.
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

  // Relayer: sends queued transactions (verdicts, settlements) from one gas account. Off without a key.
  // This key only pays gas; it cannot rule. Keep it funded with a little ETH and nothing else.
  RELAYER_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'must be a 0x 32-byte hex key').optional(),
  RELAYER_CONFIRMATIONS: z.coerce.number().int().nonnegative().default(3),
  RELAYER_POLL_MS: z.coerce.number().int().positive().default(2000),
  RELAYER_REBROADCAST_MS: z.coerce.number().int().nonnegative().default(30_000),
  // Keeper: queues settlements whose time windows have passed (needs the relayer to send them).
  KEEPER: z.enum(['on', 'off']).default('on'),
  KEEPER_POLL_MS: z.coerce.number().int().positive().default(15_000),

  // Ops: alert rules every OPS_POLL_MS (alerts are logged, and POSTed to ALERT_WEBHOOK_URL if set).
  // OPS_PORT serves GET /metrics (Prometheus) and GET /health on OPS_HOST; keep it off the internet.
  OPS: z.enum(['on', 'off']).default('on'),
  OPS_POLL_MS: z.coerce.number().int().positive().default(60_000),
  OPS_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  OPS_HOST: z.string().default('127.0.0.1'),
  ALERT_WEBHOOK_URL: z.url().optional(),
  ALERT_REPEAT_HOURS: z.coerce.number().positive().default(6),
  ALERT_CASE_AGE_HOURS: z.coerce.number().positive().default(168),     // 7 days: half the contract's 14
  ALERT_JUDGING_MINUTES: z.coerce.number().positive().default(60),
  ALERT_RELAYER_MIN_WEI: z.coerce.bigint().nonnegative().default(10_000_000_000_000_000n),   // 0.01 ETH
}).superRefine((e, ctx) => {
  if (e.RELAYER_KEY && !e.VERDICT_EXECUTOR_ADDRESS) {
    ctx.addIssue({ code: 'custom', path: ['VERDICT_EXECUTOR_ADDRESS'], message: 'required when RELAYER_KEY is set' });
  }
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
