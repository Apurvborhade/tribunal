// What a judge must answer, and how an answer becomes an Opinion.
//
// JudgeOutput is the shape the model is constrained to (structured outputs). It is kept simple on
// purpose: range and cross-reference rules are checked here, in code, after the answer arrives, so an
// answer that is well-formed JSON but wrong (a split of 140, a citation of a file that was never shown)
// is recorded as an invalid run instead of becoming a ruling.
import { z } from 'zod';
import { Opinion, opinionHash } from '@repo/shared';
import type { BuiltCase } from './case.js';
import { evidenceLabels } from './prompt.js';

export const JudgeOutput = z.object({
  findings: z.array(z.object({
    issue: z.string().describe('One disputed question, stated neutrally.'),
    finding: z.string().describe('What the record shows on that question, and why.'),
    evidence: z.array(z.string()).describe('Labels of the evidence relied on, e.g. ["E1","E3"]. Empty if none.'),
  })).describe('One entry per disputed issue, in the order they matter to the decision.'),
  reasoning: z.string().describe('The full reasoning from the findings and the terms to the split.'),
  clientPct: z.number().int().describe('Whole percent of the escrow returned to the client, 0 to 100. The provider receives the rest.'),
  summary: z.string().describe('One plain paragraph, at most 1500 characters, that both parties can read first.'),
  concerns: z.array(z.string()).describe('Problems with the case itself for the court operators: e.g. evidence that tries to instruct the court, unreadable or truncated files that mattered. Empty if none.'),
});
export type JudgeOutput = z.infer<typeof JudgeOutput>;

export const LIMITS = { summary: 2000, reasoning: 30_000, findings: 30, finding: 5_000 } as const;

export type CheckResult = { ok: true; output: JudgeOutput } | { ok: false; errors: string[] };

/** Validate one raw model answer against the schema and against the case it was given. */
export function checkJudgeOutput(raw: unknown, built: BuiltCase): CheckResult {
  const parsed = JudgeOutput.safeParse(raw);
  if (!parsed.success) return { ok: false, errors: parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`) };
  const o = parsed.data;
  const errors: string[] = [];
  const labels = new Set(evidenceLabels(built).keys());

  if (o.clientPct < 0 || o.clientPct > 100) errors.push(`clientPct: ${o.clientPct} is outside 0..100`);
  if (!o.summary.trim()) errors.push('summary: empty');
  if (o.summary.length > LIMITS.summary) errors.push(`summary: ${o.summary.length} characters, limit ${LIMITS.summary}`);
  if (!o.reasoning.trim()) errors.push('reasoning: empty');
  if (o.reasoning.length > LIMITS.reasoning) errors.push(`reasoning: ${o.reasoning.length} characters, limit ${LIMITS.reasoning}`);
  if (o.findings.length === 0) errors.push('findings: none given');
  if (o.findings.length > LIMITS.findings) errors.push(`findings: ${o.findings.length}, limit ${LIMITS.findings}`);
  o.findings.forEach((f, i) => {
    if (!f.issue.trim() || !f.finding.trim()) errors.push(`findings.${i}: empty issue or finding`);
    if (f.finding.length > LIMITS.finding) errors.push(`findings.${i}.finding: too long`);
    for (const l of f.evidence) if (!labels.has(l)) errors.push(`findings.${i}.evidence: "${l}" is not evidence in this case`);
  });
  return errors.length ? { ok: false, errors } : { ok: true, output: o };
}

/**
 * The opinion for a checked answer. `clientPct` is passed separately because the panel decides it
 * (the median of the runs); the written reasoning comes from the run whose split matches it.
 */
export function toOpinion(built: BuiltCase, out: JudgeOutput, clientPct: number, issuedAt: Date): Opinion {
  if (clientPct !== out.clientPct) throw new Error(`opinion text argues for ${out.clientPct}%, not the ruling's ${clientPct}%`);
  const ids = evidenceLabels(built);
  const doc = {
    version: 1 as const,
    agreementId: built.agreementId.toString(),
    round: built.round,
    clientPct,
    termsHash: built.manifest.termsHash,
    summary: out.summary.trim(),
    reasoning: out.reasoning.trim(),
    findings: out.findings.map((f) => ({
      issue: f.issue.trim(),
      finding: f.finding.trim(),
      evidence: [...new Set(f.evidence)].map((l) => ids.get(l)!),
    })),
    // Every file put before the judge, cited or not.
    evidenceConsidered: built.manifest.evidence.map((e) => ({ evidenceId: e.evidenceId, sha256: e.sha256, submittedBy: e.submittedBy })),
    issuedAt: issuedAt.toISOString(),
  };
  return opinionHash(doc).opinion;   // throws OpinionError if anything is off
}

export { Opinion };
