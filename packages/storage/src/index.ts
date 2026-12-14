// Encrypted evidence at rest: where the bytes live (BlobStore) and how one file is read back.
// Shared by the API (uploads, downloads) and the judge service (reading committed evidence).
import { decryptBuffer, evidenceAad, sha256Hex, type KeyWrapper } from '@repo/shared';
import { FsBlobStore, R2BlobStore, type BlobStore } from './blobstore.js';

export * from './blobstore.js';

export interface BlobStoreConfig {
  BLOB_STORE: 'fs' | 'r2';
  BLOB_DIR: string;
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  R2_BUCKET?: string;
}

export function createBlobStore(c: BlobStoreConfig): BlobStore {
  return c.BLOB_STORE === 'r2'
    ? new R2BlobStore({ accountId: c.R2_ACCOUNT_ID!, accessKeyId: c.R2_ACCESS_KEY_ID!, secretAccessKey: c.R2_SECRET_ACCESS_KEY!, bucket: c.R2_BUCKET! })
    : new FsBlobStore(c.BLOB_DIR);
}

/** The fields of an app.evidence row needed to decrypt it. */
export interface EncryptedFile {
  id: string;
  agreementId: bigint;
  r2Key: string;
  wrappedKey: string | null;
  iv: string | null;
  tag: string | null;
  sha256: string | null;
}

export class EvidenceIntegrityError extends Error {}

/**
 * Fetch, unwrap the data key, decrypt (AES-GCM: the tag is checked before any byte is returned),
 * then re-check the plaintext sha256 against the stored hash. Any mismatch throws EvidenceIntegrityError.
 */
export async function readEncryptedFile(row: EncryptedFile, store: BlobStore, keys: KeyWrapper): Promise<Buffer> {
  if (!row.wrappedKey || !row.iv || !row.tag || !row.sha256) throw new EvidenceIntegrityError(`evidence ${row.id} has no stored file`);
  const ciphertext = await store.get(row.r2Key);
  const key = await keys.unwrap(row.wrappedKey, row.id);
  let plain: Buffer;
  try {
    plain = decryptBuffer(ciphertext, key, Buffer.from(row.iv, 'base64'), Buffer.from(row.tag, 'base64'), evidenceAad(row.agreementId, row.id));
  } catch (e) {
    throw new EvidenceIntegrityError(`evidence ${row.id}: decryption failed (${(e as Error).message})`);
  }
  if (sha256Hex(plain) !== row.sha256) throw new EvidenceIntegrityError(`evidence ${row.id}: hash mismatch after decrypt`);
  return plain;
}
