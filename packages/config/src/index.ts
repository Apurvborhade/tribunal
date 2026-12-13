import { z } from "zod";

const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x address');

const Env = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  API_PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.string().url(),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  // chain
  CHAIN_ID: z.coerce.number().int().default(84532),            // Base Sepolia
  RPC_URL: z.string().url().default('https://sepolia.base.org'),
  ESCROW_VAULT_ADDRESS: Address,                                // EIP-712 verifyingContract for offers

  // Sign-In With Ethereum: the message's `domain` must equal SIWE_DOMAIN,
  // and the browser origin allowed to call the API with cookies is WEB_ORIGIN.
  SIWE_DOMAIN: z.string().default('localhost:3000'),
  WEB_ORIGIN: z.string().url().default('http://localhost:3000'),

  SESSION_TTL_DAYS: z.coerce.number().int().positive().default(7),

  // Offers. Should mirror the vault's maxEscrow (USDC base units, 6 decimals): 5e6 = 5 USDC.
  OFFER_MAX_AMOUNT: z.string().regex(/^\d+$/).default('5000000').transform(BigInt),
  TERMS_MAX_BYTES: z.coerce.number().int().positive().default(64 * 1024),
});

export type Env = z.infer<typeof Env>;
export const env: Env = Env.parse(process.env);
