import { createConfig, http, injected, mock } from 'wagmi';
import { baseAccount } from 'wagmi/connectors';
import { DEV_WALLETS, RPC_URL, chain } from './env';

// Anvil's first two accounts: public keys everyone knows, worth nothing outside a local chain.
const dev = [
  ['Pretend client', '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'],
  ['Pretend provider', '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'],
] as const;

export const wagmiConfig = createConfig({
  chains: [chain],
  transports: { [chain.id]: http(RPC_URL, { retryCount: 5, retryDelay: 400 }) } as Record<typeof chain.id, ReturnType<typeof http>>,
  connectors: [
    injected(),
    baseAccount({ appName: 'Tribunal', preference: { telemetry: false } }),
    ...(DEV_WALLETS
      ? dev.map(([name, address]) => (params: Parameters<ReturnType<typeof mock>>[0]) => ({
        ...mock({ accounts: [address], features: { reconnect: true } })(params), id: `dev-${address}`, name,
      }))
      : []),
  ],
  ssr: true,
});
