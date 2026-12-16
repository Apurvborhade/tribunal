'use client';
import { useEffect, useState } from 'react';
import { useConnect, useConnection, useConnectors, useDisconnect } from 'wagmi';
import type { Connector } from 'wagmi';
import { DEV_WALLETS, IS_TESTNET } from '../lib/env';
import { friendly } from '../lib/errors';
import { shortAddress } from '../lib/format';
import { useSignIn } from '../lib/hooks';

const PASSKEY = 'baseAccount';

/** The wallets this browser can offer, sorted into how we present them. */
function useWallets() {
  const connectors = useConnectors();
  // Wallets that announce themselves by name replace the generic entry.
  const named = connectors.filter((c) => c.type === 'injected' && c.id !== 'injected');
  const generic = connectors.filter((c) => c.id === 'injected' && named.length === 0 && typeof window !== 'undefined' && 'ethereum' in window);
  return {
    browser: [...named, ...generic],
    passkey: connectors.find((c) => c.id === PASSKEY),
    dev: DEV_WALLETS ? connectors.filter((c) => c.id.startsWith('dev-')) : [],
  };
}

/** Signed in, but the wallet is locked or was disconnected: reading works, acting doesn't. Offer to connect it again. */
export function Reconnect() {
  const { status } = useConnection();
  const { mutateAsync: connect, isPending } = useConnect();
  const { browser, passkey, dev } = useWallets();
  const [late, setLate] = useState(false);
  const [error, setError] = useState<string>();
  // Wallets usually reconnect by themselves within a moment of loading. Only speak up if this one didn't.
  useEffect(() => { const t = setTimeout(() => setLate(true), 1500); return () => clearTimeout(t); }, []);
  if (!late || status !== 'disconnected') return null;
  return (
    <div className="banner" role="status">
      <p><b>Your wallet isn’t connected.</b> You can read everything here. To pay, deliver or sign, connect it again.</p>
      <div className="row-actions">
        {[...browser, ...dev, ...(passkey ? [passkey] : [])].map((c) => (
          <button key={c.uid} type="button" className="btn quiet" disabled={isPending} onClick={async () => {
            setError(undefined);
            try { await connect({ connector: c }); } catch (e) { setError(friendly(e)); }
          }}>{c === passkey ? 'Coinbase passkey' : c.name === 'Injected' ? 'Browser wallet' : c.name}</button>
        ))}
      </div>
      {error && <p>{error}</p>}
    </div>
  );
}

/** Connect a wallet, then prove it is yours. One button does both. */
export function SignIn({ title = 'Sign in' }: { title?: string }) {
  const { browser, passkey, dev } = useWallets();
  const { address, isConnected } = useConnection();
  const { mutateAsync: connect } = useConnect();
  const { mutate: disconnect } = useDisconnect();
  const signIn = useSignIn();
  const [waiting, setWaiting] = useState<string>();
  const [error, setError] = useState<string>();

  async function go(id: string, get: () => Promise<`0x${string}`>) {
    setError(undefined); setWaiting(id);
    try { await signIn.mutateAsync(await get()); }
    catch (e) { setError(friendly(e)); }
    finally { setWaiting(undefined); }
  }
  const pick = (c: Connector) => go(c.uid, async () => {
    if (isConnected) disconnect();
    return (await connect({ connector: c })).accounts[0]!;
  });
  const Option = ({ c, name }: { c: Connector; name: string }) => (
    <button type="button" className="btn wide" disabled={!!waiting} onClick={() => pick(c)}>{waiting === c.uid ? 'Check your wallet…' : name}</button>
  );

  return (
    <section className="sheet pad signin" aria-labelledby="signin-title">
      <h2 id="signin-title">{title}</h2>
      <p>You sign in with a wallet, an app that holds your money and signs for you. Signing in is free and moves no money.</p>
      {address ? (
        <>
          <button type="button" className="btn wide" disabled={!!waiting} onClick={() => go('connected', async () => address)}>
            {waiting ? 'Check your wallet…' : `Continue as ${shortAddress(address)}`}
          </button>
          <button type="button" className="link" disabled={!!waiting} onClick={() => disconnect()}>Use a different wallet</button>
        </>
      ) : (
        <>
          {browser.map((c) => <Option key={c.uid} c={c} name={c.name === 'Injected' ? 'Use the wallet in this browser' : `Continue with ${c.name}`} />)}
          {browser.length === 0 && dev.length === 0 && (
            <div className="hint">
              <p><b>No wallet found in this browser.</b> MetaMask is one you can add for free. Install it, create a wallet, then reload this page.</p>
              <a className="btn wide" href="https://metamask.io/download" target="_blank" rel="noreferrer">Get MetaMask</a>
            </div>
          )}
          {passkey && (
            <div className="alt">
              <button type="button" className="btn quiet wide" disabled={!!waiting} onClick={() => pick(passkey)}>{waiting === passkey.uid ? 'Check the Coinbase window…' : 'Use a passkey with Coinbase'}</button>
              <p className="note">{IS_TESTNET
                ? 'Nothing to install, but a brand new Coinbase account can’t send payments on the test network yet.'
                : 'Nothing to install. You use your fingerprint, face or screen lock.'}</p>
            </div>
          )}
          {dev.length > 0 && <div className="alt"><p className="note">Local development only</p>{dev.map((c) => <Option key={c.uid} c={c} name={c.name} />)}</div>}
        </>
      )}
      {error && <p className="tx error" role="alert">{error}</p>}
    </section>
  );
}
