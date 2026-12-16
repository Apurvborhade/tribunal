import { parseAbi } from 'viem';

export const vaultAbi = parseAbi([
  'function createAgreement(address provider,uint128 amount,uint48 deadline,bytes32 termsHash,uint256 nonce,bytes providerSig) returns (uint256)',
  'function cancelNonce(uint256 nonce)',
  'function markDelivered(uint256 id)',
  'function release(uint256 id)',
  'function claimAfterReview(uint256 id)',
  'function refundUndelivered(uint256 id)',
  'function openDispute(uint256 id)',
  'function commitEvidence(uint256 id, bytes32 hash)',
  'function settleRuling(uint256 id)',
  'function timeoutSplit(uint256 id)',
  'function withdrawClaimable()',
  'function claimable(address) view returns (uint256)',
  'event AgreementCreated(uint256 indexed id, address indexed client, address indexed provider, uint128 amount, uint48 deadline, bytes32 termsHash, uint256 nonce)',
  'error BadState(uint8 actual)', 'error NotClient()', 'error NotProvider()', 'error NotParty()', 'error TooEarly()', 'error TooLate()',
  'error BadParams()', 'error CapExceeded()', 'error BadSignature()', 'error NothingToClaim()', 'error EnforcedPause()',
]);

export const usdcAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
]);
