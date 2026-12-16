'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { useConnection } from 'wagmi';
import { IS_TESTNET, chain } from '../lib/env';
import { shortAddress } from '../lib/format';
import { useMe } from '../lib/hooks';
import { Mark } from './mark';
import { Reconnect, SignIn } from './sign-in';
import { Problem, Skeleton } from './ui';

function toggleTheme() {
  const root = document.documentElement;
  const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
  root.dataset.theme = next;
  try { localStorage.setItem('theme', next); } catch { /* private mode: lasts until the page closes */ }
}

export function Shell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const { me } = useMe();
  const { address } = useConnection();
  const landing = path === '/';
  const mismatch = !landing && me && address && address.toLowerCase() !== me.address.toLowerCase();
  const nav = (href: string, text: ReactNode, on = path === href) => <Link href={href} aria-current={on ? (path === href ? 'page' : 'true') : undefined}>{text}</Link>;

  return (
    <div className="shell">
      <a className="skip" href="#main">Skip to the page</a>
      <header className={landing ? 'bar front' : 'bar'}>
        <Link href="/" className="brand"><Mark />Tribunal</Link>
        {landing ? (
          <nav aria-label="Main"><a href="#how">How it works</a><a href="#questions">Questions</a><Link className="open" href="/agreements">Open the app</Link></nav>
        ) : (
          <>
            <nav aria-label="Main">
              {nav('/agreements', 'Agreements', path.startsWith('/agreements') || path.startsWith('/offers/'))}
              {nav('/new', 'New offer')}
              {nav('/account', me ? 'Account' : 'Sign in')}
            </nav>
            <p className="who">{chain.name}{me && <span> · {shortAddress(me.address)}</span>}</p>
          </>
        )}
        <button type="button" className="theme" aria-label="Switch between light and dark" onClick={toggleTheme}>
          <svg className="moon" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true"><path d="M15.2 10.6A6.6 6.6 0 0 1 7.4 2.8a6.6 6.6 0 1 0 7.8 7.8Z" strokeLinejoin="round" /></svg>
          <svg className="sun" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true"><circle cx="9" cy="9" r="3.2" /><path d="M9 1.5v2M9 14.5v2M1.5 9h2M14.5 9h2M3.7 3.7l1.4 1.4M12.9 12.9l1.4 1.4M3.7 14.3l1.4-1.4M12.9 5.1l1.4-1.4" /></svg>
        </button>
      </header>
      <main id="main" tabIndex={-1}>
        {!landing && me && !address && <Reconnect />}
        {mismatch && (
          <div className="banner" role="alert">
            Your wallet is now using {shortAddress(address)}, but you’re signed in as {shortAddress(me.address)}. Switch back in your wallet, or <Link href="/account">sign in with the new one</Link>.
          </div>
        )}
        {children}
      </main>
      <footer className="foot">{IS_TESTNET ? 'This is a test network. The money here isn’t real.' : 'Payments are held by a contract on Base.'}</footer>
    </div>
  );
}

/** Pages that need to know who you are. Sign-in happens in place, so a shared link still opens what it points to. */
export function Private({ title, children }: { title?: string; children: (me: { address: `0x${string}` }) => ReactNode }) {
  const { me, error, refetch } = useMe();
  if (me) return <>{children(me)}</>;
  if (error) return <Problem error={error} retry={() => refetch()} />;
  if (me === undefined) return <Skeleton />;
  return <div className="narrow"><SignIn title={title} /></div>;
}
