// What evidence files may be, and how we check a file really is what it claims.
// Everything here runs on the plaintext as it streams through the API, before encryption.
import { crc32, inflateRawSync } from 'node:zlib';
import { Transform, type TransformCallback } from 'node:stream';

export const EVIDENCE_MIME = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/zip',
] as const;
export type EvidenceMime = (typeof EVIDENCE_MIME)[number];

export const TEXT_MIME = new Set<EvidenceMime>(['text/plain', 'text/markdown', 'text/csv']);

export const ZIP_LIMITS = {
  maxEntries: 200,
  maxTotalUncompressed: 100 * 1024 * 1024,   // zip-bomb guard
  allowedExtensions: new Set(['pdf', 'png', 'jpg', 'jpeg', 'webp', 'txt', 'md', 'csv']),
};

export class FileTypeError extends Error {}

const starts = (b: Buffer, sig: number[], at = 0) => sig.every((x, i) => b[at + i] === x);

/** Magic-byte check on the first bytes of the file. Throws FileTypeError on mismatch. */
export function checkMagic(mime: EvidenceMime, head: Buffer): void {
  const ok = (() => {
    switch (mime) {
      case 'application/pdf': return starts(head, [0x25, 0x50, 0x44, 0x46, 0x2d]);            // %PDF-
      case 'image/png': return starts(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      case 'image/jpeg': return starts(head, [0xff, 0xd8, 0xff]);
      case 'image/webp': return starts(head, [0x52, 0x49, 0x46, 0x46]) && starts(head, [0x57, 0x45, 0x42, 0x50], 8); // RIFF....WEBP
      case 'application/zip': return starts(head, [0x50, 0x4b, 0x03, 0x04]);                   // PK\3\4 (empty/spanned zips rejected)
      default: return true;                                                                   // text: checked by TextValidator
    }
  })();
  if (!ok) throw new FileTypeError(`content does not look like ${mime}`);
}

/** Streams through; fails if the bytes are not valid UTF-8 or contain NUL (binary disguised as text). */
export class TextValidator extends Transform {
  private decoder = new TextDecoder('utf-8', { fatal: true });

  override _transform(chunk: Buffer, _e: BufferEncoding, cb: TransformCallback) {
    try {
      if (chunk.includes(0)) throw new FileTypeError('text file contains NUL bytes');
      this.decoder.decode(chunk, { stream: true });
    } catch (e) {
      return cb(e instanceof FileTypeError ? e : new FileTypeError('text file is not valid UTF-8'));
    }
    cb(null, chunk);
  }

  override _flush(cb: TransformCallback) {
    try { this.decoder.decode(); } catch { return cb(new FileTypeError('text file ends mid-character')); }
    cb();
  }
}

/**
 * Reads a ZIP's central directory (its table of contents) without extracting anything.
 * Rejects: ZIP64, encrypted entries, nested archives, disallowed extensions, too many entries,
 * and a total uncompressed size over the limit (zip bombs).
 */
export function inspectZip(buf: Buffer, limits = ZIP_LIMITS): { entries: number; uncompressed: number } {
  const fail = (m: string): never => { throw new FileTypeError(`zip: ${m}`); };

  // End Of Central Directory record: last 22 bytes + up to 64 KB comment.
  const EOCD = 0x06054b50;
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === EOCD) { eocd = i; break; }
  }
  if (eocd < 0) fail('no end-of-central-directory record');

  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdOffset === 0xffffffff) fail('ZIP64 is not supported');
  if (total > limits.maxEntries) fail(`more than ${limits.maxEntries} entries`);
  if (cdOffset + cdSize > eocd) fail('corrupt central directory');

  let p = cdOffset;
  let uncompressed = 0;
  let files = 0;
  for (let n = 0; n < total; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) fail('corrupt central directory entry');
    const flags = buf.readUInt16LE(p + 8);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;

    if (flags & 0x1) fail(`encrypted entry: ${name}`);
    if (size === 0xffffffff) fail('ZIP64 entry sizes are not supported');
    if (name.endsWith('/')) continue;                                   // directory
    if (name.split('/').pop()!.startsWith('.')) continue;               // e.g. .DS_Store: counted, not judged
    const ext = name.split('.').pop()?.toLowerCase() ?? '';
    if (!limits.allowedExtensions.has(ext)) fail(`file type not allowed inside zip: ${name}`);
    uncompressed += size;
    files++;
    if (uncompressed > limits.maxTotalUncompressed) fail('expands to more than the allowed size');
  }
  if (files === 0) fail('archive has no files');
  return { entries: files, uncompressed };
}

export interface ZipEntry { name: string; data: Buffer }

/**
 * Extracts the files of an archive that inspectZip accepts (same limits, checked first).
 * Only "stored" and "deflate" entries; every entry's size and CRC-32 must match its directory record.
 * Directories and dotfiles are skipped, as inspectZip skips them.
 */
export function extractZip(buf: Buffer, limits = ZIP_LIMITS): ZipEntry[] {
  inspectZip(buf, limits);
  const fail = (m: string): never => { throw new FileTypeError(`zip: ${m}`); };
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  const total = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out: ZipEntry[] = [];
  let expanded = 0;
  for (let n = 0; n < total; n++) {
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/') || name.split('/').pop()!.startsWith('.')) continue;

    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) fail(`bad local header: ${name}`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (start + compSize > buf.length) fail(`entry runs past the archive: ${name}`);
    const raw = buf.subarray(start, start + compSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try { data = inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) }); }
      catch { return fail(`cannot inflate ${name} to its declared size`); }
    } else return fail(`compression method ${method} not supported: ${name}`);
    if (data.length !== size) fail(`size mismatch: ${name}`);
    if ((crc32(data) >>> 0) !== crc) fail(`CRC mismatch: ${name}`);
    expanded += size;
    if (expanded > limits.maxTotalUncompressed) fail('expands to more than the allowed size');
    out.push({ name, data });
  }
  return out;
}

/** Collects a stream into memory (used for ZIP, which can only be inspected whole). */
export class Collector extends Transform {
  chunks: Buffer[] = [];
  override _transform(chunk: Buffer, _e: BufferEncoding, cb: TransformCallback) { this.chunks.push(chunk); cb(null, chunk); }
  buffer() { return Buffer.concat(this.chunks); }
}
