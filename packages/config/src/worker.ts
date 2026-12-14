// Worker settings (change feed now; relayer outbox and judges later).
import { z } from "zod";
import { BaseEnv } from './base.js';

const WorkerEnv = BaseEnv.extend({
  FEED_POLL_MS: z.coerce.number().int().positive().default(1000),
  FEED_BATCH: z.coerce.number().int().positive().max(5000).default(500),
  // Only act on events this many blocks deep, so a small reorg cannot leave app state
  // pointing at an event that no longer exists. Base reorgs are rare and shallow.
  FEED_CONFIRMATIONS: z.coerce.number().int().nonnegative().default(3),
});

export type WorkerEnv = z.infer<typeof WorkerEnv>;
export const env: WorkerEnv = WorkerEnv.parse(process.env);
