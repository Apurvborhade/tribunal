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
}).superRefine((e, ctx) => {
  refineStorage(e, ctx);
  if (e.NODE_ENV === 'production' && e.JUDGE_PROVIDER === 'fake') {
    ctx.addIssue({ code: 'custom', path: ['JUDGE_PROVIDER'], message: 'the fake judge cannot rule in production' });
  }
});

export type JudgeEnv = z.infer<typeof JudgeEnv>;
export const env: JudgeEnv = JudgeEnv.parse(process.env);
