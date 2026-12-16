'use client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { formatEther } from 'viem';
import { useConnection, useDisconnect } from 'wagmi';
import { getBalance, readContract } from 'wagmi/actions';
import { Private } from '../components/shell';
import { SignIn } from '../components/sign-in';
import { CopyButton, InlineProblem, TxStatus } from '../components/ui';
import { api } from '../lib/api';
import { IS_TESTNET, chain } from '../lib/env';
import { usdc } from '../lib/format';
import { sendAndSay, usePublicConfig, useTx } from '../lib/hooks';
import { usdcAbi, vaultAbi } from '../lib/vault-abi';
import { wagmiConfig } from '../lib/wagmi';

export function AccountView() {
  return <Private>{(me) => <Account key={me.address} me={me.address} />}</Private>;
}

function Account({ me }: { me: `0x${string}` }) {
  const config = usePublicConfig();
  const qc = useQueryClient();
  const { address } = useConnection();
  const { mutate: disconnect } = useDisconnect();
  const tx = useTx();
  const out = useTx();
  const c = config.data?.contracts;
  const money = useQuery({
    queryKey: ['balances', me], enabled: !!c, refetchInterval: 15_000,
    queryFn: async () => {
      const read = (address: `0x${string}`, abi: typeof usdcAbi | typeof vaultAbi, functionName: 'balanceOf' | 'claimable') =>
        readContract(wagmiConfig, { address, abi, functionName, args: [me], chainId: chain.id } as Parameters<typeof readContract>[1]) as Promise<bigint>;
      const [coins, owed, gas] = await Promise.all([read(c!.usdc, usdcAbi, 'balanceOf'), read(c!.vault, vaultAbi, 'claimable'), getBalance(wagmiConfig, { address: me, chainId: chain.id })]);
      return { coins, owed, gas: gas.value };
    },
  });
  const ask = typeof window === 'undefined' ? '' : `${window.location.origin}/new?client=${me}`;
  const m = money.data;

  const signOut = () => out.run(async () => {
    await api('/auth/logout', { method: 'POST' });
    disconnect();
    qc.setQueryData(['me'], null);
    qc.removeQueries({ predicate: (q) => !['config', 'me'].includes(String(q.queryKey[0])) });
  });

  return (
    <>
      <h1>Account</h1>
      <p className="sub">Your address is how others find you here. It’s safe to share.</p>
      {address && address.toLowerCase() !== me.toLowerCase() && <SignIn title="Switch to your other account" />}
      <section className="sheet pad">
        <h2>Hiring someone?</h2>
        <p>Send them this link. It opens a new offer with your address filled in. They write the terms and send you back a link to accept.</p>
        <input className="mono share" readOnly aria-label="Link to ask for an offer" value={ask} onFocus={(e) => e.target.select()} />
        <div className="row-actions"><CopyButton text={ask} label="Copy link" /></div>
        <dl className="facts"><div><dt>Your address</dt><dd className="mono break">{me}</dd></div></dl>
      </section>
      {m && m.owed > 0n && c && (
        <section className="sheet pad attention">
          <h2>{usdc(m.owed)} is waiting for you</h2>
          <p>A payment to you didn’t go through, so the contract kept it for you.</p>
          <button type="button" className="btn" disabled={tx.busy} onClick={() => tx.run(async (say) => { await sendAndSay(me, [{ to: c.vault, abi: vaultAbi, functionName: 'withdrawClaimable', args: [], what: 'collect your money' }], say); await money.refetch(); })}>Collect it</button>
          <TxStatus state={tx.state} />
        </section>
      )}
      <section className="sheet pad">
        <h2>Your wallet</h2>
        {config.error || money.error ? <InlineProblem what="Your balance didn’t load." error={config.error ?? money.error} retry={() => { void config.refetch(); void money.refetch(); }} /> : (
          <dl className="facts">
            <div><dt>USDC</dt><dd>{m ? usdc(m.coins) : 'Checking…'}<small>Used for payments</small></dd></div>
            <div><dt>ETH</dt><dd>{m ? Number(formatEther(m.gas)).toLocaleString('en', { maximumFractionDigits: 5 }) : 'Checking…'}<small>Pays the network’s small fee each time you act</small></dd></div>
          </dl>
        )}
        {IS_TESTNET ? (
          <div className="hint"><p><b>Both are free on the test network.</b> Paste your address on these pages, and choose Base Sepolia.</p>
            <p className="links"><a href="https://faucet.circle.com" target="_blank" rel="noreferrer">Get test USDC</a><a href="https://docs.base.org/base-chain/tools/network-faucets" target="_blank" rel="noreferrer">Get test ETH</a></p></div>
        ) : <p>Add USDC and ETH by sending them to your address on the Base network, from an exchange or another wallet.</p>}
      </section>
      <button type="button" className="btn quiet" disabled={out.busy} onClick={signOut}>Sign out</button>
      <TxStatus state={out.state} />
    </>
  );
}
