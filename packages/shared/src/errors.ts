// Every API error is { error: ErrorCode, message, details? }.
// The frontend switches on `error`, never on `message`.
export const ErrorCode = {
  // generic
  bad_request: 'bad_request',
  validation_failed: 'validation_failed',
  not_found: 'not_found',
  internal: 'internal',
  rate_limited: 'rate_limited',

  // auth
  unauthenticated: 'unauthenticated',     // no / expired / revoked session
  forbidden: 'forbidden',                 // logged in, but not allowed (e.g. not a party)
  csrf_failed: 'csrf_failed',             // missing or wrong x-tribunal-csrf header
  invalid_siwe_message: 'invalid_siwe_message',
  siwe_domain_mismatch: 'siwe_domain_mismatch',
  siwe_chain_mismatch: 'siwe_chain_mismatch',
  siwe_expired: 'siwe_expired',
  nonce_invalid: 'nonce_invalid',         // unknown, used, expired, or issued for another address
  bad_signature: 'bad_signature',

  // terms
  invalid_terms: 'invalid_terms',         // not canonicalisable (floats, wrong shape...)
  terms_too_large: 'terms_too_large',
  terms_not_found: 'terms_not_found',

  // offers
  offer_invalid: 'offer_invalid',         // amount / deadline / client out of range
  offer_conflict: 'offer_conflict',       // (provider, nonce) already used
  offer_not_found: 'offer_not_found',
  offer_not_open: 'offer_not_open',       // cancel: already funded, cancelled or expired
  wallet_not_deployed: 'wallet_not_deployed', // smart wallet signed before it exists on chain (ERC-6492)
  vault_paused: 'vault_paused',           // the owner paused new agreements

  // evidence
  evidence_not_found: 'evidence_not_found',
  evidence_window_closed: 'evidence_window_closed',   // agreement not in Delivered / Disputed / Appealed
  evidence_quota_exceeded: 'evidence_quota_exceeded', // per-party total for this agreement
  evidence_rejected: 'evidence_rejected',             // wrong type, bad content, size mismatch
  evidence_not_pending: 'evidence_not_pending',       // already uploaded / uploading / rejected
  upload_expired: 'upload_expired',
  hash_mismatch: 'hash_mismatch',

  // opinions
  opinion_not_found: 'opinion_not_found',             // no ruling on chain for that round yet
  appeal_not_open: 'appeal_not_open',                 // no appeal, or its statement window has closed
  case_not_found: 'case_not_found',                   // no dispute has been opened
  evidence_window_not_open: 'evidence_window_not_open', // ready: the window for this round is closed
  opinion_unavailable: 'opinion_unavailable',         // ruling exists but its text is missing or fails verification
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface ApiError {
  error: ErrorCode;
  message: string;
  details?: unknown;
}

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}
