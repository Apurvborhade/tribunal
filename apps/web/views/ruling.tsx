'use client';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Private } from '../components/shell';
import { Label, Problem, Skeleton, SplitBar } from '../components/ui';
import { api } from '../lib/api';
import { txUrl } from '../lib/env';
import { exhibits } from '../lib/exhibits';
import { dayTime, partyNames } from '../lib/format';
import { useAgreement } from '../lib/hooks';
import type { OpinionResponse } from '../lib/types';

export function RulingView() {
  const { id, round } = useParams<{ id: string; round: string }>();
  return <Private title="Sign in to read this ruling">{() => <Ruling id={id} round={round} />}</Private>;
}

function Ruling({ id, round }: { id: string; round: string }) {
  const a = useAgreement(id, true);
  const op = useQuery({ queryKey: ['opinion', id, round], queryFn: () => api<OpinionResponse>(`/agreements/${id}/opinion/${round}`), staleTime: Infinity });
  const error = (a.data ? null : a.error) ?? op.error;
  if (error) return <Problem error={error} retry={() => { void a.refetch(); void op.refetch(); }} />;
  if (!a.data || !op.data) return <Skeleton />;

  const names = partyNames(a.data.terms, a.data);
  const byId = new Map(exhibits(a.data).filter((x) => x.file).map((x) => [x.file!.id, x]));
  const { opinion, clientPct, ruledAt, rulingTx } = op.data;
  const Cite = ({ ids }: { ids: string[] }) => (
    <p className="cites">{ids.map((e) => {
      const x = byId.get(e);
      return x ? <Link key={e} href={`/agreements/${id}#${x.label}`} title={x.title}><Label side={x.side}>{x.label}</Label></Link> : null;
    })}</p>
  );
  const considered = opinion.evidenceConsidered.map((e) => e.evidenceId);

  return (
    <article className="ruling">
      <p><Link href={`/agreements/${id}`}>Back to the agreement</Link></p>
      <h1>{Number(round) === 2 ? 'Ruling on appeal' : 'Ruling'}: {a.data.title ?? `Agreement ${id}`}</h1>
      <p className="sub">Made by AI judges on {dayTime(ruledAt)}. <a href={txUrl(rulingTx)} target="_blank" rel="noreferrer">See it on the network</a></p>
      <section className="sheet pad"><h2>How the money is split</h2><SplitBar amount={a.data.amount} clientPct={clientPct} names={names} /></section>
      <section className="sheet pad prose">
        <h2>In short</h2><p className="pre">{opinion.summary}</p>
        {opinion.findings.length > 0 && <><h2>What the judges decided on each point</h2>{opinion.findings.map((f, i) => <div className="finding" key={i}><h3>{f.issue}</h3><p className="pre">{f.finding}</p>{!!f.evidence?.length && <Cite ids={f.evidence} />}</div>)}</>}
        <h2>Full reasoning</h2><p className="pre">{opinion.reasoning}</p>
        <h2>Files the judges read</h2>{considered.length ? <Cite ids={considered} /> : <p>No files were submitted, so the judges decided from the terms alone.</p>}
      </section>
    </article>
  );
}
