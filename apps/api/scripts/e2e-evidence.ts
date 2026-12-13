// Evidence upload / confirm / download against the real local stack.
// Start the API with EVIDENCE_MAX_PARTY_BYTES=300000 so the quota check is reachable.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import pg from 'pg';
import { expect } from './_client.js';
import { VAULT, clientAcct, createAgreements, loggedIn, providerAcct, send, vaultAbi, waitFor } from './_chain.js';

const sha = (b: Buffer) => '0x' + createHash('sha256').update(b).digest('hex');
const BLOB_DIR = process.env.BLOB_DIR ?? '.data/blobs';

function zipOf(files: Record<string, string>) {          // tiny stored zip
  const locals: Buffer[] = []; const cds: Buffer[] = []; let off = 0;
  for (const [n, d] of Object.entries(files)) {
    const name = Buffer.from(n); const data = Buffer.from(d);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt32LE(crc32(data), 14);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt32LE(crc32(data), 16);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, name, data); cds.push(ch, name); off += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(cds); const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(cds.length / 2, 8); e.writeUInt16LE(cds.length / 2, 10);
  e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, e]);
}

const { p, c, s } = await loggedIn();
const [a] = await createAgreements(p, c, 1, 'Evidence job') as [bigint];
await waitFor(async () => (await c.call('GET', `/agreements/${a}`)).status === 200, 'indexer');
console.log('\n=== checks');

// ---- window
const early = await p.upload(a, 'text/plain', Buffer.from('too early'));
expect(early.slot.status === 409 && early.slot.json.error === 'evidence_window_closed', 'Funded: upload refused');
await send(providerAcct, VAULT, vaultAbi, 'markDelivered', [a]);
await waitFor(async () => (await c.call('GET', `/agreements/${a}`)).json.state === 'Delivered', 'Delivered indexed');

// ---- happy path: PDF
const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from('SECRET-DELIVERY-PROOF '.repeat(500))]);
const up = await p.upload(a, 'application/pdf', pdf, '../../etc/proof.pdf');
expect(up.put!.status === 200 && up.put!.json.sha256 === sha(pdf), 'PDF uploaded; server hash == local hash');
expect(JSON.stringify(up.put!.json.commit.args) === JSON.stringify([String(a), sha(pdf)]), 'commit instructions returned');
const eid = up.slot.json.id;

const ok = await p.call('POST', `/agreements/${a}/evidence/${eid}/complete`, { sha256: sha(pdf) });
expect(ok.status === 200, 'complete with matching hash');
const mism = await p.call('POST', `/agreements/${a}/evidence/${eid}/complete`, { sha256: sha(Buffer.from('x')) });
expect(mism.status === 409 && mism.json.error === 'hash_mismatch', 'complete with wrong hash -> 409');
expect((await p.put(up.slot.json.upload.url, pdf)).json.error === 'evidence_not_pending', 'second PUT to same slot -> 409');

// ---- encrypted at rest
const blob = await readFile(join(BLOB_DIR, 'evidence', String(a), eid));
expect(!blob.includes(Buffer.from('SECRET-DELIVERY-PROOF')) && !blob.includes(Buffer.from('%PDF')), 'blob on disk is ciphertext');
const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
const { rows: [r] } = await db.query('select filename, wrapped_key, iv, tag from app.evidence where id=$1', [eid]);
expect(r.filename === 'proof.pdf', 'filename sanitised (path stripped)');
expect(r.wrapped_key.startsWith('local:v1:') && r.iv && r.tag, 'DB holds only the wrapped key + iv + tag');

// ---- rejections
const exe = await p.upload(a, 'application/pdf', Buffer.from('MZ\x90\x00 this is an exe'));
expect(exe.put!.status === 422 && exe.put!.json.error === 'evidence_rejected', 'exe disguised as PDF rejected');
const short = await p.upload(a, 'text/plain', Buffer.from('half'), 'f', 100);
expect(short.put!.status === 422, 'fewer bytes than declared rejected');
const long = await p.upload(a, 'text/plain', Buffer.from('much longer than declared'), 'f', 5);
expect(long.put!.status === 422, 'more bytes than declared rejected');
const nul = await p.upload(a, 'text/plain', Buffer.from('bin\x00ary'));
expect(nul.put!.status === 422, 'text with NUL bytes rejected');
const csv = await p.upload(a, 'text/csv', Buffer.from('a,b\n1,ü\n'));
expect(csv.put!.status === 200, 'valid UTF-8 CSV accepted');
const zipOk = await p.upload(a, 'application/zip', zipOf({ 'notes.txt': 'hello', 'scan.pdf': '%PDF-' }));
expect(zipOk.put!.status === 200, 'zip of allowed files accepted');
const zipBad = await p.upload(a, 'application/zip', zipOf({ 'notes.txt': 'hi', 'payload.exe': 'MZ' }));
expect(zipBad.put!.status === 422 && /payload\.exe/.test(zipBad.put!.json.message), 'zip containing .exe rejected');
const detailP = await p.call('GET', `/agreements/${a}`);
expect(detailP.json.evidence.length === 3, 'rejected uploads never listed (pdf, csv, zip remain)');

// ---- auth around uploads
const slot = await p.call('POST', `/agreements/${a}/evidence`, { kind: 'file', mime: 'text/plain', size: 3, filename: 'x' });
expect((await p.put(slot.json.upload.url, Buffer.from('abc'), { csrf: false })).status === 403, 'PUT without CSRF -> 403');
expect((await p.put(slot.json.upload.url, Buffer.from('abc'), { contentType: 'text/plain' })).status === 415, 'wrong content-type -> 415');
expect((await c.put(slot.json.upload.url, Buffer.from('abc'))).status === 404, "client cannot fill the provider's slot");
expect((await s.call('POST', `/agreements/${a}/evidence`, { kind: 'file', mime: 'text/plain', size: 3, filename: 'x' })).status === 403, 'stranger cannot upload');
const huge = await p.call('POST', `/agreements/${a}/evidence`, { kind: 'file', mime: 'application/pdf', size: 26 * 1024 * 1024, filename: 'x' });
expect(huge.status === 400, '> 25 MB declared -> 400');
const quota = await p.call('POST', `/agreements/${a}/evidence`, { kind: 'file', mime: 'application/pdf', size: 290_000, filename: 'x' });
expect(quota.status === 413 && quota.json.error === 'evidence_quota_exceeded', 'per-party quota enforced');

// ---- visibility before dispute
const clientNote = Buffer.from('client private note');
const cu = await c.upload(a, 'text/plain', clientNote);
const dl = await c.download(`/agreements/${a}/evidence/${eid}`);
expect(dl.status === 200 && dl.body.equals(pdf), "client downloads provider's delivery proof, bytes identical");
expect(dl.headers.get('x-evidence-sha256') === sha(pdf) && /attachment/.test(dl.headers.get('content-disposition')!), 'download headers');
expect((await p.download(`/agreements/${a}/evidence/${cu.slot.json.id}`)).status === 404, "provider cannot see client's file before dispute");
expect((await s.download(`/agreements/${a}/evidence/${eid}`)).status === 403, 'stranger cannot download');

// ---- dispute opens: both sides visible, commits show on chain
await send(clientAcct, VAULT, vaultAbi, 'openDispute', [a]);
await send(providerAcct, VAULT, vaultAbi, 'commitEvidence', [a, sha(pdf)]);
await send(clientAcct, VAULT, vaultAbi, 'commitEvidence', [a, sha(clientNote)]);
await waitFor(async () => (await c.call('GET', `/agreements/${a}`)).json.evidence.filter((e: any) => e.status === 'committed').length === 2, 'commits indexed');
const after = await p.download(`/agreements/${a}/evidence/${cu.slot.json.id}`);
expect(after.status === 200 && after.body.equals(clientNote), "after dispute: provider can read client's file");
const committed = (await p.call('GET', `/agreements/${a}`)).json.evidence.filter((e: any) => e.status === 'committed');
expect(committed.length === 2 && committed.every((e: any) => e.committedTx), 'committed files carry the tx hash');

// ---- audit + tamper detection
const { rows: audit } = await db.query("select action, actor from app.audit_log where agreement_id=$1 and action='evidence.download'", [String(a)]);
expect(audit.length === 2, 'every download is in audit_log');
const path = join(BLOB_DIR, 'evidence', String(a), eid);
const tampered = Buffer.from(blob); tampered[10]! ^= 0xff; await writeFile(path, tampered);
expect((await c.download(`/agreements/${a}/evidence/${eid}`)).status === 500, 'tampered ciphertext is never served');
await writeFile(path, blob);
await db.end();

console.log('\nALL EVIDENCE CHECKS PASSED');
