import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { BudgetMeter, DEFAULT_BUDGET, convertFile, type Budget } from './convert.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 1)]);
const PDF = Buffer.from('%PDF-1.7\n' + 'x'.repeat(200));
const small = (b: Partial<Budget>) => new BudgetMeter({ ...DEFAULT_BUDGET, ...b });

/** Stored-only zip, enough for tests. */
function zip(files: { name: string; data: Buffer }[]): Buffer {
  const locals: Buffer[] = []; const central: Buffer[] = []; let off = 0;
  for (const f of files) {
    const n = Buffer.from(f.name); const crc = crc32(f.data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(f.data.length, 18); lh.writeUInt32LE(f.data.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(f.data.length, 20); ch.writeUInt32LE(f.data.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, n, f.data); central.push(ch, n); off += 30 + n.length + f.data.length;
  }
  const cd = Buffer.concat(central); const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

test('text: passes through whole when within budget', () => {
  const r = convertFile('notes.md', 'text/markdown', Buffer.from('# Delivered\nAll files sent.'), new BudgetMeter());
  assert.deepEqual(r.parts, [{ type: 'text', source: 'notes.md', text: '# Delivered\nAll files sent.' }]);
  assert.deepEqual(r.notes, [{ source: 'notes.md', as: 'text', chars: 27, totalChars: 27 }]);
});

test('text: per-file and per-case limits truncate, with a visible marker, then skip', () => {
  const m = small({ perFileTextChars: 10, textChars: 15 });
  const a = convertFile('a.txt', 'text/plain', Buffer.from('0123456789ABCDEF'), m);
  assert.match((a.parts[0] as { text: string }).text, /^0123456789\n\[\.\.\. truncated by the court: 6 more characters not shown\]$/);
  assert.equal(a.notes[0]!.chars, 10);
  const b = convertFile('b.txt', 'text/plain', Buffer.from('abcdefghij'), m);
  assert.equal(b.notes[0]!.chars, 5, 'only 5 characters of case budget left');
  const c = convertFile('c.txt', 'text/plain', Buffer.from('more'), m);
  assert.deepEqual(c.notes[0], { source: 'c.txt', as: 'skipped', skipped: 'case text budget used up', totalChars: 4 });
});

test('text: invalid UTF-8 and NUL bytes are skipped, not shown', () => {
  assert.equal(convertFile('x.txt', 'text/plain', Buffer.from([0xff, 0xfe, 0x41]), new BudgetMeter()).notes[0]!.skipped, 'not valid UTF-8');
  assert.equal(convertFile('y.txt', 'text/plain', Buffer.from('a\u0000b'), new BudgetMeter()).notes[0]!.skipped, 'contains NUL bytes');
});

test('images and pdfs: base64 parts, with count and size limits', () => {
  const m = small({ images: 1, pdfs: 1, imageBytes: 1000 });
  const i1 = convertFile('shot.png', 'image/png', PNG, m);
  assert.equal(i1.parts[0]!.type, 'image');
  assert.equal((i1.parts[0] as { data: string }).data, PNG.toString('base64'));
  assert.equal(convertFile('two.png', 'image/png', PNG, m).notes[0]!.skipped, 'image count limit reached');
  assert.equal(convertFile('big.png', 'image/png', Buffer.concat([PNG, Buffer.alloc(2000)]), small({ imageBytes: 1000 })).notes[0]!.skipped, 'image larger than the per-file limit');
  assert.equal(convertFile('doc.pdf', 'application/pdf', PDF, m).parts[0]!.type, 'pdf');
  assert.equal(convertFile('doc2.pdf', 'application/pdf', PDF, m).notes[0]!.skipped, 'pdf count limit reached');
});

test('a file whose bytes do not match its type is skipped', () => {
  assert.equal(convertFile('fake.png', 'image/png', Buffer.from('not a png at all'), new BudgetMeter()).notes[0]!.skipped, 'content does not match its type');
});

test('zip: allowed entries become parts named archive/entry; disguised entries are skipped', () => {
  const r = convertFile('bundle.zip', 'application/zip', zip([
    { name: 'chat.txt', data: Buffer.from('client: looks good') },
    { name: 'img/proof.png', data: PNG },
    { name: 'img/fake.jpg', data: Buffer.from('<script>') },
  ]), new BudgetMeter());
  assert.deepEqual(r.parts.map((p) => `${p.type}:${p.source}`), ['text:bundle.zip/chat.txt', 'image:bundle.zip/img/proof.png']);
  assert.deepEqual(r.notes.map((n) => n.as), ['text', 'image', 'skipped']);
  assert.equal(r.notes[2]!.skipped, 'content does not match its type');
  assert.match(convertFile('bad.zip', 'application/zip', Buffer.from('PK nonsense'), new BudgetMeter()).notes[0]!.skipped!, /^bad archive/);
});

test('deterministic: same input, same parts and notes', () => {
  const run = () => {
    const m = small({ textChars: 50, perFileTextChars: 30 });
    return [convertFile('a.txt', 'text/plain', Buffer.from('x'.repeat(40)), m), convertFile('p.png', 'image/png', PNG, m)];
  };
  assert.deepEqual(run(), run());
});
