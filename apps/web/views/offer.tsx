'use client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { parseEventLogs, type Hex } from 'viem';
import { readContract } from 'wagmi/actions';
import { termsHash } from '@repo/shared/terms';
import { SignIn } from '../components/sign-in';
import { Terms } from '../components/terms';
import { ConfirmButton, CopyButton, InlineProblem, Problem, Skeleton, TxStatus } from '../components/ui';
import { ApiFailure, api } from '../lib/api';
import { IS_TESTNET, chain } from '../lib/env';
import { dayTime, fee, partyNames, shortAddress, usdc } from '../lib/format';
import { sendAndSay, settle, useMe, usePublicConfig, useTx } from '../lib/hooks';
import type { Agreement, Offer, PublicConfig } from '../lib/types';
import { usdcAbi, vaultAbi } from '../lib/vault-abi';
import { wagmiConfig } from '../lib/wagmi';

export function OfferView() {
  const { id } = useParams<{ id: string }>();
  const { me } = useMe();
  const config = usePublicConfig();
  const q = useQuery({
    queryKey: ['offer', id], queryFn: () => api<Offer>(`/offers/${encodeURIComponent(id)}`),
    refetchInterval: (s) => (s.state.data?.status === 'open' ? 10_000 : false),
  });
  if (q.error && !q.data) {
    const gone = q.error instanceof ApiFailure && (q.error.status === 404 || q.error.status === 400);
    return gone
      ? <div className="sheet pad problem"><h1>We can’t find this offer</h1><p>Check that you copied the whole link, or ask for it again.</p></div>
      : <Problem error={q.error} retry={() => q.refetch()} />;
  }
  const error = config.error;
  if (error) return <Problem error={error} retry={() => config.refetch()} />;
  if (!q.data || !config.data) return <Skeleton />;

  const o = q.data;
  const names = partyNames(o.terms, o);
  const role = me?.address === o.client ? 'client' : me?.address === o.provider ? 'provider' : null;
  // The signature covers this hash. If the text doesn't match it, the person would be agreeing to something else.
  let intact = false;
  try { intact = termsHash(o.terms).hash === o.termsHash; } catch { /* stays false */ }

  return (
    <>
      <h1>{o.terms.title}</h1>
      <p className="sub">An offer from {names.provider} to {names.client}.{role ? ` You are the ${role}.` : ''}</p>
      {!intact ? (
        <section className="sheet pad" role="alert"><h2>Don’t pay this offer</h2><p>The text shown here isn’t what {names.provider} signed. Ask them to send a new one.</p></section>
      ) : (
        <section className="sheet now">
          <div>
            <Panel o={o} names={names} role={role} signedIn={me === undefined ? undefined : me?.address} config={config.data} onChange={() => q.refetch()} />
          </div>
          <p className="amt">{usdc(o.amount)}<small>{o.status === 'funded' ? 'paid in' : 'to pay in'}</small></p>
        </section>
      )}
      {me === null && o.status === 'open' && intact && <SignIn title="Is this offer for you? Sign in to accept it" />}
      <section className="sheet pad">
        <h2>The terms</h2>
        <dl className="facts">
          <div><dt>Deliver by</dt><dd>{dayTime(o.deadline)}</dd></div>
          <div><dt>Client</dt><dd>{names.client} <span className="mono" title={o.client}>{shortAddress(o.client)}</span></dd></div>
          <div><dt>Provider</dt><dd>{names.provider} <span className="mono" title={o.provider}>{shortAddress(o.provider)}</span></dd></div>
        </dl>
        <Terms terms={o.terms} />
      </section>
    </>
  );
}

function Panel({ o, names, role, signedIn, config, onChange }: {
  o: Offer; names: { client: string; provider: string }; role: 'client' | 'provider' | null; signedIn?: string; config: PublicConfig; onChange: () => void;
}) {
  if (o.status === 'funded') return <><h2>{names.client} accepted and paid in</h2>{role && o.agreementId && <div className="row-actions"><Link className="btn" href={`/agreements/${o.agreementId}`}>Open the agreement</Link></div>}</>;
  if (o.status === 'cancelled') return <><h2>This offer was cancelled</h2><p>{names.provider} withdrew it before anyone paid in.</p></>;
  if (role === 'provider') return <Share o={o} client={names.client} vault={config.contracts.vault} onChange={onChange} />;
  if (o.status === 'expired') return <><h2>This offer has expired</h2><p>Ask {names.provider} to send a new one.</p></>;
  if (role === 'client') return <Pay o={o} provider={names.provider} config={config} me={signedIn!} />;
  if (signedIn) return <><h2>This offer is for someone else</h2><p>Only the account ending {o.client.slice(-4)} can accept it. You’re signed in with the one ending {signedIn.slice(-4)}.</p></>;
  return <><h2>{names.provider} is offering to do this work</h2><p>Read the terms below. If you accept, you pay in {usdc(o.amount)} and it’s held until the work is delivered.</p></>;
}

function Share({ o, client, vault, onChange }: { o: Offer; client: string; vault: `0x${string}`; onChange: () => void }) {
  const tx = useTx();
  const qc = useQueryClient();
  const expired = o.status === 'expired';
  const cancel = () => tx.run(async (say) => {
    const r = await api<{ tx: { args: [string] } }>(`/offers/${o.id}/cancel`, { method: 'POST' });
    await sendAndSay(o.provider, [{ to: vault, abi: vaultAbi, functionName: 'cancelNonce', args: [BigInt(r.tx.args[0])], what: 'cancel the offer' }], say);
    say('Cancelled. Updating this page…');
    await settle(() => api<Offer>(`/offers/${o.id}`), (x) => x.status === 'cancelled');
    await qc.invalidateQueries({ queryKey: ['offers'] });
    onChange();
  });
  return (
    <>
      <h2>{expired ? 'This link has expired' : `Send this link to ${client}`}</h2>
      <p>{expired
        ? `${client} can’t accept it here any more. The signed offer itself still works until ${dayTime(o.deadline)}, so cancel it if you no longer want it.`
        : <>Nobody else can accept it. You’ll see the money here once it’s paid in, so wait for that before you start.</>}</p>
      {!expired && <input className="mono share" readOnly aria-label="Offer link" value={typeof window === 'undefined' ? '' : window.location.href} onFocus={(e) => e.target.select()} />}
      <div className="row-actions">
        {!expired && <CopyButton text={typeof window === 'undefined' ? '' : window.location.href} label="Copy link" />}
        <ConfirmButton label="Cancel the offer" quiet disabled={tx.busy} confirm={`${client} won’t be able to accept it. This takes a transaction, which costs a small network fee.`} onGo={cancel} />
      </div>
      <TxStatus state={tx.state} />
    </>
  );
}

function Pay({ o, provider, config, me }: { o: Offer; provider: string; config: PublicConfig; me: string }) {
  const tx = useTx();
  const router = useRouter();
  const qc = useQueryClient();
  const { vault, usdc: token } = config.contracts;
  const amount = BigInt(o.amount);
  const charge = fee(amount, config.feeBps);
  const total = amount + charge;
  const balance = useQuery({
    queryKey: ['usdc', me], refetchInterval: 10_000,
    queryFn: () => readContract(wagmiConfig, { address: token, abi: usdcAbi, functionName: 'balanceOf', args: [me as `0x${string}`], chainId: chain.id }),
  });
  const short = balance.data !== undefined && balance.data < total;
  const full = amount > BigInt(config.caps.remainingCapacity);

  const pay = () => tx.run(async (say) => {
    const allowed = await readContract(wagmiConfig, { address: token, abi: usdcAbi, functionName: 'allowance', args: [me as `0x${string}`, vault], chainId: chain.id });
    const logs = await sendAndSay(me, [
      // Exactly this payment, never an open-ended permission.
      ...(allowed < total ? [{ to: token, abi: usdcAbi, functionName: 'approve', args: [vault, total], what: `let the contract collect ${usdc(total)}` }] : []),
      { to: vault, abi: vaultAbi, functionName: 'createAgreement', args: [o.provider, amount, o.deadline, o.termsHash, BigInt(o.nonce), o.signature as Hex], what: 'pay in' },
    ], say);
    say('Paid in. Opening the agreement…');
    const made = parseEventLogs({ abi: vaultAbi, logs, eventName: 'AgreementCreated' })[0];
    const id = made?.args.id.toString() ?? (await settle(() => api<Offer>(`/offers/${o.id}`), (x) => !!x.agreementId)).agreementId!;
    await settle(() => api<Agreement>(`/agreements/${id}`), () => true);
    await qc.invalidateQueries({ queryKey: ['agreements'] });
    router.push(`/agreements/${id}`);
  });

  return (
    <>
      <h2>Accept and pay in?</h2>
      <p>The money goes to a contract, not to {provider}. They’re paid when you release it, or if you don’t respond after they deliver. Check that the address ending {o.provider.slice(-4)} really is theirs.</p>
      <dl className="facts sum">
        <div><dt>Held for {provider}</dt><dd>{usdc(amount)}</dd></div>
        {charge > 0n && <div><dt>Tribunal’s fee</dt><dd>{usdc(charge)}</dd></div>}
        <div><dt>You pay</dt><dd><b>{usdc(total)}</b></dd></div>
      </dl>
      {config.paused || full ? <p className="tx error">{config.paused ? 'New agreements are paused right now. Try again later.' : 'Tribunal can’t hold this much more money right now. Try again later.'}</p>
        : balance.error && balance.data === undefined ? <InlineProblem what="Your balance didn’t load." error={balance.error} retry={() => balance.refetch()} />
        : short ? (
          <div className="hint"><p><b>You need {usdc(total - balance.data!)} more.</b> Your wallet has {usdc(balance.data!)}.{IS_TESTNET ? ' Test USDC is free.' : ''} See how to add it on your <Link href="/account">Account page</Link>.</p></div>
        ) : (
          <div className="row-actions"><ConfirmButton label={`Pay in ${usdc(total)}`} disabled={tx.busy || balance.data === undefined} confirm={`You accept the terms below. ${usdc(charge)} of this is the fee and isn’t refunded.`} onGo={pay} /></div>
        )}
      <TxStatus state={tx.state} />
    </>
  );
}
