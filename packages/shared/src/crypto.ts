// Envelope encryption for evidence files.
//
//   file ──AES-256-GCM(dataKey, iv, aad)──► ciphertext  (stored in the blob store)
//   dataKey ──wrap(masterKey)──► wrappedKey             (stored in the DB row)
//
// The DB alone has no usable keys; the bucket alone has only ciphertext.
// AAD = "<agreementId>:<evidenceId>", so a ciphertext copied onto another row fails to decrypt.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';

export const DATA_KEY_BYTES = 32;   // AES-256
export const IV_BYTES = 12;         // 96-bit GCM nonce

export function newDataKey() {
  return { key: randomBytes(DATA_KEY_BYTES), iv: randomBytes(IV_BYTES) };
}

export function evidenceAad(agreementId: bigint | string, evidenceId: string): Buffer {
  return Buffer.from(`${agreementId}:${evidenceId}`, 'utf8');
}

export class SizeLimitError extends Error {}

/**
 * Pass-through that hashes the PLAINTEXT (sha256), counts bytes and enforces a byte limit.
 * Keeps the first `sniffBytes` so the caller can check magic bytes / content after the fact.
 */
export class HashingMeter extends Transform {
  private hash = createHash('sha256');
  size = 0;
  head: Buffer = Buffer.alloc(0);

  constructor(private readonly maxBytes: number, private readonly sniffBytes = 4096) { super(); }

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback) {
    this.size += chunk.length;
    if (this.size > this.maxBytes) return cb(new SizeLimitError(`more than ${this.maxBytes} bytes`));
    if (this.head.length < this.sniffBytes) {
      this.head = Buffer.concat([this.head, chunk.subarray(0, this.sniffBytes - this.head.length)]);
    }
    this.hash.update(chunk);
    cb(null, chunk);
  }

  /** Call only after the stream has finished. */
  digestHex(): `0x${string}` {
    return `0x${this.hash.digest('hex')}`;
  }
}

/** GCM encryptor. getAuthTag() is valid only after the stream has ended. */
export function createEncryptor(key: Buffer, iv: Buffer, aad: Buffer) {
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  return cipher;
}

/**
 * Decrypts a whole ciphertext and verifies the GCM tag BEFORE returning anything.
 * Streaming decryption would hand out plaintext before the tag is checked at the end,
 * so a tampered file could be partly served. Files are capped (25 MB), so buffering is fine.
 */
export function decryptBuffer(ciphertext: Buffer, key: Buffer, iv: Buffer, tag: Buffer, aad: Buffer): Buffer {
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAAD(aad);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ciphertext), d.final()]);   // final() throws if tampered
}

export const sha256Hex = (b: Buffer): `0x${string}` => `0x${createHash('sha256').update(b).digest('hex')}`;

// ---------------------------------------------------------------- key wrapping

/** Wraps/unwraps the small per-file data key. Swappable: local master key in dev, AWS KMS in prod. */
export interface KeyWrapper {
  wrap(dataKey: Buffer, context: string): Promise<string>;
  unwrap(wrapped: string, context: string): Promise<Buffer>;
}

/**
 * Dev wrapper: AES-256-GCM with a 32-byte master key from env.
 * Format: "local:v1:" + base64(iv ‖ tag ‖ encryptedKey). `context` (the evidence id) is AAD,
 * so a wrapped key copied to another row will not unwrap.
 */
export class LocalKeyWrapper implements KeyWrapper {
  private static PREFIX = 'local:v1:';
  constructor(private readonly masterKey: Buffer) {
    if (masterKey.length !== 32) throw new Error('master key must be 32 bytes');
  }

  async wrap(dataKey: Buffer, context: string) {
    const iv = randomBytes(IV_BYTES);
    const c = createCipheriv('aes-256-gcm', this.masterKey, iv);
    c.setAAD(Buffer.from(context));
    const ct = Buffer.concat([c.update(dataKey), c.final()]);
    return LocalKeyWrapper.PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
  }

  async unwrap(wrapped: string, context: string) {
    if (!wrapped.startsWith(LocalKeyWrapper.PREFIX)) throw new Error('not a local:v1 wrapped key');
    const raw = Buffer.from(wrapped.slice(LocalKeyWrapper.PREFIX.length), 'base64');
    const d = createDecipheriv('aes-256-gcm', this.masterKey, raw.subarray(0, IV_BYTES));
    d.setAAD(Buffer.from(context));
    d.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + 16));
    return Buffer.concat([d.update(raw.subarray(IV_BYTES + 16)), d.final()]);
  }
}
