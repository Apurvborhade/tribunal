import { config as loadEnv } from "dotenv";
// Shell values win, then apps/indexer/.env.local, then the repo-root .env shared with the API and worker.
loadEnv({ path: [".env.local", "../../.env"], quiet: true });
import { createConfig } from "ponder";
import { getAddress } from "viem";
import { AppealCourtAbi } from "./abis/AppealCourt.js";
import { EscrowVaultAbi } from "./abis/EscrowVault.js";
import { VerdictExecutorAbi } from "./abis/VerdictExecutor.js";

const requiredEnv = (name: string): string => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
};

const startBlockValue = requiredEnv("START_BLOCK");
if (!/^(0|[1-9]\d*)$/.test(startBlockValue)) {
  throw new Error("START_BLOCK must be a non-negative integer");
}

const startBlock = Number(startBlockValue);
if (!Number.isSafeInteger(startBlock) || startBlock < 0) {
  throw new Error("START_BLOCK must be a non-negative safe integer");
}

export default createConfig({
  chains: { baseSepolia: { id: 84532, rpc: requiredEnv("RPC_URL") } },
  contracts: {
    EscrowVault: {
      chain: "baseSepolia",
      abi: EscrowVaultAbi,
      address: getAddress(requiredEnv("ESCROW_VAULT_ADDRESS")),
      startBlock,
    },
    VerdictExecutor: {
      chain: "baseSepolia",
      abi: VerdictExecutorAbi,
      address: getAddress(requiredEnv("VERDICT_EXECUTOR_ADDRESS")),
      startBlock,
    },
    AppealCourt: {
      chain: "baseSepolia",
      abi: AppealCourtAbi,
      address: getAddress(requiredEnv("APPEAL_COURT_ADDRESS")),
      startBlock,
    },
  },
});