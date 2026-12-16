'use client';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { friendly } from '../lib/errors';
import { split, usdc } from '../lib/format';
import type { TxState } from '../lib/hooks';
import type { Role } from '../lib/types';

/** A sticker from the case bundle: C2 is the client's second record, P1 the provider's first. */
export function Label({ side, children }: { side: Role; children: ReactNode }) {
  return <span className={`label ${side}`}>{children}</span>;
}

export function TxStatus({ state }: { state: TxState }) {
  return (
    <div role="status" aria-live="polite" className="tx-wrap">
      {state.status === 'busy' && <p className="tx busy"><span className="dot" aria-hidden="true" />{state.text}</p>}
      {state.status === 'error' && <p className="tx error">{state.text}</p>}
    </div>
  );
}

/** A button whose consequences are spelled out, in place, before it does anything. */
export function ConfirmButton({ label, confirm, quiet, disabled, onGo }: {
  label: string; confirm?: string; quiet?: boolean; disabled?: boolean; onGo: () => void;
}) {
  const [open, setOpen] = useState(false);
  const yes = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (open) yes.current?.focus(); }, [open]);
  if (!open) return <button type="button" className={quiet ? 'btn quiet' : 'btn'} disabled={disabled} onClick={() => (confirm ? setOpen(true) : onGo())}>{label}</button>;
  return (
    <div className="confirm" role="group" aria-label={label}>
      <p>{confirm}</p>
      <div className="row-actions">
        <button ref={yes} type="button" className="btn" disabled={disabled} onClick={() => { setOpen(false); onGo(); }}>{quiet && label === 'Something is wrong' ? 'Open a dispute' : label}</button>
        <button type="button" className="btn quiet" onClick={() => setOpen(false)}>Go back</button>
      </div>
    </div>
  );
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [said, say] = useState<string>();
  useEffect(() => { if (!said) return; const t = setTimeout(() => say(undefined), 2500); return () => clearTimeout(t); }, [said]);
  return (
    <button type="button" className="btn" onClick={async () => {
      try { await navigator.clipboard.writeText(text); say('Copied'); } catch { say('Select the text and copy it'); }
    }}><span aria-live="polite">{said ?? label}</span></button>
  );
}

export function SplitBar({ amount, clientPct, names }: { amount: string; clientPct: number; names: Record<Role, string> }) {
  const s = split(amount, clientPct);
  return (
    <div className="split">
      <div className="split-bar" aria-hidden="true">
        {clientPct > 0 && <span className="client" style={{ flexGrow: clientPct }} />}
        {clientPct < 100 && <span className="provider" style={{ flexGrow: 100 - clientPct }} />}
      </div>
      <dl className="split-key">
        <div><dt>{names.client}, the client</dt><dd>{usdc(s.client)} <small>{clientPct}%</small></dd></div>
        <div><dt>{names.provider}, the provider</dt><dd>{usdc(s.provider)} <small>{100 - clientPct}%</small></dd></div>
      </dl>
    </div>
  );
}

export function Problem({ error, retry }: { error: unknown; retry?: () => void }) {
  return (
    <div className="sheet pad problem" role="alert">
      <h1>This page didn’t load</h1>
      <p>{friendly(error)}</p>
      {retry && <button type="button" className="btn" onClick={retry}>Try again</button>}
    </div>
  );
}

/** Same, for one part of a page that otherwise works. */
export function InlineProblem({ what, error, retry }: { what: string; error: unknown; retry: () => void }) {
  return <p className="tx error" role="alert"><b>{what}</b> {friendly(error)} <button type="button" className="link" onClick={retry}>Try again</button></p>;
}

export function Skeleton() {
  return <div className="skeleton" role="status" aria-label="Loading"><span className="s-title" /><span className="s-panel" /><div className="sides"><span className="s-col" /><span className="s-col" /></div></div>;
}
