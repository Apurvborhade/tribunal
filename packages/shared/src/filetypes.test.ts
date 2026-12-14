import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateRawSync } from 'node:zlib';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { FileTypeError, TextValidator, checkMagic, extractZip, inspectZip } from './filetypes.js';

/** Minimal zip writer ("stored", or "deflate" with `deflate: true`), enough to build test archives. */
function makeZip(files: { name: string; data: Buffer; declaredSize?: number; flags?: number; deflate?: boolean; crc?: number }[]): Buffer {
  const locals: Buffer[] = []; const central: Buffer[] = []; let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name); const crc = f.crc ?? crc32(f.data); const size = f.declaredSize ?? f.data.length;
    const body = f.deflate ? deflateRawSync(f.data) : f.data; const method = f.deflate ? 8 : 0;
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(f.flags ?? 0, 6);
    lh.writeUInt16LE(method, 8); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(size, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(f.flags ?? 0, 8); ch.writeUInt16LE(method, 10); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(size, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, name, body); central.push(ch, name); offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

test('magic bytes: real types pass, disguised files fail', () => {
  checkMagic('application/pdf', Buffer.from('%PDF-1.7\n'));
  checkMagic('image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]));
  checkMagic('image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  checkMagic('image/webp', Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1'));
  checkMagic('application/zip', makeZip([{ name: 'a.txt', data: Buffer.from('x') }]));
  assert.throws(() => checkMagic('application/pdf', Buffer.from('MZ\x90\x00')), FileTypeError);   // .exe renamed .pdf
  assert.throws(() => checkMagic('image/png', Buffer.from('%PDF-')), FileTypeError);
});

async function runText(chunks: Buffer[]) {
  await pipeline(Readable.from(chunks), new TextValidator(), new Writable({ write(_c, _e, cb) { cb(); } }));
}
test('text: UTF-8 accepted even when a character is split across chunks', async () => {
  const s = Buffer.from('héllo wörld ✓');
  await runText([s.subarray(0, 2), s.subarray(2)]);                  // split inside "é"
});
test('text: binary or invalid UTF-8 rejected', async () => {
  await assert.rejects(runText([Buffer.from([0x68, 0x00, 0x69])]), FileTypeError);
  await assert.rejects(runText([Buffer.from([0xff, 0xfe, 0x41])]), FileTypeError);
  await assert.rejects(runText([Buffer.from([0x68, 0xc3])]), FileTypeError);   // ends mid-character
});

test('zip: allowed contents pass', () => {
  const r = inspectZip(makeZip([{ name: 'docs/', data: Buffer.alloc(0) }, { name: 'docs/a.pdf', data: Buffer.from('%PDF-') },
    { name: 'b.PNG', data: Buffer.from('x') }]));
  assert.deepEqual(r, { entries: 2, uncompressed: 6 });
});
test('zip: executables, nested zips, encryption, bombs, too many entries rejected', () => {
  const bad = [
    [{ name: 'run.exe', data: Buffer.from('MZ') }],
    [{ name: 'inner.zip', data: Buffer.from('PK') }],
    [{ name: 'a.txt', data: Buffer.from('x'), flags: 1 }],
    [{ name: 'bomb.txt', data: Buffer.from('x'), declaredSize: 200 * 1024 * 1024 }],
    Array.from({ length: 201 }, (_, i) => ({ name: `f${i}.txt`, data: Buffer.from('x') })),
    [],
  ];
  for (const files of bad) assert.throws(() => inspectZip(makeZip(files)), FileTypeError, JSON.stringify(files[0]?.name));
  assert.throws(() => inspectZip(Buffer.from('PK\x03\x04 not really a zip')), FileTypeError);
});

test('extractZip: stored and deflated entries come back byte for byte; folders and dotfiles skipped', () => {
  const big = Buffer.from('invoice line\n'.repeat(5000));
  const entries = extractZip(makeZip([
    { name: 'docs/', data: Buffer.alloc(0) },
    { name: 'docs/notes.txt', data: Buffer.from('hello') },
    { name: 'docs/log.csv', data: big, deflate: true },
    { name: 'docs/.DS_Store', data: Buffer.from('junk') },
  ]));
  assert.deepEqual(entries.map((e) => e.name), ['docs/notes.txt', 'docs/log.csv']);
  assert.equal(entries[0]!.data.toString(), 'hello');
  assert.ok(entries[1]!.data.equals(big));
});

test('extractZip: lies about size or content are rejected', () => {
  const data = Buffer.from('a'.repeat(1000));
  assert.throws(() => extractZip(makeZip([{ name: 'a.txt', data, crc: 12345 }])), /CRC mismatch/);
  assert.throws(() => extractZip(makeZip([{ name: 'a.txt', data, deflate: true, declaredSize: 10 }])), /declared size|size mismatch/);
  assert.throws(() => extractZip(makeZip([{ name: 'run.exe', data }])), FileTypeError, 'inspectZip rules still apply');
});
