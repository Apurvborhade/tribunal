'use client';
import Link from 'next/link';
import { useState } from 'react';
import { InlineProblem, Problem, Skeleton } from '../components/ui';
import { Private } from '../components/shell';
import { money, shortDay, usdc } from '../lib/format';
import { useAgreements, useNow, useOffers, usePublicConfig } from '../lib/hooks';
import { listStatus, nextDate, progress, totals } from '../lib/next-step';
import type { Role } from '../lib/types';

export function DashboardView() {
  return <Private title="Sign in to see your agreements">{() => <Dashboard />}</Private>;
}

type Row = { key: string; href: string; title: string; role: Role; amount: string; step: number; status: string; date: string | null; group: 'yours' | 'waiting' | 'done'; at: number };
const FILTERS = [['all', 'All'], ['yours', 'Needs you'], ['waiting', 'Waiting'], ['done', 'Finished']] as const;
const ORDER = { yours: 0, waiting: 1, done: 2 };

function Dashboard() {
  const { data: config } = usePublicConfig();
  const agreements = useAgreements(true);
  const offers = useOffers(true);
  const now = useNow();
  const [show, setShow] = useState<(typeof FILTERS)[number][0]>('all');
  if (agreements.error && !agreements.data) return <Problem error={agreements.error} retry={() => agreements.refetch()} />;
  if (!agreements.data || !config || (offers.isPending && !offers.error)) return <Skeleton />;

  const rows: Row[] = [
    ...agreements.data.map((a): Row => {
      const s = listStatus(a, config.windows, now);
      const d = nextDate(a, config.windows);
      return {
        key: `a${a.id}`, href: `/agreements/${a.id}`, title: a.title ?? `Agreement ${a.id}`, role: a.role, amount: a.amount,
        step: progress(a.state), status: s.text, date: d && `${d.label} ${shortDay(d.at)}`,
        group: a.state === 'Resolved' ? 'done' : s.yours ? 'yours' : 'waiting', at: a.stateAt,
      };
    }),
    ...(offers.data ?? []).map((o): Row => ({
      key: `o${o.id}`, href: `/offers/${o.id}`, title: o.title ?? 'Offer', role: o.role, amount: o.amount, step: 0,
      status: o.status === 'expired' ? 'Offer link expired' : o.role === 'client' ? 'Your turn: read and pay in' : 'Offer sent, not paid in yet',
      date: o.status === 'expired' ? null : `Expires ${shortDay(o.expiresAt)}`,
      group: o.role === 'client' && o.status !== 'expired' ? 'yours' : 'waiting', at: Date.parse(o.createdAt) / 1000,
    })),
  ].sort((a, b) => ORDER[a.group] - ORDER[b.group] || b.at - a.at);

  const count = (k: string) => (k === 'all' ? rows.length : rows.filter((r) => r.group === k).length);
  const yours = count('yours');
  const t = totals(agreements.data);
  const visible = rows.filter((r) => show === 'all' || r.group === show);

  return (
    <>
      <div className="head">
        <div>
          <h1>Agreements</h1>
          <p className="sub">{rows.length === 0 ? 'Nothing here yet.' : yours === 0 ? 'Nothing needs you right now.' : yours === 1 ? 'One of them needs you.' : `${yours} of them need you.`}</p>
        </div>
        <Link className="btn" href="/new">New offer</Link>
      </div>
      {offers.error && <InlineProblem what="Your open offers didn’t load." error={offers.error} retry={() => offers.refetch()} />}
      {rows.length === 0 ? (
        <section className="band two">
          <div><h3>Doing the work?</h3><p>Write an offer and send the link to your client.</p><p><Link href="/new">Write an offer</Link></p></div>
          <div><h3>Paying for work?</h3><p>Send the provider your link. They’ll send you back an offer to accept.</p><p><Link href="/account">Get your link</Link></p></div>
        </section>
      ) : (
        <>
          <dl className="figures">
            <div><dt>Held for your work</dt><dd>{money(t.heldForYou)} <small>USDC</small></dd></div>
            <div><dt>Held from your payments</dt><dd>{money(t.heldByYou)} <small>USDC</small></dd></div>
            <div><dt>Paid to you so far</dt><dd>{money(t.received)} <small>USDC</small></dd></div>
          </dl>
          <div className="tabs" role="group" aria-label="Show">
            {FILTERS.map(([k, name]) => <button key={k} type="button" aria-pressed={show === k} onClick={() => setShow(k)}>{name} <span className="mono">{count(k)}</span></button>)}
          </div>
          {visible.length === 0 ? <p className="none">{show === 'yours' ? 'Nothing needs you right now.' : show === 'waiting' ? 'You aren’t waiting on anything.' : 'Nothing has finished yet.'}</p> : (
            <ul className="rows">
              {visible.map((r) => (
                <li key={r.key}><Link href={r.href}>
                  <span className="t">{r.title}<small>{r.role === 'client' ? 'You pay' : 'You get paid'}</small></span>
                  <span className={r.group === 'yours' ? 's yours' : 's'}>
                    <span className="steps" aria-hidden="true">{[1, 2, 3, 4].map((n) => <i key={n} className={n <= r.step ? 'on' : ''} />)}</span>
                    {r.status}
                  </span>
                  <span className="d mono">{r.date}</span>
                  <span className="m">{usdc(r.amount)}</span>
                </Link></li>
              ))}
            </ul>
          )}
        </>
      )}
    </>
  );
}
