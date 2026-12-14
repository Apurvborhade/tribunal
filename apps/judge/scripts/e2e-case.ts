// Case builder against the local stack (anvil + Ponder + API + change-feed worker).
// The judge reads the same blob store and master key as the API: run with the API's BLOB_DIR and EVIDENCE_MASTER_KEY.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { and, eq, sql } from 'drizzle-orm';
import { parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { verdictDomain, verdictTypes } from '@repo/contracts';
import { auditLog, cases, createDb, judgeRuns, storeOpinion, transitionCase } from '@repo/db';
import { LocalKeyWrapper } from '@repo/shared';
import { FsBlobStore } from '@repo/storage';
import { CHAIN_ID, expect } from '../../api/scripts/_client.js';
import { USDC, VAULT, clientAcct, createAgreements, loggedIn, providerAcct, pub, send, strangerAcct, vaultAbi } from '../../api/scripts/_chain.js';
import { buildCase, CaseBuildError } from '../src/case.js';
import { FakeJudge } from '../src/model.js';
import { PROMPT_VERSION } from '../src/prompt.js';
import { recordJudgeRun, runJudge } from '../src/run.js';

const BLOB_DIR = process.env.BLOB_DIR!;
const EXECUTOR = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512' as Address;
const COURT = '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0' as Address;
const signer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');   // anvil 0, local only
const { db, pool } = createDb(process.env.DATABASE_URL!);
const deps = { db, store: new FsBlobStore(BLOB_DIR), keys: new LocalKeyWrapper(Buffer.from(process.env.EVIDENCE_MASTER_KEY!, 'base64')) };
const sha = (b: Buffer) => '0x' + createHash('sha256').update(b).digest('hex');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
function zip(files: Record<string, Buffer>): Buffer {
  const locals: Buffer[] = []; const central: Buffer[] = []; let off = 0;
  for (const [name, data] of Object.entries(files)) {
    const n = Buffer.from(name); const crc = crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, n, data); central.push(ch, n); off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central); const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

async function until<T>(what: string, fn: () => Promise<T | undefined | false>): Promise<T> {
  await pub.request({ method: 'anvil_mine' as any, params: ['0x5'] as any });
  for (let i = 0; i < 60; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 500)); }
  throw new Error(`timed out waiting for: ${what}`);
}
const getCase = async (id: bigint, round: number) =>
  (await db.select().from(cases).where(and(eq(cases.agreementId, id), eq(cases.round, round))))[0];

const { p, c } = await loggedIn();
type Api = typeof p;
/** Upload through the API, confirm, and (unless commit=false) commit the hash on chain. Returns the evidence id. */
async function submit(who: Api, acct: typeof clientAcct, a: bigint, mime: string, data: Buffer, filename: string, commit = true) {
  const up = await who.upload(a, mime, data, filename);
  if (up.put?.status !== 200) throw new Error(`upload ${filename} failed: ${JSON.stringify(up.put?.json)}`);
  const id = up.slot.json.id as string;
  await who.call('POST', `/agreements/${a}/evidence/${id}/complete`, { sha256: sha(data) });
  if (commit) await send(acct, VAULT, vaultAbi, 'commitEvidence', [a, sha(data)]);
  return id;
}

const [a] = await createAgreements(p, c, 1, 'Logo design') as [bigint];
await send(providerAcct, VAULT, vaultAbi, 'markDelivered', [a]);
await send(clientAcct, VAULT, vaultAbi, 'openDispute', [a]);
await until('round-1 case', () => getCase(a, 1));

console.log('\n=== evidence');
const notes = await submit(c, clientAcct, a, 'text/plain', Buffer.from('The PNG version was never delivered.'), 'complaint.txt');
const shot = await submit(c, clientAcct, a, 'image/png', PNG, 'inbox.png');
const bundle = await submit(p, providerAcct, a, 'application/zip', zip({ 'delivery.md': Buffer.from('# Sent SVG and PNG on 2 Dec'), 'receipt.png': PNG, 'fake.jpg': Buffer.from('<html>') }), 'delivery.zip');
const tampered = await submit(p, providerAcct, a, 'text/plain', Buffer.from('original words'), 'statement.txt');
const uncommitted = await submit(c, clientAcct, a, 'text/plain', Buffer.from('never committed'), 'draft.txt', false);
expect(true, 'four files committed, one only uploaded');

// Close the window at the current chain time, then commit one more file: it lands after the deadline.
const now = Number((await pub.getBlock()).timestamp);
await db.update(cases).set({ evidenceDeadline: new Date(now * 1000) }).where(and(eq(cases.agreementId, a), eq(cases.round, 1)));
await pub.request({ method: 'evm_increaseTime' as any, params: [60] as any });   // a commit exactly at the deadline is on time
const late = await submit(c, clientAcct, a, 'text/plain', Buffer.from('one more thing'), 'late.txt');
await until('all commits applied by the feed', async () =>
  (await pool.query(`select count(*)::int n from app.evidence where agreement_id = $1 and status = 'committed'`, [a])).rows[0].n === 5);

// Corrupt one file's ciphertext on disk.
const blobPath = join(BLOB_DIR, 'evidence', String(a), tampered);
const blob = await readFile(blobPath); blob[blob.length - 1]! ^= 0xff; await writeFile(blobPath, blob);

console.log('\n=== round 1 build');
const auditBefore = (await db.select({ n: sql<number>`count(*)::int` }).from(auditLog).where(eq(auditLog.action, 'evidence.judge_read')))[0]!.n;
const b1 = await buildCase(deps, a, 1);
const ids = b1.manifest.evidence.map((e) => e.evidenceId);
expect(JSON.stringify(ids) === JSON.stringify([notes, shot, bundle]), 'judged: the three committed, intact, on-time files, in commit order');
expect(b1.manifest.evidence.map((e) => e.party).join() === 'client,client,provider', 'each file labelled with its party');
const why = Object.fromEntries(b1.manifest.excluded.map((x) => [x.evidenceId, x.reason]));
expect(why[tampered] === 'failed integrity check', 'tampered file excluded: failed integrity check');
expect(why[late] === 'committed after the evidence deadline', 'late file excluded: committed after the deadline');
expect(!ids.includes(uncommitted) && !why[uncommitted], 'uploaded-but-uncommitted file is not part of the case at all');

const parts = b1.documents.flatMap((doc) => doc.parts.map((x) => `${x.type}:${x.source}`));
expect(JSON.stringify(parts) === JSON.stringify(['text:complaint.txt', 'image:inbox.png', 'text:delivery.zip/delivery.md', 'image:delivery.zip/receipt.png']), `parts: ${parts.join(', ')}`);
expect(b1.manifest.evidence[2]!.parts.some((n) => n.source === 'delivery.zip/fake.jpg' && n.skipped === 'content does not match its type'), 'disguised zip entry skipped and noted');
expect((b1.documents[0]!.parts[0] as { text: string }).text === 'The PNG version was never delivered.', 'decrypted text is exact');
expect((b1.terms as { title: string }).title === 'Logo design', 'terms attached');
expect(b1.manifest.client === clientAcct.address.toLowerCase() && b1.manifest.amount === '500', 'parties and amount from chain');

const again = await buildCase(deps, a, 1);
expect(again.manifestHash === b1.manifestHash, `rebuild gives the same manifest hash ${b1.manifestHash.slice(0, 12)}...`);
const auditAfter = (await db.select({ n: sql<number>`count(*)::int` }).from(auditLog).where(eq(auditLog.action, 'evidence.judge_read')))[0]!.n;
expect(auditAfter - auditBefore === 8, 'every read audited (4 per build, including the failed one)');
expect(!JSON.stringify(b1.manifest).includes('never delivered'), 'manifest holds no evidence content');

console.log('\n=== judge runs (fake panel)');
const fake = new FakeJudge({ script: { 2: 'invalid' } });
const runs = await Promise.all([0, 1, 2].map((seat) => runJudge(fake, b1, seat)));
for (const r of runs) await recordJudgeRun(db, b1, 1, 'panel', r);
const rows = await db.select().from(judgeRuns).where(and(eq(judgeRuns.agreementId, a), eq(judgeRuns.round, 1))).orderBy(judgeRuns.seat);
expect(rows.map((r) => `${r.seat}:${r.status}:${r.clientPct}`).join() === '0:ok:67,1:ok:67,2:invalid:null', `runs recorded: ${rows.map((r) => `${r.seat}:${r.status}:${r.clientPct}`).join(' ')}`);
expect(rows.every((r) => r.manifestHash === b1.manifestHash && r.promptVersion === PROMPT_VERSION && r.model === 'fake-judge'), 'each run records the manifest hash, prompt version and model');
expect(rows[2]!.rawText === '{"clientPct": "most of it"}' && /clientPct/.test(rows[2]!.error ?? ''), 'invalid run keeps the raw answer and the reason');
expect(JSON.stringify((rows[0]!.output as { findings: { evidence: string[] }[] }).findings[0]!.evidence) === '["E1","E2","E3"]', 'output cites the evidence labels');

console.log('\n=== appeal build');
const hash = await storeOpinion(db, {
  version: 1, agreementId: a.toString(), round: 1, clientPct: 30, termsHash: b1.manifest.termsHash,
  summary: 'Mostly delivered.', reasoning: 'SVG delivered, PNG disputed.', findings: [], evidenceConsidered: [],
  issuedAt: new Date().toISOString(),
}, 'test:judge');
await transitionCase(db, a, 1, 'waiting_evidence', 'ready');
await transitionCase(db, a, 1, 'ready', 'judging');
await transitionCase(db, a, 1, 'judging', 'opinion_stored', { clientPct: 30, reasoningHash: hash });
const execAbi = parseAbi(['struct Verdict { uint256 agreementId; uint8 round; uint8 clientPct; bytes32 reasoningHash; uint48 validUntil; }', 'function submitVerdict(Verdict verdict, bytes signature)']);
const verdict = { agreementId: a, round: 1, clientPct: 30, reasoningHash: hash as Hex, validUntil: Number((await pub.getBlock()).timestamp) + 3600 };
await send(strangerAcct, EXECUTOR, execAbi, 'submitVerdict', [verdict, await signer.signTypedData({ domain: verdictDomain(CHAIN_ID, EXECUTOR), types: verdictTypes, primaryType: 'Verdict', message: verdict })]);
const courtAbi = parseAbi(['function appeal(uint256 id)', 'function bondFor(uint256) view returns (uint256)']);
const usdcAbi = parseAbi(['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)']);
const bond = await pub.readContract({ address: COURT, abi: courtAbi, functionName: 'bondFor', args: [500n] });
await send(providerAcct, USDC, usdcAbi, 'mint', [providerAcct.address, bond]);
await send(providerAcct, USDC, usdcAbi, 'approve', [COURT, bond]);
await send(providerAcct, COURT, courtAbi, 'appeal', [a], { gas: 400_000n });   // estimate can come up short on anvil
await until('round-2 case', () => getCase(a, 2));
await until('Appealed event indexed', async () =>
  (await pool.query(`select 1 from chain.agreement_event where agreement_id = $1 and kind = 'Appealed'`, [a])).rowCount === 1);

const b2 = await buildCase(deps, a, 2);
expect(b2.priorOpinion?.clientPct === 30 && b2.manifest.priorOpinionHash === hash, 'round-1 opinion attached, by its on-chain hash');
expect(b2.manifest.appellant === providerAcct.address.toLowerCase(), 'appellant recorded (provider)');
expect(JSON.stringify(b2.manifest.evidence.map((e) => e.evidenceId)) === JSON.stringify(ids), 'same evidence record as round 1');
expect(b2.manifest.evidenceDeadline === b1.manifest.evidenceDeadline, 'appeal uses the round-1 cutoff (late file stays out)');
expect(b2.manifestHash !== b1.manifestHash, 'different round, different manifest hash');

console.log('\n=== cases that cannot be built');
const codeOf = async (f: () => Promise<unknown>) => { try { await f(); return 'built'; } catch (e) { return e instanceof CaseBuildError ? e.code : String(e); } };
await pool.query(`update app.opinions set canonical = replace(canonical, 'Mostly', 'Fully') where reasoning_hash = $1`, [hash]);
let code = await codeOf(() => buildCase(deps, a, 2));
expect(code === 'prior_opinion_missing', `appeal whose round-1 opinion no longer verifies -> ${code}`);
code = await codeOf(() => buildCase(deps, 999_999n, 1));
expect(code === 'case_missing', 'unknown case -> case_missing');

await pool.end();
console.log('\nALL CASE BUILDER CHECKS PASSED');
