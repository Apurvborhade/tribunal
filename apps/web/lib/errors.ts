import { BaseError, ContractFunctionRevertedError, UserRejectedRequestError } from 'viem';
import { ApiFailure } from './api';

const API: Record<string, string> = {
  offline: 'Can’t reach Tribunal. Check your connection and try again.',
  unauthenticated: 'You’ve been signed out. Sign in and try again.',
  csrf_failed: 'Your sign-in is out of date. Reload the page and try again.',
  nonce_invalid: 'That sign-in request expired. Try again.',
  siwe_expired: 'That sign-in request expired. Try again.',
  siwe_domain_mismatch: 'This web address isn’t the one Tribunal is set up for, so sign-in is blocked.',
  siwe_chain_mismatch: 'This app and the server are set to different networks.',
  bad_signature: 'The signature doesn’t match your wallet. Check you’re using the same account you signed in with.',
  terms_too_large: 'The terms are too long. Shorten them and try again.',
  vault_paused: 'New agreements are paused right now. Try again later.',
  wallet_not_deployed: 'Your wallet isn’t set up on this network yet. Make any transaction with it, then try again.',
  offer_not_open: 'This offer is no longer open.',
  evidence_window_closed: 'The time to add files has ended.',
  evidence_window_not_open: 'The time to add evidence has ended.',
  evidence_quota_exceeded: 'You’ve reached the limit for files on this agreement.',
  upload_expired: 'The upload took too long. Try again.',
  hash_mismatch: 'The file was damaged on the way. Upload it again.',
  opinion_unavailable: 'The written ruling can’t be shown right now. The split on the contract still stands.',
  rate_limited: 'Too many requests. Wait a minute and try again.',
  forbidden: 'Only the client and the provider can see this agreement.',
  internal: 'Something went wrong on our side. Try again in a minute.',
};
const REVERT: Record<string, string> = {
  BadState: 'This agreement has already moved on. Reload the page to see where it is now.',
  TooEarly: 'It’s too early for this. Check the date shown above.',
  TooLate: 'The time for this has passed.',
  NotClient: 'Only the client can do this. Check which account your wallet is using.',
  NotProvider: 'Only the provider can do this. Check which account your wallet is using.',
  NotParty: 'Your wallet is using an account that isn’t part of this agreement.',
  CapExceeded: 'Tribunal is holding as much money as it can right now. Try a smaller amount, or try later.',
  BadSignature: 'The provider’s signature isn’t valid for this offer. Ask them to send a new one.',
  BadParams: 'This offer has expired, or was already used or cancelled.',
  EnforcedPause: 'New agreements and deliveries are paused right now. Try again later.',
  NothingToClaim: 'There is nothing left to collect.',
};

/** What went wrong and what to do, in plain words. */
export function friendly(e: unknown): string {
  if (e instanceof ApiFailure) {
    // These carry a specific reason worth showing, such as which file type was refused.
    if (e.code === 'evidence_rejected' || e.code === 'offer_invalid') return `${e.message.charAt(0).toUpperCase()}${e.message.slice(1)}.`.replace(/\.\.$/, '.');
    return API[e.code] ?? e.message;
  }
  if (e instanceof BaseError) {
    if (e.walk((x) => x instanceof UserRejectedRequestError || (x as { code?: number }).code === 4001)) return 'You cancelled this in your wallet. Nothing was sent.';
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (r) return REVERT[r.data?.errorName ?? ''] ?? 'The contract refused this. Reload the page and try again.';
    if (/insufficient funds|exceeds the balance/i.test(e.message)) return 'Your wallet doesn’t have enough ETH to pay the network fee.';
    if (/not supported|unsupported chain/i.test(e.message)) return 'Your wallet doesn’t support this network. Try a different wallet.';
    console.error(e);   // the details help us, not the person reading the page
    return 'The Base network isn’t answering. Try again in a minute.';
  }
  if ((e as { code?: number })?.code === 4001) return 'You cancelled this in your wallet. Nothing was sent.';
  return e instanceof Error && e.message ? e.message : 'Something went wrong. Try again.';
}
