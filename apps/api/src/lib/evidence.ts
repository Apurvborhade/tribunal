// Store and read evidence files. Routes call these; Phase 3 judge workers will call readEvidence too.
import { PassThrough, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Transform } from 'node:stream';
import { evidence } from '@repo/db';
import {
  Collector, FileTypeError, HashingMeter, SizeLimitError, TEXT_MIME, TextValidator, checkMagic, createEncryptor,
  decryptBuffer, evidenceAad, inspectZip, newDataKey, sha256Hex, type EvidenceMime,
} from '@repo/shared';
import { blobStore, keyWrapper } from './context.js';

type EvidenceRow = typeof evidence.$inferSelect;

/** The upload was refused because of its content: the row becomes `rejected`. */
export class EvidenceRejected extends Error {}

export interface StoredFile {
  sha256: `0x${string}`;
  size: number;
  iv: string;
  tag: string;
  wrappedKey: string;
}

/**
 * plaintext ─► HashingMeter (sha256, size cap) ─► [TextValidator] ─► [Collector for zip] ─► AES-GCM ─► blob store
 * The server sees the plaintext exactly once, here, and only ciphertext reaches storage.
 */
export async function storeEvidence(row: EvidenceRow, body: Readable): Promise<StoredFile> {
  const mime = row.mime as EvidenceMime;
  const { key, iv } = newDataKey();
  const meter = new HashingMeter(row.size);              // one byte over the declared size aborts
  const enc = createEncryptor(key, iv, evidenceAad(row.agreementId, row.id));
  const collector = mime === 'application/zip' ? new Collector() : null;
  const stages: Transform[] = [meter];
  if (TEXT_MIME.has(mime)) stages.push(new TextValidator());
  if (collector) stages.push(collector);

  const out = new PassThrough();
  try {
    await Promise.all([
      pipeline(body, ...stages, enc, out),
      blobStore.put(row.r2Key, out),
    ]);

    if (meter.size !== row.size) throw new EvidenceRejected(`declared ${row.size} bytes, received ${meter.size}`);
    checkMagic(mime, meter.head);
    if (collector) inspectZip(collector.buffer());
  } catch (e) {
    await blobStore.delete(row.r2Key).catch(() => {});
    if (e instanceof EvidenceRejected) throw e;
    if (e instanceof FileTypeError) throw new EvidenceRejected(e.message);
    if (e instanceof SizeLimitError) throw new EvidenceRejected(`larger than the declared ${row.size} bytes`);
    throw e;                                              // network abort etc.: caller lets them retry
  }

  return {
    sha256: meter.digestHex(),
    size: meter.size,
    iv: iv.toString('base64'),
    tag: enc.getAuthTag().toString('base64'),
    wrappedKey: await keyWrapper.wrap(key, row.id),
  };
}

/** Fetch, unwrap, decrypt, and re-check the hash. Throws if anything was tampered with. */
export async function readEvidence(row: EvidenceRow): Promise<Buffer> {
  if (!row.wrappedKey || !row.iv || !row.tag || !row.sha256) throw new Error(`evidence ${row.id} has no stored file`);
  const ciphertext = await blobStore.get(row.r2Key);
  const key = await keyWrapper.unwrap(row.wrappedKey, row.id);
  const plain = decryptBuffer(ciphertext, key, Buffer.from(row.iv, 'base64'), Buffer.from(row.tag, 'base64'),
    evidenceAad(row.agreementId, row.id));
  if (sha256Hex(plain) !== row.sha256) throw new Error(`evidence ${row.id}: hash mismatch after decrypt`);
  return plain;
}

/** "../../evil\u0000.pdf" -> "evil.pdf". Display only; never used as a path. */
export function sanitiseFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const clean = base.replace(/[\u0000-\u001f\u007f"]/g, '').trim().slice(0, 200);
  return clean || 'file';
}
