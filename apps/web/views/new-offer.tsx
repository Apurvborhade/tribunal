'use client';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { isAddress, isErc6492Signature, parseErc6492Signature, type Hex } from 'viem';
import { getBytecode, sendCalls, signTypedData, waitForCallsStatus } from 'wagmi/actions';
import { acceptDomain, acceptTypes } from '@repo/contracts/eip712';
import { termsHash } from '@repo/shared/terms';
import { Private } from '../components/shell';
import { Problem, Skeleton, TxStatus } from '../components/ui';
import { api } from '../lib/api';
import { chain } from '../lib/env';
import { parseAmount, usdc } from '../lib/format';
import { usePublicConfig, useTx } from '../lib/hooks';
import { requireWallet } from '../lib/send';
import type { Offer, TermsDoc } from '../lib/types';
import { wagmiConfig } from '../lib/wagmi';

const FIELDS = ['title', 'description', 'deliverables', 'criteria', 'myName', 'clientName', 'client', 'amount', 'deadline'] as const;
type Field = (typeof FIELDS)[number];
type Form = Record<Field, string>;
const EMPTY = Object.fromEntries(FIELDS.map((f) => [f, ''])) as Form;
const DRAFT = 'tribunal:new-offer';

export function NewOfferView() {
  return <Private title="Sign in to write an offer">{(me) => <Editor key={me.address} me={me.address} />}</Private>;
}

/** The end of the chosen day, where the person is. */
const endOfDay = (d: string) => Math.floor(new Date(`${d}T23:59:00`).getTime() / 1000);
const localDate = (t: number) => { const d = new Date(t); return new Date(t - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10); };

function check(f: Form, me: string, max: bigint): Partial<Form> {
  const e: Partial<Form> = {};
  if (!f.title.trim()) e.title = 'Give the work a short name.';
  if (!f.description.trim()) e.description = 'Describe the work, so the client and any judge know what was agreed.';
  if (!f.myName.trim()) e.myName = 'Add the name your client knows you by.';
  if (!f.clientName.trim()) e.clientName = 'Add your client’s name.';
  const c = f.client.trim();
  if (!isAddress(c, { strict: false })) e.client = 'This should start with 0x and have 42 characters. Ask your client to copy it from their Account page.';
  else if (c.toLowerCase() === me.toLowerCase()) e.client = 'This is your own address. You need your client’s.';
  const a = parseAmount(f.amount);
  if (a === null || a === 0n) e.amount = 'Enter an amount, such as 400 or 99.50.';
  else if (a > max) e.amount = `The most one agreement can hold is ${usdc(max)}.`;
  const now = Date.now() / 1000;
  if (!f.deadline) e.deadline = 'Choose the day you’ll deliver by.';
  else if (endOfDay(f.deadline) < now + 3700) e.deadline = 'Choose a later day. There must be at least an hour left.';
  else if (endOfDay(f.deadline) > now + 365 * 86_400 - 60) e.deadline = 'Choose a day less than a year away.';
  return e;
}

function Editor({ me }: { me: `0x${string}` }) {
  const config = usePublicConfig();
  const router = useRouter();
  const qc = useQueryClient();
  const tx = useTx();
  const [f, setF] = useState<Form>(EMPTY);
  const [errors, setErrors] = useState<Partial<Form>>({});
  const form = useRef<HTMLFormElement>(null);

  // A link from the client ("ask for an offer") fills in their address. Otherwise bring back an unfinished draft.
  useEffect(() => {
    let draft: Partial<Form> = {};
    try { draft = JSON.parse(sessionStorage.getItem(DRAFT) ?? '{}') as Partial<Form>; } catch { /* unreadable draft: start clean */ }
    const client = new URLSearchParams(window.location.search).get('client');
    // eslint-disable-next-line react-hooks/set-state-in-effect -- browser-only state, read once after hydration
    setF({ ...EMPTY, ...draft, ...(client && isAddress(client, { strict: false }) ? { client } : {}) });
  }, []);

  if (config.error) return <Problem error={config.error} retry={() => config.refetch()} />;
  if (!config.data) return <Skeleton />;
  const { caps, contracts, paused } = config.data;
  const max = [BigInt(caps.offerMax), BigInt(caps.remainingCapacity)].reduce((a, b) => (a < b ? a : b));

  const set = (k: Field, v: string) => {
    const next = { ...f, [k]: v };
    setF(next);
    if (errors[k]) setErrors({ ...errors, [k]: undefined });
    try { sessionStorage.setItem(DRAFT, JSON.stringify(next)); } catch { /* private mode: no draft */ }
  };

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    const bad = check(f, me, max);
    setErrors(bad);
    const first = FIELDS.find((k) => bad[k]);
    if (first) { form.current?.querySelector<HTMLElement>(`[name=${first}]`)?.focus(); return; }

    await tx.run(async (say) => {
      const deliverables = f.deliverables.split('\n').map((s) => s.trim()).filter(Boolean);
      const terms: TermsDoc = {
        title: f.title.trim(), description: f.description.trim(),
        ...(deliverables.length ? { deliverables } : {}),
        ...(f.criteria.trim() ? { acceptanceCriteria: f.criteria.trim() } : {}),
        parties: { client: f.clientName.trim(), provider: f.myName.trim() },
      };
      const hash = termsHash(terms).hash;
      const stored = await api<{ termsHash: string }>('/terms', { method: 'POST', body: { terms } });
      // Sign only what we hashed ourselves, never a hash the server hands back.
      if (stored.termsHash !== hash) throw new Error('The terms changed on the way to the server. Nothing was signed. Try again.');

      const { address, connector } = await requireWallet(me);
      // A new smart wallet only exists on the network after its first transaction, and the contract can't
      // check its signature before that. An empty call to itself is enough to create it.
      if (connector.id === 'baseAccount' && !(await getBytecode(wagmiConfig, { address, chainId: chain.id }))) {
        say('Approve in your wallet: set up your account (first time only)');
        const { id } = await sendCalls(wagmiConfig, { chainId: chain.id, calls: [{ to: address, value: 0n }] });
        say('Setting up your account…');
        if ((await waitForCallsStatus(wagmiConfig, { id, timeout: 180_000 })).status !== 'success') throw new Error('Your account couldn’t be set up on this network. Try a different wallet.');
      }

      say('Sign the offer in your wallet. This is free and moves no money.');
      const amount = parseAmount(f.amount)!;
      const deadline = endOfDay(f.deadline);
      const nonce = BigInt(`0x${[...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('')}`);
      const client = f.client.trim().toLowerCase() as `0x${string}`;
      let signature: Hex = await signTypedData(wagmiConfig, {
        account: address, domain: acceptDomain(chain.id, contracts.vault), types: acceptTypes, primaryType: 'Accept',
        message: { client, provider: address, amount, deadline, termsHash: hash, nonce },
      });
      if (isErc6492Signature(signature)) signature = parseErc6492Signature(signature).signature;   // deployed above: the inner one is enough

      say('Saving the offer…');
      const offer = await api<Offer>('/offers', {
        method: 'POST', body: { client, amount: amount.toString(), deadline, termsHash: hash, nonce: nonce.toString(), signature },
      });
      try { sessionStorage.removeItem(DRAFT); } catch { /* nothing to clear */ }
      await qc.invalidateQueries({ queryKey: ['offers'] });
      router.push(`/offers/${offer.id}`);
    });
  }

  const field = (k: Field, label: string, hint: ReactNode, control: (p: { id: string; name: string; value: string; 'aria-invalid': boolean; 'aria-describedby': string; onChange: (e: { target: { value: string } }) => void }) => ReactNode) => (
    <div className={errors[k] ? 'field bad' : 'field'}>
      <label htmlFor={k}>{label}</label>
      {hint && <p className="note" id={`${k}-hint`}>{hint}</p>}
      {control({ id: k, name: k, value: f[k], 'aria-invalid': !!errors[k], 'aria-describedby': `${k}-hint ${k}-err`, onChange: (e) => set(k, e.target.value) })}
      <p className="err" id={`${k}-err`}>{errors[k]}</p>
    </div>
  );

  return (
    <div className="center">
      <h1>New offer</h1>
      <p className="sub">You are the provider. Once you sign, the terms are fixed, so be specific: if there is a dispute, the judges read exactly this.</p>
      {paused && <p className="banner" role="alert">New agreements are paused right now. You can write your offer, but not send it.</p>}
      <form ref={form} className="sheet pad form" onSubmit={submit} noValidate>
        <fieldset disabled={tx.busy}>
          <h2>The work</h2>
          {field('title', 'Name of the work', null, (p) => <input {...p} type="text" maxLength={200} placeholder="Logo and brand guide" />)}
          {field('description', 'What you’ll do', 'Say what is included, and anything that isn’t.', (p) => <textarea {...p} rows={6} maxLength={20000} />)}
          {field('deliverables', 'What you’ll hand over (optional)', 'One item per line.', (p) => <textarea {...p} rows={3} maxLength={5000} placeholder={'Logo as SVG and PNG\nBrand guide as PDF'} />)}
          {field('criteria', 'How the client can tell it’s done (optional)', 'For example: the logo is readable at 16 pixels.', (p) => <textarea {...p} rows={3} maxLength={5000} />)}
          <h2>The two of you</h2>
          <div className="pair">
            {field('myName', 'Your name', null, (p) => <input {...p} type="text" maxLength={80} autoComplete="name" />)}
            {field('clientName', 'Client’s name', null, (p) => <input {...p} type="text" maxLength={80} autoComplete="off" />)}
          </div>
          {field('client', 'Client’s address', 'Only this address can accept the offer. Your client copies it from their Account page.', (p) => <input {...p} type="text" className="mono" spellCheck={false} autoComplete="off" placeholder="0x…" />)}
          <h2>Price and deadline</h2>
          <div className="pair">
            {field('amount', 'Price in USDC', `One USDC is about one US dollar. Up to ${usdc(max)}.`, (p) => <input {...p} type="text" inputMode="decimal" autoComplete="off" placeholder="400" />)}
            {field('deadline', 'Deliver by', 'Until the end of this day, your time.', (p) => <input {...p} type="date" min={localDate(Date.now())} max={localDate(Date.now() + 364 * 86_400_000)} />)}
          </div>
        </fieldset>
        <div className="form-end">
          <button type="submit" className="btn" disabled={tx.busy || paused}>Sign the offer</button>
          <TxStatus state={tx.state} />
        </div>
      </form>
    </div>
  );
}
