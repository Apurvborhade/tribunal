// The written opinion behind a ruling. Phase 3 judges produce it; the API serves it.
//
// reasoningHash (on chain, in RulingRecorded and in the signed Verdict) = keccak256(canonical JSON of this document),
// using the same canonicalisation as terms. The document names its agreement, round and split,
// so one opinion cannot be passed off as the reasoning for another ruling.
import { z } from 'zod';
import { canonicalize, hashCanonical } from './terms.js';

const Hex32 = z.string().regex(/^0x[0-9a-f]{64}$/, 'lowercase 0x + 64 hex');
const Addr = z.string().regex(/^0x[0-9a-f]{40}$/, 'lowercase 0x address');

export const Opinion = z.looseObject({            // loose: later fields are kept (and hashed)
  version: z.literal(1),
  agreementId: z.string().regex(/^\d+$/),
  round: z.union([z.literal(1), z.literal(2)]),   // 1 = first ruling, 2 = appeal
  clientPct: z.number().int().min(0).max(100),    // share of the escrow returned to the client
  termsHash: Hex32,
  summary: z.string().min(1).max(2000),           // a paragraph both parties can read first
  reasoning: z.string().min(1),                   // the full written reasoning
  findings: z.array(z.object({
    issue: z.string().min(1),
    finding: z.string().min(1),
    evidence: z.array(z.string()).optional(),     // evidence ids the finding relies on
  })).default([]),
  // Exactly which committed files were read. A file not on chain is not evidence.
  evidenceConsidered: z.array(z.object({ evidenceId: z.string(), sha256: Hex32, submittedBy: Addr })),
  issuedAt: z.string().datetime(),
});
export type Opinion = z.infer<typeof Opinion>;

export class OpinionError extends Error {}

/** Validate + canonicalise + hash. Throws OpinionError if the document is malformed. */
export function opinionHash(doc: unknown): { opinion: Opinion; canonical: string; hash: `0x${string}` } {
  const parsed = Opinion.safeParse(doc);
  if (!parsed.success) throw new OpinionError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  const canonical = canonicalize(parsed.data);
  return { opinion: parsed.data, canonical, hash: hashCanonical(canonical) };
}
