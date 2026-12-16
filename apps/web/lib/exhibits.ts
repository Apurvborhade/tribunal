// Numbers everything each side said, sent or received: C1, C2... for the client, P1, P2... for the provider.
// Both people must see the same numbers, and a number must never change once shown, because a ruling cites them.
// So: ordered by time, and built only from records both sides can see.
import type { Agreement, EvidenceItem, Role } from './types';

export interface Exhibit {
  label: string;             // "C2"
  side: Role;
  title: string;
  at: number;                // unix seconds
  tx?: string;
  file?: EvidenceItem;
  terms?: boolean;
}

export function exhibits(a: Agreement): Exhibit[] {
  const out: Omit<Exhibit, 'label'>[] = [];
  const created = a.timeline.find((e) => e.kind === 'Created');
  const start = created?.at ?? 0;
  out.push({ side: 'provider', title: 'Wrote and signed the terms', at: start, terms: true });
  out.push({ side: 'client', title: 'Accepted the terms and paid in', at: start, tx: created?.tx ?? a.createdTx });
  for (const e of a.timeline) {
    if (e.kind === 'Delivered') out.push({ side: 'provider', title: 'Marked the work as delivered', at: e.at, tx: e.tx });
    if (e.kind === 'DisputeOpened') out.push({ side: 'client', title: 'Opened a dispute', at: e.at, tx: e.tx });
  }
  for (const f of a.evidence) {
    out.push({
      side: f.submittedBy === a.client ? 'client' : 'provider',
      title: f.filename, at: Math.floor(Date.parse(f.createdAt) / 1000), tx: f.committedTx ?? undefined, file: f,
    });
  }
  const n = { client: 0, provider: 0 };
  return out
    .map((x, i) => ({ x, i }))
    .sort((p, q) => p.x.at - q.x.at || p.i - q.i)
    .map(({ x }) => ({ ...x, label: `${x.side === 'client' ? 'C' : 'P'}${++n[x.side]}` }));
}
