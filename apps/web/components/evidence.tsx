'use client';
import { useRef, useState } from 'react';
import { api } from '../lib/api';
import { fileSize } from '../lib/format';
import { sendAndSay, settle, useTx } from '../lib/hooks';
import type { Agreement, EvidenceItem, PublicConfig } from '../lib/types';
import { vaultAbi } from '../lib/vault-abi';
import { TxStatus } from './ui';

// Browsers leave `type` empty for some of these, so fall back to the extension.
const BY_EXT: Record<string, string> = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', zip: 'application/zip' };
const mimeOf = (f: File, allowed: string[]) => {
  const guess = BY_EXT[f.name.split('.').pop()?.toLowerCase() ?? ''];
  return allowed.includes(f.type) ? f.type : guess && allowed.includes(guess) ? guess : null;
};
const sha256 = async (b: Blob) => `0x${[...new Uint8Array(await crypto.subtle.digest('SHA-256', await b.arrayBuffer()))].map((x) => x.toString(16).padStart(2, '0')).join('')}`;

async function upload(id: string, kind: 'file' | 'statement', blob: Blob, filename: string, mime: string) {
  const slot = await api<{ upload: { url: string } }>(`/agreements/${id}/evidence`, { method: 'POST', body: { kind, mime, size: blob.size, filename } });
  const [local, stored] = await Promise.all([sha256(blob), api<{ sha256: string }>(slot.upload.url, { method: 'PUT', bytes: blob })]);
  // Our own fingerprint goes on the contract. If the server's differs, the file was damaged on the way.
  if (local !== stored.sha256) throw new Error('The file was damaged on the way. Upload it again.');
  return local;
}

const commit = (a: Agreement, vault: `0x${string}`, hashes: string[], say: (t: string) => void) =>
  sendAndSay(a[a.role], hashes.map((h) => ({ to: vault, abi: vaultAbi, functionName: 'commitEvidence', args: [BigInt(a.id), h], what: 'submit it to the judges' })), say);
const committed = (a: Agreement, hashes: string[]) =>
  settle(() => api<Agreement>(`/agreements/${a.id}`), (x) => hashes.every((h) => x.evidence.some((e) => e.mine && e.sha256 === h && e.status === 'committed')));

/** In a dispute, a file only counts once its fingerprint is on the contract. While delivering, it is just shared. */
export function AddEvidence({ agreement: a, config, delivery, onDone }: { agreement: Agreement; config: PublicConfig; delivery: boolean; onDone: () => Promise<unknown> }) {
  const tx = useTx();
  const [file, setFile] = useState<File | null>(null);
  const [text, setText] = useState('');
  const [problem, setProblem] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const { maxFileBytes, mimeTypes } = config.evidence;

  function choose(f: File | null) {
    setProblem(undefined); tx.reset();
    if (f && f.size === 0) setProblem('This file is empty.');
    else if (f && f.size > maxFileBytes) setProblem(`This file is ${fileSize(f.size)}. The most allowed is ${fileSize(maxFileBytes)}.`);
    else if (f && !mimeOf(f, mimeTypes)) setProblem('Use a PDF, image, text, CSV or ZIP file.');
    else { setFile(f); return; }
    setFile(null);
    if (input.current) input.current.value = '';
  }

  const add = async (kind: 'file' | 'statement') => {
    const ok = await tx.run(async (say) => {
      say('Uploading…');
      const hash = kind === 'file'
        ? await upload(a.id, 'file', file!, file!.name, mimeOf(file!, mimeTypes)!)
        : await upload(a.id, 'statement', new Blob([text.trim()], { type: 'text/plain' }), 'statement.txt', 'text/plain');
      if (!delivery) {
        try { await commit(a, config.contracts.vault, [hash], say); }
        catch (e) { await onDone(); throw e; }   // it is uploaded: the page then offers to submit it
        say('Submitted. Updating this page…');
        await committed(a, [hash]);
      }
      await onDone();
    });
    if (ok && kind === 'file') choose(null);
    if (ok && kind === 'statement') setText('');
  };

  return (
    <section className="sheet pad add">
      <div>
        <h2>{delivery ? 'Share the finished files' : 'Add a file'}</h2>
        <p className="note" id="file-hint">PDF, image, text, CSV or ZIP, up to {fileSize(maxFileBytes)}.{delivery ? ' The client can download it here.' : ''}</p>
        <input ref={input} type="file" aria-label="File" aria-describedby="file-hint" accept={Object.keys(BY_EXT).map((x) => `.${x}`).join(',')} disabled={tx.busy} onChange={(e) => choose(e.target.files?.[0] ?? null)} />
        {problem && <p className="err" role="alert">{problem}</p>}
        <button type="button" className="btn" disabled={!file || tx.busy} onClick={() => add('file')}>{delivery ? 'Share this file' : 'Submit this file'}</button>
      </div>
      {!delivery && (
        <div>
          <h2><label htmlFor="statement">Write your side</label></h2>
          <p className="note">Say what happened, in order. Mention files by their label, such as {a.role === 'client' ? 'C3' : 'P3'}.</p>
          <textarea id="statement" rows={5} maxLength={20000} value={text} disabled={tx.busy} onChange={(e) => setText(e.target.value)} />
          <button type="button" className="btn" disabled={!text.trim() || tx.busy} onClick={() => add('statement')}>Submit this statement</button>
        </div>
      )}
      <TxStatus state={tx.state} />
    </section>
  );
}

/** Files uploaded but never put on the contract: the judges would ignore them, so say so and fix it in one go. */
export function CommitPending({ agreement: a, files, vault, onDone }: { agreement: Agreement; files: EvidenceItem[]; vault: `0x${string}`; onDone: () => Promise<unknown> }) {
  const tx = useTx();
  const many = files.length > 1;
  return (
    <section className="sheet pad attention">
      <h2>{many ? `${files.length} of your files aren’t` : 'One of your files isn’t'} submitted yet</h2>
      <p>{files.map((f) => f.filename).join(', ')}. The judges only read files you submit.</p>
      <button type="button" className="btn" disabled={tx.busy} onClick={() => tx.run(async (say) => {
        const hashes = files.map((f) => f.sha256);
        await commit(a, vault, hashes, say);
        say('Submitted. Updating this page…');
        await committed(a, hashes);
        await onDone();
      })}>Submit {many ? 'them' : 'it'}</button>
      <TxStatus state={tx.state} />
    </section>
  );
}
