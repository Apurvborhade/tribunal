import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  HashingMeter, LocalKeyWrapper, SizeLimitError, createEncryptor, decryptBuffer, evidenceAad, newDataKey, sha256Hex,
} from './crypto.js';

async function encrypt(plain: Buffer, max = 1e9) {
  const { key, iv } = newDataKey();
  const aad = evidenceAad(7n, 'EVID1');
  const meter = new HashingMeter(max);
  const enc = createEncryptor(key, iv, aad);
  const out: Buffer[] = [];
  await pipeline(Readable.from([plain.subarray(0, 5), plain.subarray(5)]), meter, enc,
    new Writable({ write(c, _e, cb) { out.push(c); cb(); } }));
  return { key, iv, aad, tag: enc.getAuthTag(), ct: Buffer.concat(out), meter };
}

test('round trip; hash and size are of the plaintext', async () => {
  const plain = randomBytes(100_000);
  const r = await encrypt(plain);
  assert.equal(r.meter.digestHex(), sha256Hex(plain));
  assert.equal(r.meter.size, plain.length);
  assert.notDeepEqual(r.ct.subarray(0, 32), plain.subarray(0, 32));
  assert.deepEqual(decryptBuffer(r.ct, r.key, r.iv, r.tag, r.aad), plain);
});

test('tampered ciphertext, wrong AAD (row swap) or wrong tag all fail', async () => {
  const r = await encrypt(Buffer.from('hello evidence'));
  const flipped = Buffer.from(r.ct); flipped[0]! ^= 1;
  assert.throws(() => decryptBuffer(flipped, r.key, r.iv, r.tag, r.aad));
  assert.throws(() => decryptBuffer(r.ct, r.key, r.iv, r.tag, evidenceAad(7n, 'OTHER')));
  assert.throws(() => decryptBuffer(r.ct, r.key, r.iv, Buffer.alloc(16), r.aad));
});

test('size limit stops the stream', async () => {
  await assert.rejects(encrypt(Buffer.alloc(11), 10), SizeLimitError);
});

test('key wrapping round trip, bound to its context', async () => {
  const w = new LocalKeyWrapper(randomBytes(32));
  const dk = randomBytes(32);
  const wrapped = await w.wrap(dk, 'EVID1');
  assert.ok(wrapped.startsWith('local:v1:'));
  assert.ok(!wrapped.includes(dk.toString('base64')));
  assert.deepEqual(await w.unwrap(wrapped, 'EVID1'), dk);
  await assert.rejects(w.unwrap(wrapped, 'EVID2'));                    // copied to another row
  await assert.rejects(new LocalKeyWrapper(randomBytes(32)).unwrap(wrapped, 'EVID1')); // other master key
});
