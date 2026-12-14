// Judge service settings: reads committed evidence (so it needs the storage settings and master key),
// runs the panel, stores opinions. Signer settings are added in a later step.
import { z } from 'zod';
import { BaseEnv } from './base.js';
import { StorageEnv, refineStorage } from './storage.js';

const JudgeEnv = BaseEnv.extend({
  ...StorageEnv.shape,
  JUDGE_POLL_MS: z.coerce.number().int().positive().default(5000),

  // Which model decides. 'fake' is deterministic and offline (tests, local dev); refused in production.
  // 'anthropic' reads its credentials the SDK's usual way: ANTHROPIC_API_KEY, or an `ant auth login` profile.
  JUDGE_PROVIDER: z.enum(['anthropic', 'fake']).default('fake'),
  JUDGE_MODEL: z.string().min(1).default('claude-opus-5-5'),
  JUDGE_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('high'),
  JUDGE_MAX_TOKENS: z.coerce.number().int().min(4096).max(128_000).default(64_000),
  JUDGE_TIMEOUT_MS: z.coerce.number().int().positive().default(15 * 60_000),
  // On a safety-classifier refusal, let the API re-run the request on a fallback model it picks.
  // The run records which model actually answered.
  JUDGE_FALLBACK: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),

  // Panel: odd sizes, so the median is one of the panel's own splits.
  JUDGE_PANEL_SIZE: z.coerce.number().int().min(1).max(9).default(3),
  JUDGE_APPEAL_PANEL_SIZE: z.coerce.number().int().min(1).max(9).default(5),
  // Splits further apart than this (max - min, percentage points) go to a person instead of the median.
  JUDGE_REVIEW_SPREAD: z.coerce.number().int().min(0).max(100).default(50),

  // Work loop. A judge holds a lease on the case it is deciding and renews it while the panel runs.
  JUDGE_WORKER_ID: z.string().min(1).optional(),
  JUDGE_LEASE_MS: z.coerce.number().int().min(10_000).default(10 * 60_000),
  JUDGE_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(3),
  JUDGE_RETRY_BASE_MS: z.coerce.number().int().min(0).default(5 * 60_000),   // doubled each attempt
}).superRefine((e, ctx) => {
  for (const k of ['JUDGE_PANEL_SIZE', 'JUDGE_APPEAL_PANEL_SIZE'] as const) {
    if (e[k] % 2 !== 1) ctx.addIssue({ code: 'custom', path: [k], message: 'must be odd' });
  }
  refineStorage(e, ctx);
  if (e.NODE_ENV === 'production' && e.JUDGE_PROVIDER === 'fake') {
    ctx.addIssue({ code: 'custom', path: ['JUDGE_PROVIDER'], message: 'the fake judge cannot rule in production' });
  }
});

export type JudgeEnv = z.infer<typeof JudgeEnv>;
export const env: JudgeEnv = JudgeEnv.parse(process.env);
