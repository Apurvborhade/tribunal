// Judge service settings: reads committed evidence (so it needs the storage settings and master key),
// runs the panel, stores opinions. Model and signer settings are added in later steps.
import { z } from 'zod';
import { BaseEnv } from './base.js';
import { StorageEnv, refineStorage } from './storage.js';

const JudgeEnv = BaseEnv.extend({
  ...StorageEnv.shape,
  JUDGE_POLL_MS: z.coerce.number().int().positive().default(5000),
}).superRefine(refineStorage);

export type JudgeEnv = z.infer<typeof JudgeEnv>;
export const env: JudgeEnv = JudgeEnv.parse(process.env);
