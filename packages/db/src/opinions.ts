// The one way to write an opinion: validate, canonicalise, hash, insert. Returns the reasoningHash
// to put in the signed Verdict. Idempotent: storing the same document twice returns the same hash.
import { opinionHash } from '@repo/shared';
import { opinions } from './schema/app.js';
import type { Db } from './index.js';

export async function storeOpinion(db: Db, doc: unknown, createdBy: string): Promise<`0x${string}`> {
  const { opinion, canonical, hash } = opinionHash(doc);
  await db.insert(opinions).values({
    reasoningHash: hash,
    agreementId: BigInt(opinion.agreementId),
    round: opinion.round,
    clientPct: opinion.clientPct,
    canonical,
    createdBy,
  }).onConflictDoNothing();
  return hash;
}
