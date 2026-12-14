// Case builder: everything the judges may see for one agreement and round, and nothing else.
//
//   terms (canonical, by the on-chain termsHash)
//   + evidence that is committed on chain, by a party, before the evidence deadline,
//     decrypted and re-hashed (a file that fails either check is excluded, never shown)
//   + for an appeal: the round-1 opinion whose hash the chain recorded, and each party's written
//     appeal statement, if its author committed its hash on chain by the round-2 deadline
//
// The manifest lists exactly those inputs (ids, hashes, sizes, decisions; no content) and is hashed
// canonically. Building the same case twice gives the same manifest hash; every judge run records it.
import { and, asc, eq, inArray } from 'drizzle-orm';
import { ulid } from 'ulid';
import {
  appealStatements, auditLog, cases, chainAgreement, chainAgreementEvent, chainEvidenceCommit, chainRuling, evidence, opinions, terms,
  type Db,
} from '@repo/db';
import { Opinion, canonicalize, hashCanonical, type EvidenceMime, type KeyWrapper } from '@repo/shared';
import { EvidenceIntegrityError, readEncryptedFile, type BlobStore } from '@repo/storage';
import { BudgetMeter, DEFAULT_BUDGET, convertFile, type Budget, type Part, type PartNote } from './convert.js';

export type Party = 'client' | 'provider';

export interface CaseDeps {
  db: Db;
  store: BlobStore;
  keys: KeyWrapper;
  budget?: Budget;
  actor?: string;           // audit-log actor, e.g. 'system:judge'
}

export interface ManifestEvidence {
  evidenceId: string;
  party: Party;
  submittedBy: string;
  kind: string;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  committedTx: string;
  committedAt: number;      // unix seconds, block time of the commit
  parts: PartNote[];
}

export interface CaseManifest {
  version: 1;
  agreementId: string;
  round: 1 | 2;
  termsHash: string;
  client: string;
  provider: string;
  amount: string;           // USDC base units
  deadline: number;         // delivery deadline, unix seconds
  evidenceDeadline: number; // unix seconds: the evidence cutoff applied (round 1's, for an appeal)
  evidence: ManifestEvidence[];
  excluded: { evidenceId: string; party: Party; reason: string }[];
  appellant: string | null;
  priorOpinionHash: string | null;
  appealStatements: { party: Party; role: 'appellant' | 'respondent'; sha256: string; chars: number; committedTx: string; committedAt: number }[];
  appealStatementsExcluded: { party: Party; role: 'appellant' | 'respondent'; sha256: string; reason: string }[];
  budget: Budget;
}

export interface AppealStatement { party: Party; role: 'appellant' | 'respondent'; text: string }

export interface CaseDocument {
  evidenceId: string;
  party: Party;
  kind: string;
  filename: string;
  mime: string;
  parts: Part[];
}

export interface BuiltCase {
  agreementId: bigint;
  round: 1 | 2;
  manifest: CaseManifest;
  manifestHash: `0x${string}`;
  terms: unknown;
  documents: CaseDocument[];
  priorOpinion: Opinion | null;
  appealStatements: AppealStatement[];   // appellant first; empty for round 1
}

/** A case that cannot be judged as it stands. Retrying will not help; an operator must look. */
export class CaseBuildError extends Error {
  constructor(readonly code: 'case_missing' | 'agreement_missing' | 'terms_missing' | 'prior_opinion_missing', message: string) {
    super(message);
  }
}

export async function buildCase(d: CaseDeps, agreementId: bigint, round: 1 | 2): Promise<BuiltCase> {
  const { db } = d;
  const [c] = await db.select().from(cases).where(and(eq(cases.agreementId, agreementId), eq(cases.round, round))).limit(1);
  if (!c) throw new CaseBuildError('case_missing', `no case ${agreementId}/${round}`);

  const [a] = await db.select().from(chainAgreement).where(eq(chainAgreement.id, agreementId)).limit(1);
  if (!a) throw new CaseBuildError('agreement_missing', `agreement ${agreementId} is not indexed`);

  const [t] = await db.select().from(terms).where(eq(terms.hash, a.termsHash.toLowerCase())).limit(1);
  if (!t) throw new CaseBuildError('terms_missing', `terms ${a.termsHash} were never uploaded; nothing to judge against`);
  if (hashCanonical(t.canonical) !== a.termsHash.toLowerCase()) throw new CaseBuildError('terms_missing', `stored terms do not hash to ${a.termsHash}`);

  const client = a.client.toLowerCase();
  const provider = a.provider.toLowerCase();
  const partyOf = (addr: string): Party | null => (addr === client ? 'client' : addr === provider ? 'provider' : null);
  // An appeal reviews the round-1 decision on the same record, so round 2 uses the round-1 cutoff:
  // a file committed after that deadline (but before the ruling) cannot be saved up for the appeal.
  // (The contract also accepts commits while Appealed; those anchor appeal statements, not files.)
  let cutoff = c.evidenceDeadline;
  if (round === 2) {
    const [r1case] = await db.select({ d: cases.evidenceDeadline }).from(cases)
      .where(and(eq(cases.agreementId, agreementId), eq(cases.round, 1))).limit(1);
    if (r1case) cutoff = r1case.d;
  }
  const evidenceDeadline = Math.floor(cutoff.getTime() / 1000);

  // Committed files, each matched to its on-chain commit (earliest one, if a hash was committed twice).
  const rows = await db.select().from(evidence)
    .where(and(eq(evidence.agreementId, agreementId), eq(evidence.status, 'committed')));
  const commits = await db.select().from(chainEvidenceCommit)
    .where(eq(chainEvidenceCommit.agreementId, agreementId))
    .orderBy(asc(chainEvidenceCommit.at), asc(chainEvidenceCommit.id));
  const commitFor = (party: string, hash: string) => commits.find((x) => x.party.toLowerCase() === party && x.hash.toLowerCase() === hash);

  type Candidate = { row: (typeof rows)[number]; party: Party; at: number; tx: string };
  const candidates: Candidate[] = [];
  const excluded: CaseManifest['excluded'] = [];
  for (const row of rows) {
    const party = partyOf(row.submittedBy);
    if (!party) { excluded.push({ evidenceId: row.id, party: 'client', reason: 'submitter is not a party' }); continue; }
    const commit = row.sha256 ? commitFor(row.submittedBy, row.sha256) : undefined;
    if (!commit) { excluded.push({ evidenceId: row.id, party, reason: 'no matching commit on chain' }); continue; }
    if (commit.at > evidenceDeadline) { excluded.push({ evidenceId: row.id, party, reason: 'committed after the evidence deadline' }); continue; }
    candidates.push({ row, party, at: commit.at, tx: commit.tx });
  }
  // Order the judges read in: commit time, then id (ulid, so upload time). Deterministic.
  candidates.sort((x, y) => x.at - y.at || (x.row.id < y.row.id ? -1 : x.row.id > y.row.id ? 1 : 0));

  const meter = new BudgetMeter(d.budget ?? DEFAULT_BUDGET);
  const manifestEvidence: ManifestEvidence[] = [];
  const documents: CaseDocument[] = [];
  const audit: (typeof auditLog.$inferInsert)[] = [];
  for (const k of candidates) {
    let data: Buffer;
    try {
      data = await readEncryptedFile(k.row, d.store, d.keys);
    } catch (e) {
      if (!(e instanceof EvidenceIntegrityError)) throw e;            // storage down etc.: retry the whole build
      excluded.push({ evidenceId: k.row.id, party: k.party, reason: 'failed integrity check' });
      audit.push(auditRow(d, agreementId, k.row.id, round, { ok: false, error: e.message }));
      continue;
    }
    audit.push(auditRow(d, agreementId, k.row.id, round, { ok: true }));
    const { parts, notes } = convertFile(k.row.filename, k.row.mime as EvidenceMime, data, meter);
    manifestEvidence.push({
      evidenceId: k.row.id, party: k.party, submittedBy: k.row.submittedBy, kind: k.row.kind,
      filename: k.row.filename, mime: k.row.mime, size: data.length, sha256: k.row.sha256!,
      committedTx: k.tx, committedAt: k.at, parts: notes,
    });
    documents.push({ evidenceId: k.row.id, party: k.party, kind: k.row.kind, filename: k.row.filename, mime: k.row.mime, parts });
  }
  excluded.sort((x, y) => (x.evidenceId < y.evidenceId ? -1 : 1));

  // Appeal: the round-1 opinion the chain recorded, and who appealed.
  let priorOpinion: Opinion | null = null;
  let priorOpinionHash: string | null = null;
  let appellant: string | null = null;
  if (round === 2) {
    const [r1] = await db.select().from(chainRuling).where(and(eq(chainRuling.agreementId, agreementId), eq(chainRuling.round, 1))).limit(1);
    if (!r1) throw new CaseBuildError('prior_opinion_missing', `appeal of ${agreementId} has no round-1 ruling on chain`);
    priorOpinionHash = r1.reasoningHash.toLowerCase();
    const [o] = await db.select().from(opinions).where(eq(opinions.reasoningHash, priorOpinionHash)).limit(1);
    if (!o || hashCanonical(o.canonical) !== priorOpinionHash) {
      throw new CaseBuildError('prior_opinion_missing', `round-1 opinion ${priorOpinionHash} is not stored or does not verify`);
    }
    priorOpinion = Opinion.parse(JSON.parse(o.canonical));
    const [ev] = await db.select({ actor: chainAgreementEvent.actor }).from(chainAgreementEvent)
      .where(and(eq(chainAgreementEvent.agreementId, agreementId), inArray(chainAgreementEvent.kind, ['Appealed'])))
      .orderBy(asc(chainAgreementEvent.blockNumber), asc(chainAgreementEvent.logIndex)).limit(1);
    appellant = ev?.actor?.toLowerCase() ?? null;
  }

  // Appeal statements: one per party, as they stood when the round-2 window closed, and only if the
  // author committed that exact text's hash on chain by then (like evidence: the chain proves what was
  // submitted and when; an edit after the commit needs a new commit). Unanchored ones are listed, not shown.
  const statements: AppealStatement[] = [];
  const statementNotes: CaseManifest['appealStatements'] = [];
  const statementsExcluded: CaseManifest['appealStatementsExcluded'] = [];
  if (round === 2) {
    const rows = await db.select().from(appealStatements)
      .where(and(eq(appealStatements.agreementId, agreementId), eq(appealStatements.round, 2)));
    const r2Deadline = Math.floor(c.evidenceDeadline.getTime() / 1000);
    const usable = rows
      .filter((r) => partyOf(r.party) && r.updatedAt.getTime() <= c.evidenceDeadline.getTime())
      .map((r) => ({ r, party: partyOf(r.party)!, role: (r.party === appellant ? 'appellant' : 'respondent') as AppealStatement['role'] }))
      .sort((x, y) => (x.role === y.role ? 0 : x.role === 'appellant' ? -1 : 1));
    for (const u of usable) {
      const commit = commitFor(u.r.party, u.r.sha256.toLowerCase());
      if (!commit || commit.at > r2Deadline) {
        statementsExcluded.push({ party: u.party, role: u.role, sha256: u.r.sha256,
          reason: commit ? 'committed after the appeal deadline' : 'not committed on chain' });
        continue;
      }
      statements.push({ party: u.party, role: u.role, text: u.r.text });
      statementNotes.push({ party: u.party, role: u.role, sha256: u.r.sha256, chars: u.r.text.length, committedTx: commit.tx, committedAt: commit.at });
    }
  }

  const manifest: CaseManifest = {
    version: 1,
    agreementId: agreementId.toString(),
    round,
    termsHash: a.termsHash.toLowerCase(),
    client,
    provider,
    amount: a.amount.toString(),
    deadline: a.deadline,
    evidenceDeadline,
    evidence: manifestEvidence,
    excluded,
    appellant,
    priorOpinionHash,
    appealStatements: statementNotes,
    appealStatementsExcluded: statementsExcluded,
    budget: meter.b,
  };
  if (audit.length) await db.insert(auditLog).values(audit);

  return {
    agreementId, round, manifest,
    manifestHash: hashCanonical(canonicalize(manifest)),
    terms: JSON.parse(t.canonical),
    documents, priorOpinion, appealStatements: statements,
  };
}

function auditRow(d: CaseDeps, agreementId: bigint, evidenceId: string, round: number, details: Record<string, unknown>) {
  return {
    id: ulid(), actor: d.actor ?? 'system:judge', action: 'evidence.judge_read',
    agreementId, evidenceId, details: { round, ...details },
  } satisfies typeof auditLog.$inferInsert;
}
