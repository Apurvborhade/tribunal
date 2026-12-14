// The ONE place the off-chain world defines what the EscrowVault verifies.
// Must match src/EscrowVault.sol:
//   EIP712("EscrowVault", "1")
//   ACCEPT_TYPEHASH = keccak256("Accept(address client,address provider,uint128 amount,uint48 deadline,bytes32 termsHash,uint256 nonce)")
// ts/vectors/accept.json + test/GoldenVectors.t.sol prove both sides agree.
import type { Address, Hex } from 'viem';

export const ESCROW_VAULT_EIP712_NAME = 'EscrowVault';
export const ESCROW_VAULT_EIP712_VERSION = '1';

export function acceptDomain(chainId: number, vault: Address) {
  return {
    name: ESCROW_VAULT_EIP712_NAME,
    version: ESCROW_VAULT_EIP712_VERSION,
    chainId,
    verifyingContract: vault,
  } as const;
}

export const acceptTypes = {
  Accept: [
    { name: 'client', type: 'address' },
    { name: 'provider', type: 'address' },
    { name: 'amount', type: 'uint128' },
    { name: 'deadline', type: 'uint48' },
    { name: 'termsHash', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;

export interface AcceptMessage {
  client: Address;
  provider: Address;
  amount: bigint;      // USDC base units
  deadline: number;    // unix seconds
  termsHash: Hex;
  nonce: bigint;
}

export const UINT128_MAX = (1n << 128n) - 1n;
export const UINT48_MAX = 2 ** 48 - 1;

// ---------------------------------------------------------------- verdicts
// Must match src/VerdictExecutor.sol:
//   EIP712("TribunalVerdict", "1")
//   VERDICT_TYPEHASH = keccak256("Verdict(uint256 agreementId,uint8 round,uint8 clientPct,bytes32 reasoningHash,uint48 validUntil)")
// Signed by the verdict signer key (Phase 3); anyone may relay it to submitVerdict.

export const VERDICT_EIP712_NAME = 'TribunalVerdict';
export const VERDICT_EIP712_VERSION = '1';

export function verdictDomain(chainId: number, executor: Address) {
  return { name: VERDICT_EIP712_NAME, version: VERDICT_EIP712_VERSION, chainId, verifyingContract: executor } as const;
}

export const verdictTypes = {
  Verdict: [
    { name: 'agreementId', type: 'uint256' },
    { name: 'round', type: 'uint8' },
    { name: 'clientPct', type: 'uint8' },
    { name: 'reasoningHash', type: 'bytes32' },
    { name: 'validUntil', type: 'uint48' },
  ],
} as const;

export interface VerdictMessage {
  agreementId: bigint;
  round: number;        // 1 or 2
  clientPct: number;    // 0..100
  reasoningHash: Hex;   // keccak256 of the canonical opinion JSON
  validUntil: number;   // unix seconds
}
