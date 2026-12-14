// The verdict signer: the one key the VerdictExecutor trusts. Whatever it signs becomes a ruling.
//
// Two implementations behind one interface:
//   LocalVerdictSigner  a private key in the environment. Development and tests only.
//   KmsVerdictSigner    an AWS KMS key (ECC_SECG_P256K1, SIGN_VERIFY). The key never leaves KMS;
//                       this process can ask for signatures, and the IAM policy decides who else can.
//
// KMS returns a DER-encoded (r, s) with no recovery id, and s may be in the upper half of the curve.
// OpenZeppelin's ECDSA.recover (used by the executor) rejects upper-half s, so s is normalised to
// n - s, and the recovery id is found by trying both and matching the key's address.
// Every signature is checked by recovering it before it is returned.
import { GetPublicKeyCommand, KMSClient, SignCommand } from '@aws-sdk/client-kms';
import {
  getAddress, hashTypedData, keccak256, recoverAddress, recoverTypedDataAddress, serializeSignature, toHex,
  type Address, type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { verdictDomain, verdictTypes, type VerdictMessage } from '@repo/contracts';

export interface VerdictContext { chainId: number; executor: Address }

export interface VerdictSigner {
  readonly kind: 'local' | 'kms';
  address(): Promise<Address>;
  signVerdict(ctx: VerdictContext, v: VerdictMessage): Promise<Hex>;
}

export class SignerError extends Error {}

const typed = (ctx: VerdictContext, v: VerdictMessage) => ({
  domain: verdictDomain(ctx.chainId, ctx.executor), types: verdictTypes, primaryType: 'Verdict' as const, message: v,
});

/** Recover the signer of a verdict signature (what the executor will do). */
export function recoverVerdictSigner(ctx: VerdictContext, v: VerdictMessage, signature: Hex): Promise<Address> {
  return recoverTypedDataAddress({ ...typed(ctx, v), signature });
}

async function selfCheck(s: VerdictSigner, ctx: VerdictContext, v: VerdictMessage, sig: Hex): Promise<Hex> {
  const [got, want] = await Promise.all([recoverVerdictSigner(ctx, v, sig), s.address()]);
  if (got !== want) throw new SignerError(`signature recovers to ${got}, expected ${want}`);
  return sig;
}

export class LocalVerdictSigner implements VerdictSigner {
  readonly kind = 'local' as const;
  private readonly account;
  constructor(privateKey: Hex) { this.account = privateKeyToAccount(privateKey); }
  async address() { return this.account.address; }
  async signVerdict(ctx: VerdictContext, v: VerdictMessage) {
    return selfCheck(this, ctx, v, await this.account.signTypedData(typed(ctx, v)));
  }
}

/** The part of KMSClient we use; tests pass a fake. */
export interface KmsLike { send(cmd: GetPublicKeyCommand | SignCommand): Promise<{ PublicKey?: Uint8Array; Signature?: Uint8Array; KeySpec?: string }> }

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;   // secp256k1 order

export class KmsVerdictSigner implements VerdictSigner {
  readonly kind = 'kms' as const;
  private addr?: Promise<Address>;
  constructor(private readonly keyId: string, private readonly kms: KmsLike = new KMSClient({})) {}

  address(): Promise<Address> {
    this.addr ??= (async () => {
      const r = await this.kms.send(new GetPublicKeyCommand({ KeyId: this.keyId }));
      if (r.KeySpec && r.KeySpec !== 'ECC_SECG_P256K1') throw new SignerError(`KMS key ${this.keyId} is ${r.KeySpec}, not ECC_SECG_P256K1`);
      if (!r.PublicKey) throw new SignerError('KMS returned no public key');
      return publicKeyToAddress(spkiToUncompressed(r.PublicKey));
    })();
    this.addr.catch(() => { this.addr = undefined; });   // let a failed lookup be retried
    return this.addr;
  }

  async signVerdict(ctx: VerdictContext, v: VerdictMessage): Promise<Hex> {
    const digest = hashTypedData(typed(ctx, v));
    const r = await this.kms.send(new SignCommand({
      KeyId: this.keyId, Message: hexToBytes(digest), MessageType: 'DIGEST', SigningAlgorithm: 'ECDSA_SHA_256',
    }));
    if (!r.Signature) throw new SignerError('KMS returned no signature');
    const { r: rr, s: rawS } = parseDerSignature(r.Signature);
    const s = rawS > N / 2n ? N - rawS : rawS;                 // low-s, as OpenZeppelin requires
    const want = await this.address();
    for (const yParity of [0, 1]) {
      const sig = serializeSignature({ r: toHex(rr, { size: 32 }), s: toHex(s, { size: 32 }), yParity });
      if (await recoverAddress({ hash: digest, signature: sig }) === want) return selfCheck(this, ctx, v, sig);
    }
    throw new SignerError('KMS signature does not recover to the key\'s address');
  }
}

// ---- DER helpers (exported for tests)

function readDer(buf: Uint8Array, at: number, tag: number): { start: number; end: number } {
  if (buf[at] !== tag) throw new SignerError(`DER: expected tag 0x${tag.toString(16)} at ${at}`);
  let len = buf[at + 1]!; let start = at + 2;
  if (len & 0x80) {
    const n = len & 0x7f; if (n < 1 || n > 2) throw new SignerError('DER: bad length');
    len = 0; for (let i = 0; i < n; i++) len = (len << 8) | buf[start + i]!; start += n;
  }
  if (start + len > buf.length) throw new SignerError('DER: truncated');
  return { start, end: start + len };
}
const bigintOf = (b: Uint8Array) => BigInt('0x' + (Buffer.from(b).toString('hex') || '0'));

/** ECDSA-Sig-Value ::= SEQUENCE { r INTEGER, s INTEGER } */
export function parseDerSignature(der: Uint8Array): { r: bigint; s: bigint } {
  const seq = readDer(der, 0, 0x30);
  const r = readDer(der, seq.start, 0x02);
  const s = readDer(der, r.end, 0x02);
  if (s.end !== seq.end || seq.end !== der.length) throw new SignerError('DER: trailing bytes');
  const out = { r: bigintOf(der.subarray(r.start, r.end)), s: bigintOf(der.subarray(s.start, s.end)) };
  if (out.r <= 0n || out.r >= N || out.s <= 0n || out.s >= N) throw new SignerError('DER: r or s out of range');
  return out;
}

/** SubjectPublicKeyInfo -> the 65-byte uncompressed point (0x04 || x || y). */
export function spkiToUncompressed(spki: Uint8Array): Uint8Array {
  const seq = readDer(spki, 0, 0x30);
  const alg = readDer(spki, seq.start, 0x30);
  const bits = readDer(spki, alg.end, 0x03);
  const key = spki.subarray(bits.start + 1, bits.end);       // skip the unused-bits byte
  if (key.length !== 65 || key[0] !== 0x04) throw new SignerError('public key is not an uncompressed point');
  return key;
}

export function publicKeyToAddress(uncompressed: Uint8Array): Address {
  return getAddress('0x' + keccak256(uncompressed.subarray(1)).slice(-40));
}

const hexToBytes = (h: Hex) => Uint8Array.from(Buffer.from(h.slice(2), 'hex'));

export type SignerConfig =
  | { VERDICT_SIGNER: 'local'; VERDICT_SIGNER_KEY: Hex }
  | { VERDICT_SIGNER: 'kms'; VERDICT_KMS_KEY_ID: string };

export function createVerdictSigner(cfg: SignerConfig): VerdictSigner {
  return cfg.VERDICT_SIGNER === 'local' ? new LocalVerdictSigner(cfg.VERDICT_SIGNER_KEY) : new KmsVerdictSigner(cfg.VERDICT_KMS_KEY_ID);
}
