// Signers checked against the contract's golden vectors (generated with the Solidity side), and the
// KMS path against a fake KMS that signs with a real secp256k1 key and returns DER like AWS does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { secp256k1 } from '@noble/curves/secp256k1';
import type { Address, Hex } from 'viem';
import {
  KmsVerdictSigner, LocalVerdictSigner, SignerError, parseDerSignature, publicKeyToAddress, recoverVerdictSigner,
  spkiToUncompressed,
} from './index.js';
import { der, fakeKms, spki } from './testing.js';

const N = secp256k1.CURVE.n;
const file = JSON.parse(readFileSync(new URL('../../contracts/ts/vectors/verdict.json', import.meta.url), 'utf8'));
const vectors = file.vectors.map((v: any) => ({
  ...v,
  ctx: { chainId: v.chainId, executor: v.verifyingContract as Address },
  msg: { agreementId: BigInt(v.agreementId), round: v.round, clientPct: v.clientPct, reasoningHash: v.reasoningHash as Hex, validUntil: Number(v.validUntil) },
}));
const KEY = file.signerKey as Hex;

test('local signer reproduces the contract golden vectors', async () => {
  const s = new LocalVerdictSigner(KEY);
  for (const v of vectors) {
    assert.equal(await s.address(), v.signer);
    assert.equal(await s.signVerdict(v.ctx, v.msg), v.signature, v.name);
  }
});

test('KMS signer: address from the public key; signatures equal the vectors, even from high-s', async () => {
  for (const highS of [false, true]) {
    const kms = fakeKms(KEY, { highS });
    const s = new KmsVerdictSigner('alias/tribunal-verdict', kms);
    assert.equal(await s.address(), vectors[0].signer);
    for (const v of vectors) {
      const sig = await s.signVerdict(v.ctx, v.msg);
      assert.equal(sig, v.signature, `${v.name} (highS=${highS})`);
      assert.ok(BigInt('0x' + sig.slice(66, 130)) <= N / 2n, 'low-s');
      assert.equal(await recoverVerdictSigner(v.ctx, v.msg, sig), v.signer);
    }
    assert.equal(kms.signs, vectors.length);
  }
});

test('KMS signer: many random keys and messages all recover (both recovery ids exercised)', async () => {
  const parities = new Set<number>();
  for (let i = 0; i < 40; i++) {
    const priv = ('0x' + Buffer.from(secp256k1.utils.randomPrivateKey()).toString('hex')) as Hex;
    const s = new KmsVerdictSigner('k', fakeKms(priv, { highS: i % 2 === 0 }));
    const msg = { ...vectors[0].msg, agreementId: BigInt(i), clientPct: i % 101 };
    const sig = await s.signVerdict(vectors[0].ctx, msg);
    parities.add(parseInt(sig.slice(-2), 16));
    assert.equal(await recoverVerdictSigner(vectors[0].ctx, msg, sig), await new LocalVerdictSigner(priv).address());
  }
  assert.deepEqual([...parities].sort(), [27, 28]);
});

test('KMS signer refuses wrong key types and broken signatures', async () => {
  await assert.rejects(() => new KmsVerdictSigner('k', fakeKms(KEY, { keySpec: 'ECC_NIST_P256' })).address(), /not ECC_SECG_P256K1/);
  await assert.rejects(() => new KmsVerdictSigner('k', fakeKms(KEY, { garble: true })).signVerdict(vectors[0].ctx, vectors[0].msg), SignerError);
});

test('DER and SPKI parsing', () => {
  assert.deepEqual(parseDerSignature(der(1n, 0x80n)), { r: 1n, s: 0x80n }, 'leading zero for a high bit');
  assert.throws(() => parseDerSignature(Buffer.concat([der(1n, 2n), Buffer.from([0])])), /DER/);
  assert.throws(() => parseDerSignature(der(N, 2n)), /out of range/);
  assert.equal(publicKeyToAddress(spkiToUncompressed(spki(KEY))), vectors[0].signer);
  assert.throws(() => spkiToUncompressed(spki(KEY).subarray(0, 40)), /DER/);
});
