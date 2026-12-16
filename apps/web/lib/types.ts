// What the API returns. Kept by hand next to the screens; apps/api/openapi.json is the full contract.
export type Role = 'client' | 'provider';
export type State = 'Funded' | 'Delivered' | 'Disputed' | 'Ruled' | 'Appealed' | 'Resolved';

export interface TermsDoc {
  title: string;
  description: string;
  deliverables?: string[];
  acceptanceCriteria?: string;
  parties?: { client?: string; provider?: string };
}

export interface Summary {
  id: string;
  role: Role;
  client: string;
  provider: string;
  amount: string;
  deadline: number;
  termsHash: string;
  title: string | null;
  state: State;
  stateAt: number;
  clientPct: number | null;
  settleReason: string | null;
  toClient: string | null;
  toProvider: string | null;
  createdTx: string;
}

export interface EvidenceItem {
  id: string;
  filename: string;
  submittedBy: string;
  mine: boolean;
  kind: string;
  mime: string;
  size: number;
  sha256: string;
  status: string;
  committedTx: string | null;
  stale: boolean;
  createdAt: string;
}

export interface TimelineItem { kind: string; actor: string | null; data: unknown; at: number; tx: string }

export interface Agreement extends Summary {
  terms: TermsDoc | null;
  rulings: { round: number; clientPct: number; reasoningHash: string; at: number; tx: string; hasOpinion: boolean }[];
  evidence: EvidenceItem[];
  timeline: TimelineItem[];
}

export type Stage = 'collecting_evidence' | 'deliberating' | 'submitting_ruling' | 'ruled' | 'under_review' | 'closed';

export interface CaseRound {
  round: number;
  stage: Stage;
  openedAt: string;
  evidenceDeadline: string;
  ready: { client: boolean; provider: boolean };
  expectedRulingBy: string | null;
  rulingDeadline: string;
  ifNoRuling: 'split_50_50' | 'round_1_split_stands';
  ruling: { clientPct: number; tx: string; at: string } | null;
}

export interface Case { agreementId: string; state: State; appealWindowClosesAt: string | null; rounds: CaseRound[] }

export interface OfferListItem {
  id: string;
  role: Role;
  title: string | null;
  status: 'open' | 'funded' | 'expired' | 'cancelled';
  provider: string;
  client: string;
  amount: string;
  deadline: number;
  termsHash: string;
  expiresAt: string;
  createdAt: string;
  agreementId: string | null;
}

export interface Offer extends Omit<OfferListItem, 'role' | 'title'> {
  nonce: string;
  signature: string;
  terms: TermsDoc;
}

export interface PublicConfig {
  chainId: number;
  siweDomain: string;
  csrfHeader: string;
  contracts: { vault: `0x${string}`; usdc: `0x${string}`; verdictExecutor: string; appealCourt: string };
  usdcDecimals: number;
  feeBps: number;
  paused: boolean;
  caps: { offerMax: string; remainingCapacity: string };
  windows: { reviewSeconds: number; appealSeconds: number; deadlineGraceSeconds: number };
  evidence: { maxFileBytes: number; maxPartyBytes: number; mimeTypes: string[] };
}

export interface OpinionResponse {
  round: number;
  clientPct: number;
  rulingTx: string;
  ruledAt: number;
  reasoningHash: string;
  opinion: {
    summary: string;
    reasoning: string;
    findings: { issue: string; finding: string; evidence?: string[] }[];
    evidenceConsidered: { evidenceId: string }[];
  };
}
