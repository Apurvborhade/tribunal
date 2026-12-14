// Turns one decrypted evidence file into model input parts, within a per-case budget.
// Pure and deterministic: the same files in the same order always give the same parts and notes,
// which is what makes the case manifest hash reproducible.
import { FileTypeError, TEXT_MIME, checkMagic, extractZip, type EvidenceMime } from '@repo/shared';

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp';

/** `source` names where the part came from: the filename, or `archive.zip/inner/path.txt`. */
export type Part =
  | { type: 'text'; source: string; text: string }
  | { type: 'image'; source: string; mediaType: ImageMime; data: string }   // base64
  | { type: 'pdf'; source: string; data: string };                          // base64

/** What the manifest records about each part: sizes and decisions, never content. */
export interface PartNote {
  source: string;
  as: 'text' | 'image' | 'pdf' | 'skipped';
  chars?: number;          // text characters given to the judge
  totalChars?: number;     // text characters in the file
  bytes?: number;          // image / pdf size
  skipped?: string;        // why it was left out
}

export interface Budget {
  textChars: number;       // whole case
  perFileTextChars: number;
  images: number;
  imageBytes: number;      // per image
  pdfs: number;
  pdfBytes: number;        // per pdf
  binaryBytes: number;     // all images + pdfs together
}

export const DEFAULT_BUDGET: Budget = {
  textChars: 300_000,
  perFileTextChars: 100_000,
  images: 20,
  imageBytes: 5 * 1024 * 1024,
  pdfs: 10,
  pdfBytes: 20 * 1024 * 1024,
  binaryBytes: 60 * 1024 * 1024,
};

const BY_EXTENSION: Record<string, EvidenceMime> = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv',
};

/** Tracks what is left of the budget as files are converted in order. */
export class BudgetMeter {
  textLeft: number; imagesLeft: number; pdfsLeft: number; binaryLeft: number;
  constructor(readonly b: Budget = DEFAULT_BUDGET) {
    this.textLeft = b.textChars; this.imagesLeft = b.images; this.pdfsLeft = b.pdfs; this.binaryLeft = b.binaryBytes;
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

export function convertFile(source: string, mime: EvidenceMime, data: Buffer, m: BudgetMeter): { parts: Part[]; notes: PartNote[] } {
  if (mime === 'application/zip') {
    const parts: Part[] = []; const notes: PartNote[] = [];
    let entries;
    try { entries = extractZip(data); }
    catch (e) { return { parts: [], notes: [{ source, as: 'skipped', skipped: `bad archive: ${(e as Error).message}` }] }; }
    for (const entry of entries) {
      const inner = `${source}/${entry.name}`;
      const innerMime = BY_EXTENSION[entry.name.split('.').pop()!.toLowerCase()];
      if (!innerMime) { notes.push({ source: inner, as: 'skipped', skipped: 'file type not allowed' }); continue; }
      const r = convertFile(inner, innerMime, entry.data, m);
      parts.push(...r.parts); notes.push(...r.notes);
    }
    return { parts, notes };
  }

  // Files inside a zip were never checked at upload; top-level files were, and re-checking is cheap.
  if (!TEXT_MIME.has(mime)) {
    try { checkMagic(mime, data.subarray(0, 16)); }
    catch (e) { if (e instanceof FileTypeError) return { parts: [], notes: [{ source, as: 'skipped', skipped: 'content does not match its type' }] }; throw e; }
  }

  if (TEXT_MIME.has(mime)) {
    let text: string;
    try { text = utf8.decode(data); } catch { return { parts: [], notes: [{ source, as: 'skipped', skipped: 'not valid UTF-8' }] }; }
    if (text.includes('\u0000')) return { parts: [], notes: [{ source, as: 'skipped', skipped: 'contains NUL bytes' }] };
    const allowed = Math.min(m.b.perFileTextChars, m.textLeft);
    if (allowed <= 0) return { parts: [], notes: [{ source, as: 'skipped', skipped: 'case text budget used up', totalChars: text.length }] };
    const shown = text.length > allowed
      ? `${text.slice(0, allowed)}\n[... truncated by the court: ${text.length - allowed} more characters not shown]`
      : text;
    m.textLeft -= Math.min(text.length, allowed);
    return {
      parts: [{ type: 'text', source, text: shown }],
      notes: [{ source, as: 'text', chars: Math.min(text.length, allowed), totalChars: text.length }],
    };
  }

  if (mime === 'application/pdf') {
    const why = data.length > m.b.pdfBytes ? 'pdf larger than the per-file limit'
      : m.pdfsLeft <= 0 ? 'pdf count limit reached'
      : data.length > m.binaryLeft ? 'case size budget used up' : null;
    if (why) return { parts: [], notes: [{ source, as: 'skipped', skipped: why, bytes: data.length }] };
    m.pdfsLeft--; m.binaryLeft -= data.length;
    return { parts: [{ type: 'pdf', source, data: data.toString('base64') }], notes: [{ source, as: 'pdf', bytes: data.length }] };
  }

  // images
  const why = data.length > m.b.imageBytes ? 'image larger than the per-file limit'
    : m.imagesLeft <= 0 ? 'image count limit reached'
    : data.length > m.binaryLeft ? 'case size budget used up' : null;
  if (why) return { parts: [], notes: [{ source, as: 'skipped', skipped: why, bytes: data.length }] };
  m.imagesLeft--; m.binaryLeft -= data.length;
  return {
    parts: [{ type: 'image', source, mediaType: mime as ImageMime, data: data.toString('base64') }],
    notes: [{ source, as: 'image', bytes: data.length }],
  };
}
