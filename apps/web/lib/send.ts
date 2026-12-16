// Sends one or more contract calls from the connected wallet and waits until they are on chain.
// Smart wallets take the whole list as one approval; ordinary wallets ask once per call.
import { encodeFunctionData, type Abi, type Address, type Log } from 'viem';
import { getCapabilities, getConnection, sendCalls, simulateContract, switchChain, waitForCallsStatus, waitForTransactionReceipt, writeContract } from 'wagmi/actions';
import { PAYMASTER_URL, chain } from './env';
import { wagmiConfig } from './wagmi';

export interface Call { to: Address; abi: Abi | readonly unknown[]; functionName: string; args: readonly unknown[]; what: string }
export type Progress = { phase: 'wallet' | 'chain'; what: string; step: number; of: number };

/** The connected account, or an error that says which one is needed. */
export async function requireWallet(expected: string) {
  for (let n = 0; n < 15 && ['reconnecting', 'connecting'].includes(getConnection(wagmiConfig).status); n++) await new Promise((r) => setTimeout(r, 200));
  const c = getConnection(wagmiConfig);
  if (!c.address) throw new Error('Your wallet isn’t connected. Connect it at the top of the page, then try again.');
  if (c.address.toLowerCase() !== expected.toLowerCase()) throw new Error('Your wallet is using a different account from the one you signed in with. Switch back and try again.');
  if (c.chainId !== chain.id) await switchChain(wagmiConfig, { chainId: chain.id });
  return { address: c.address, connector: c.connector! };
}

async function batches(connectorId: string): Promise<{ batch: boolean; sponsored: boolean }> {
  if (connectorId !== 'baseAccount') return { batch: false, sponsored: false };
  try {
    const caps = await getCapabilities(wagmiConfig, { chainId: chain.id }) as { paymasterService?: { supported?: boolean } };
    return { batch: true, sponsored: !!PAYMASTER_URL && !!caps.paymasterService?.supported };
  } catch { return { batch: true, sponsored: false }; }
}

export async function send(from: string, calls: Call[], onProgress: (p: Progress) => void): Promise<Log[]> {
  const { address, connector } = await requireWallet(from);
  const how = await batches(connector.id);
  const all = calls.map((c) => c.what).join(', then ');

  if (how.batch) {
    onProgress({ phase: 'wallet', what: all, step: 1, of: 1 });
    const { id } = await sendCalls(wagmiConfig, {
      chainId: chain.id,
      calls: calls.map((c) => ({ to: c.to, data: encodeFunctionData({ abi: c.abi as Abi, functionName: c.functionName, args: c.args }) })),
      ...(how.sponsored ? { capabilities: { paymasterService: { url: PAYMASTER_URL! } } } : {}),
    });
    onProgress({ phase: 'chain', what: all, step: 1, of: 1 });
    const s = await waitForCallsStatus(wagmiConfig, { id, timeout: 180_000 });
    if (s.status !== 'success') throw new Error('The network refused this. Nothing changed.');
    return (s.receipts ?? []).flatMap((r) => r.logs as unknown as Log[]);
  }

  const logs: Log[] = [];
  for (const [i, c] of calls.entries()) {
    const at = { what: c.what, step: i + 1, of: calls.length };
    onProgress({ phase: 'wallet', ...at });
    const req = { chainId: chain.id, account: address, address: c.to, abi: c.abi as Abi, functionName: c.functionName, args: c.args as unknown[] };
    // Try it first, so a refusal is explained here instead of costing a fee. After an earlier call in the
    // same list the RPC node can be a block behind, so retry briefly before believing it.
    for (let n = 0; ; n++) {
      try { await simulateContract(wagmiConfig, req); break; }
      catch (e) { if (i === 0 || n === 5) throw e; await new Promise((r) => setTimeout(r, 1500)); }
    }
    const hash = await writeContract(wagmiConfig, req);
    onProgress({ phase: 'chain', ...at });
    const r = await waitForTransactionReceipt(wagmiConfig, { hash, chainId: chain.id, timeout: 180_000 });
    if (r.status !== 'success') throw new Error('The network refused this. Nothing changed, but a small fee was used.');
    logs.push(...r.logs);
  }
  return logs;
}
