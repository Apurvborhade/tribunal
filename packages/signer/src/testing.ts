// Test helpers: a fake AWS KMS that signs with a real secp256k1 key and answers in AWS's formats.
// Not exported from the package entry; tests and e2e scripts import this file directly.
import assert from 'node:assert/strict';
import { secp256k1 } from '@noble/curves/secp256k1';
import { GetPublicKeyCommand, SignCommand } from '@aws-sdk/client-kms';
import type { Hex } from 'viem';
import type { KmsLike } from './index.js';

const N = secp256k1.CURVE.n;

/** Minimal DER: INTEGERs with the sign-bit padding real encoders add. */
export function derInt(x: bigint): Buffer {
  let b = Buffer.from(x.toString(16).padStart(64, '0'), 'hex');
  while (b.length > 1 && b[0] === 0 && !(b[1]! & 0x80)) b = b.subarray(1);
  if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return Buffer.concat([Buffer.from([0x02, b.length]), b]);
}
export const der = (r: bigint, s: bigint) => { const body = Buffer.concat([derInt(r), derInt(s)]); return Buffer.concat([Buffer.from([0x30, body.length]), body]); };
export const spki = (priv: Hex) => Buffer.concat([
  Buffer.from('3056301006072a8648ce3d020106052b8104000a034200', 'hex'),
  Buffer.from(secp256k1.getPublicKey(priv.slice(2), false)),
]);

/** Answers like AWS KMS. `highS` returns the upper-half form of every signature. */
export function fakeKms(priv: Hex, o: { highS?: boolean; keySpec?: string; garble?: boolean } = {}): KmsLike & { signs: number } {
  const k = {
    signs: 0,
    async send(cmd: GetPublicKeyCommand | SignCommand) {
      if (cmd instanceof GetPublicKeyCommand) return { PublicKey: spki(priv), KeySpec: o.keySpec ?? 'ECC_SECG_P256K1' };
      k.signs++;
      assert.equal(cmd.input.MessageType, 'DIGEST');
      assert.equal(cmd.input.SigningAlgorithm, 'ECDSA_SHA_256');
      const sig = secp256k1.sign(cmd.input.Message as Uint8Array, priv.slice(2));
      const s = o.highS ? N - sig.s : sig.s;
      return { Signature: o.garble ? der(sig.r, s).subarray(0, 20) : der(sig.r, s) };
    },
  };
  return k;
}

