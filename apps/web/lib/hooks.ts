'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createSiweMessage } from 'viem/siwe';
import { signMessage } from 'wagmi/actions';
import { ApiFailure, api, setCsrf } from './api';
import { chain } from './env';
import { friendly } from './errors';
import { requireWallet, send, type Call, type Progress } from './send';
import type { Agreement, Case, OfferListItem, PublicConfig, Summary } from './types';
import { wagmiConfig } from './wagmi';

interface Me { address: `0x${string}`; chainId: number; csrfToken: string; sessionExpiresAt: string }

/** undefined = still checking, null = signed out. */
export function useMe() {
  const q = useQuery({
    queryKey: ['me'],
    queryFn: async (): Promise<Me | null> => {
      try { const me = await api<Me>('/me'); setCsrf(me.csrfToken); return me; }
      catch (e) { if (e instanceof ApiFailure && e.status === 401) return null; throw e; }
    },
    staleTime: 60_000,
  });
  return { me: q.data, error: q.error, refetch: q.refetch };
}

export const usePublicConfig = () => useQuery({ queryKey: ['config'], queryFn: () => api<PublicConfig>('/config/public'), staleTime: 60_000 });

export function useSignIn() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (address: `0x${string}`) => {
      await requireWallet(address);
      const { nonce } = await api<{ nonce: string }>('/auth/nonce', { method: 'POST', body: { address } });
      const now = Date.now();
      const message = createSiweMessage({
        domain: window.location.host, uri: window.location.origin, address, chainId: chain.id, nonce, version: '1',
        statement: 'Sign in to Tribunal. This does not move any money.',
        issuedAt: new Date(now), expirationTime: new Date(now + 5 * 60_000),
      });
      const signature = await signMessage(wagmiConfig, { account: address, message });
      const r = await api<{ csrfToken: string }>('/auth/verify', { method: 'POST', body: { message, signature } });
      setCsrf(r.csrfToken);
    },
    // A different person may have been signed in before: drop everything they could see.
    onSuccess: async () => { qc.removeQueries({ predicate: (q) => !['config', 'me'].includes(String(q.queryKey[0])) }); await qc.invalidateQueries({ queryKey: ['me'] }); },
  });
}

export const useAgreements = (on: boolean) => useQuery({
  queryKey: ['agreements'], enabled: on, refetchInterval: 20_000,
  queryFn: async () => {
    const items: Summary[] = [];
    let cursor: string | null = null;
    do {   // 500 is far beyond one person's list; the cap only stops a runaway loop
      const p: { items: Summary[]; nextCursor: string | null } = await api(`/agreements?limit=100${cursor ? `&cursor=${cursor}` : ''}`);
      items.push(...p.items); cursor = p.nextCursor;
    } while (cursor && items.length < 500);
    return items;
  },
});
export const useOffers = (on: boolean) => useQuery({ queryKey: ['offers'], enabled: on, refetchInterval: 20_000, queryFn: async () => (await api<{ items: OfferListItem[] }>('/offers')).items });

const DISPUTED = new Set(['Disputed', 'Ruled', 'Appealed']);
export const useAgreement = (id: string, on: boolean) => useQuery({
  queryKey: ['agreement', id], enabled: on,
  queryFn: () => api<Agreement>(`/agreements/${id}`),
  refetchInterval: (q) => (q.state.data?.state === 'Resolved' ? false : 8000),
});
export const useCase = (id: string, state: string | undefined) => useQuery({
  queryKey: ['case', id], enabled: !!state && DISPUTED.has(state),
  queryFn: async () => {
    try { return await api<Case>(`/agreements/${id}/case`); }
    catch (e) { if (e instanceof ApiFailure && e.code === 'case_not_found') return null; throw e; }   // the worker opens it a moment later
  },
  refetchInterval: 8000,
});

/** Unix seconds, ticking. */
export function useNow() {
  const [now, set] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => { const t = setInterval(() => set(Math.floor(Date.now() / 1000)), 15_000); return () => clearInterval(t); }, []);
  return now;
}

export type TxState = { status: 'idle' } | { status: 'busy'; text: string } | { status: 'error'; text: string };

/**
 * Runs a list of contract calls, then waits until our own records show the result, so the
 * page never goes back to offering an action that was just taken.
 */
export function useTx() {
  const [state, setState] = useState<TxState>({ status: 'idle' });
  const busy = useRef(false);
  const run = useCallback(async (work: (say: (text: string) => void) => Promise<void>) => {
    if (busy.current) return false;
    busy.current = true;
    setState({ status: 'busy', text: 'Getting ready…' });
    try { await work((text) => setState({ status: 'busy', text })); setState({ status: 'idle' }); return true; }
    catch (e) { setState({ status: 'error', text: friendly(e) }); return false; }
    finally { busy.current = false; }
  }, []);
  const reset = useCallback(() => setState({ status: 'idle' }), []);
  return { state, run, reset, busy: state.status === 'busy' };
}

export const describe = (p: Progress) => {
  const n = p.of > 1 ? ` (${p.step} of ${p.of})` : '';
  return p.phase === 'wallet' ? `Approve in your wallet: ${p.what}${n}` : `Waiting for the network to confirm${n}…`;
};
export const sendAndSay = (from: string, calls: Call[], say: (t: string) => void) => send(from, calls, (p) => say(describe(p)));

/** Polls until `ok`. The transaction is already final; this only waits for our copy of it. */
export async function settle<T>(read: () => Promise<T>, ok: (v: T) => boolean, seconds = 90): Promise<T> {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    try { const v = await read(); if (ok(v)) return v; }
    catch (e) { if (!(e instanceof ApiFailure) || (e.status !== 404 && e.status !== 0)) throw e; }
    if (Date.now() > end) throw new Error('It went through, but this page is slow to update. Reload it in a minute. Don’t send it again.');
    await new Promise((r) => setTimeout(r, 2000));
  }
}
