'use client';
import { useQueryClient } from '@tanstack/react-query';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { AddEvidence, CommitPending } from '../components/evidence';
import { Private } from '../components/shell';
import { Terms } from '../components/terms';
import { ConfirmButton, Label, Problem, Skeleton, SplitBar, TxStatus } from '../components/ui';
import { ApiFailure, api } from '../lib/api';
import { API_URL, txUrl } from '../lib/env';
import { exhibits, type Exhibit } from '../lib/exhibits';
import { day, dayTime, fileSize, partyNames, shortAddress, usdc } from '../lib/format';
import { sendAndSay, settle, useAgreement, useCase, useNow, usePublicConfig, useTx } from '../lib/hooks';
import { nextStep, type ActionId } from '../lib/next-step';
import type { Agreement, Case, Role } from '../lib/types';
import { vaultAbi } from '../lib/vault-abi';

export function AgreementView() {
  const { id } = useParams<{ id: string }>();
  return <Private title="Sign in to see this agreement">{(me) => <Loaded key={id} id={id} me={me.address} />}</Private>;
}

/** Contract call behind each button. `ready` is the only one that is not a transaction. */
const CALL: Partial<Record<ActionId, [fn: string, what: string]>> = {
  deliver: ['markDelivered', 'mark the work as delivered'],
  release: ['release', 'release the payment'],
  dispute: ['openDispute', 'open a dispute'],
  claimAfterReview: ['claimAfterReview', 'send the payment'],
  refundUndelivered: ['refundUndelivered', 'take the money back'],
  timeoutSplit: ['timeoutSplit', 'split the money'],
  settleRuling: ['settleRuling', 'pay out the ruling'],
};

function Loaded({ id, me }: { id: string; me: string }) {
  const q = useAgreement(id, true);
  const a = q.data;
  const kase = useCase(id, a?.state);
  const config = usePublicConfig();
  const now = useNow();
  const qc = useQueryClient();
  const router = useRouter();
  const tx = useTx();
  const marked = useMarked(!!a && !!config.data);
  // The other person may have just acted: keep the list beside this page saying the same thing.
  const state = a?.state;
  useEffect(() => { if (state) void qc.invalidateQueries({ queryKey: ['agreements'] }); }, [state, qc]);

  if (q.error && !a) {
    if (q.error instanceof ApiFailure && [400, 403, 404].includes(q.error.status)) {
      return <div className="sheet pad problem"><h1>You can’t open this agreement</h1><p>{q.error.status === 403 ? `Only its client and provider can see it. You’re signed in as ${shortAddress(me)}.` : 'It doesn’t exist, or it was made a moment ago and isn’t listed yet.'}</p></div>;
    }
    return <Problem error={q.error} retry={() => q.refetch()} />;
  }
  if (config.error) return <Problem error={config.error} retry={() => config.refetch()} />;
  const disputed = a?.state === 'Disputed' || a?.state === 'Appealed';
  if (!a || !config.data || (disputed && kase.isPending)) return <Skeleton />;
  if (disputed && kase.error && !kase.data) return <Problem error={kase.error} retry={() => kase.refetch()} />;

  const names = partyNames(a.terms, a);
  const round = kase.data?.rounds.at(-1) ?? null;
  const step = nextStep(a, names, config.data.windows, round, now);
  const items = exhibits(a);
  const refresh = () => Promise.all(['agreement', 'case', 'agreements'].map((k) => qc.invalidateQueries({ queryKey: [k] })));

  const act = (action: ActionId) => {
    if (action === 'readRuling') { router.push(`/agreements/${id}/ruling/${a.settleReason === 'AppealRuling' ? 2 : 1}`); return; }
    void tx.run(async (say) => {
      if (action === 'ready') {
        say('Telling the judges…');
        await api(`/agreements/${id}/case/ready`, { method: 'POST' });
      } else {
        const [functionName, what] = CALL[action]!;
        await sendAndSay(me, [{ to: config.data!.contracts.vault, abi: vaultAbi, functionName, args: [BigInt(id)], what }], say);
        say('Done. Updating this page…');
        await settle(() => api<Agreement>(`/agreements/${id}`), (x) => x.state !== a.state);
      }
      await refresh();
    });
  };

  const pending = a.evidence.filter((e) => e.mine && e.status === 'uploaded');
  const side = (r: Role) => (
    <div className={`side ${r}`}>
      <h2 className="tab">{a.role === r ? 'You' : names[r]}, the {r}</h2>
      <ul className="sheet records">{items.filter((x) => x.side === r).map((x) => <Record key={x.label} x={x} a={a} marked={marked === x.label} disputed={a.state !== 'Funded' && a.state !== 'Delivered'} />)}</ul>
    </div>
  );

  return (
    <>
      <h1>{a.title ?? `Agreement ${id}`}</h1>
      <p className="sub">You are the {a.role}. {a.role === 'client' ? `${names.provider} is the provider` : `${names.client} is the client`}.</p>
      <section className="sheet now" aria-labelledby="now">
        <div>
          <h2 id="now">{step.heading}</h2>
          <p>{step.body}</p>
          {step.actions.length > 0 && <div className="row-actions">{step.actions.map((x) => <ConfirmButton key={a.state + x.id} label={x.label} confirm={x.confirm} quiet={x.quiet} disabled={tx.busy} onGo={() => act(x.id)} />)}</div>}
          <TxStatus state={tx.state} />
        </div>
        <p className="amt">{usdc(a.amount)}<small>{a.state === 'Resolved' ? 'paid out' : 'held by the contract'}</small></p>
        {(a.state === 'Ruled' || a.state === 'Appealed' || a.state === 'Resolved') && a.clientPct !== null && (
          <div className="now-wide"><SplitBar amount={a.amount} clientPct={a.clientPct} names={names} /></div>
        )}
      </section>
      {step.evidence !== 'closed' && <AddEvidence agreement={a} config={config.data} delivery={step.evidence === 'delivery'} onDone={refresh} />}
      {step.evidence === 'open' && pending.length > 0 && <CommitPending agreement={a} files={pending} vault={config.data.contracts.vault} onDone={refresh} />}
      <section className="sides" aria-label="What each side has done">{side('client')}{side('provider')}</section>
      {round && <CaseFacts c={kase.data!} names={names} />}
      <section className="sheet pad" id="terms">
        <h2>The terms</h2>
        <dl className="facts"><div><dt>Deliver by</dt><dd>{dayTime(a.deadline)}</dd></div></dl>
        {a.terms ? <Terms terms={a.terms} /> : <p>The text of these terms isn’t stored here. Their fingerprint on the contract is <span className="mono">{a.termsHash}</span>.</p>}
      </section>
    </>
  );
}

/** A ruling links to #P3. Find that record once it exists, bring it into view and mark it. */
function useMarked(ready: boolean) {
  const [hash, setHash] = useState('');
  useEffect(() => {
    const read = () => setHash(/^#([CP]\d+)$/.exec(window.location.hash)?.[1] ?? '');
    read();
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, []);
  useEffect(() => { if (ready && hash) { const el = document.getElementById(hash); el?.scrollIntoView({ block: 'center' }); el?.focus({ preventScroll: true }); } }, [ready, hash]);
  return hash;
}

function Record({ x, a, marked, disputed }: { x: Exhibit; a: Agreement; marked: boolean; disputed: boolean }) {
  const waiting = disputed && x.file && x.file.status !== 'committed';
  return (
    <li id={x.label} tabIndex={-1} className={marked ? 'marked' : ''}>
      <Label side={x.side}>{x.label}</Label>
      <div>
        <span className="t">{x.file?.kind === 'statement' ? 'Written statement' : x.title}</span>
        <small>{day(x.at)}{x.file ? `, ${fileSize(x.file.size)}` : ''}{waiting ? <b className="warn"> Not submitted, so the judges can’t see it</b> : null}</small>
      </div>
      <div className="links">
        {x.terms && <a href="#terms">Read</a>}
        {x.file && <a href={`${API_URL}/agreements/${a.id}/evidence/${x.file.id}`}>Download</a>}
        {!x.file && x.tx && <a href={txUrl(x.tx)} target="_blank" rel="noreferrer">Receipt</a>}
      </div>
    </li>
  );
}

function CaseFacts({ c, names }: { c: Case; names: Record<Role, string> }) {
  const r = c.rounds.at(-1)!;
  if (r.stage === 'closed' || c.state === 'Resolved') return null;
  const done = (b: boolean) => (b ? 'Finished' : 'Still adding');
  return (
    <section className="sheet pad">
      <h2>The case</h2>
      <dl className="facts">
        <div><dt>{r.stage === 'collecting_evidence' ? 'Evidence closes' : 'Evidence closed'}</dt><dd>{dayTime(r.evidenceDeadline)}{r.stage === 'collecting_evidence' ? ', or when you’re both finished' : ''}</dd></div>
        {r.stage === 'collecting_evidence' && <><div><dt>{names.client}</dt><dd>{done(r.ready.client)}</dd></div><div><dt>{names.provider}</dt><dd>{done(r.ready.provider)}</dd></div></>}
        {!r.ruling && <div><dt>Latest ruling date</dt><dd>{dayTime(r.rulingDeadline)}. After that, {r.ifNoRuling === 'split_50_50' ? 'the money is split in half' : 'the first ruling stands'}.</dd></div>}
        {r.ruling && <div><dt>Ruling made</dt><dd>{dayTime(r.ruling.at)} <a href={txUrl(r.ruling.tx)} target="_blank" rel="noreferrer">Receipt</a></dd></div>}
      </dl>
    </section>
  );
}
