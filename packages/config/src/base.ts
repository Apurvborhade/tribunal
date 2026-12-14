// Settings shared by every process (API, worker).
import { z } from "zod";

export const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x address');

export const BaseEnv = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATABASE_URL: z.string().url(),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  // chain
  CHAIN_ID: z.coerce.number().int().default(84532),            // Base Sepolia
  RPC_URL: z.string().url().default('https://sepolia.base.org'),
  ESCROW_VAULT_ADDRESS: Address,                                // EIP-712 verifyingContract for offers
});
