import { and, desc, eq, gt, or } from 'drizzle-orm';
import { parseAbi } from 'viem';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { ulid } from 'ulid';
import { isErc6492Signature, type Address as Addr, type Hex as HexT } from 'viem';
import { z } from 'zod';
import { env } from '@repo/config';
import { UINT128_MAX, UINT48_MAX, acceptDomain, acceptTypes } from '@repo/contracts';
import { offers, terms } from '@repo/db';
import { ErrorCode, HttpError } from '@repo/shared';
import { db, publicClient } from '../lib/context.js';
import { Address, Bytes32, Hex, UIntString } from '../lib/schemas.js';
import { requireSession } from '../lib/session.js';
import { getVaultParams, offerCap } from '../lib/vault.js';

const nonceAbi = parseAbi(['function usedNonce(address provider, uint256 nonce) view returns (bool)']);

const UINT256_MAX = (1n << 256n) - 1n;
const MIN_DEADLINE_SECONDS = 60 * 60;              // at least 1 hour of work time
const MAX_DEADLINE_SECONDS = 365 * 24 * 60 * 60;   // at most 1 year out
const DEFAULT_LINK_TTL_SECONDS = 7 * 24 * 60 * 60; // offer link shown as open for 7 days by default

const OfferView = z.object({
  id: z.string(),
  status: z.enum(['open', 'funded', 'expired', 'cancelled']),
  provider: z.string(),
  client: z.string(),
  amount: z.string(),
  deadline: z.number(),
  termsHash: z.string(),
  nonce: z.string(),
  signature: z.string(),
  expiresAt: z.string(),
  createdAt: z.string(),
  // set once the client has funded it on chain (by the change feed worker)
  agreementId: z.string().nullable(),
  fundedTx: z.string().nullable(),
  // what the client's wallet needs to call vault.createAgreement
  chainId: z.number(),
  vault: z.string(),
});

type OfferRow = typeof offers.$inferSelect;

function view(o: OfferRow) {
  const now = new Date();
  const expired = o.status === 'open' && (o.expiresAt <= now || o.deadline <= now);
  return {
    id: o.id,
    status: expired ? ('expired' as const) : o.status,
    provider: o.provider,
    client: o.client,
    amount: o.amount.toString(),
    deadline: Math.floor(o.deadline.getTime() / 1000),
    termsHash: o.termsHash,
    nonce: o.nonce,
    signature: o.signature,
    expiresAt: o.expiresAt.toISOString(),
    createdAt: o.createdAt.toISOString(),
    agreementId: o.agreementId?.toString() ?? null,
    fundedTx: o.fundedTx,
    chainId: env.CHAIN_ID,
    vault: env.ESCROW_VAULT_ADDRESS.toLowerCase(),
  };
}

export const offerRoutes: FastifyPluginAsyncZod = async (app) => {
  // ---------------------------------------------------------------- create
  app.post('/offers', {
    preHandler: requireSession,
    schema: {
      body: z.object({
        client: Address,
        amount: UIntString,             // USDC base units
        deadline: z.number().int(),     // unix seconds
        termsHash: Bytes32,
        nonce: UIntString,
        signature: Hex,
        expiresAt: z.number().int().optional(), // unix seconds; when the link stops being shown as open
      }),
      response: { 201: OfferView },
    },
  }, async (req, reply) => {
    const b = req.body;
    const provider = req.session!.address;             // the signer is ALWAYS the logged-in user
    const client = b.client.toLowerCase() as Addr;
    const amount = BigInt(b.amount);
    const nonce = BigInt(b.nonce);
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Cheap range checks first: anything the contract would reject, reject here.
    const bad = (message: string) => new HttpError(422, ErrorCode.offer_invalid, message);
    if (client === provider) throw bad('client and provider must differ');
    if (amount === 0n) throw bad('amount must be > 0');
    if (amount > UINT128_MAX) throw bad('amount does not fit uint128');
    const cap = await offerCap();
    if (amount > cap) throw bad(`amount exceeds the cap of ${cap} base units`);
    if (nonce > UINT256_MAX) throw bad('nonce does not fit uint256');
    if (b.deadline > UINT48_MAX) throw bad('deadline does not fit uint48');
    if (b.deadline < nowSec + MIN_DEADLINE_SECONDS) throw bad('deadline must be at least 1 hour from now');
    if (b.deadline > nowSec + MAX_DEADLINE_SECONDS) throw bad('deadline must be within 1 year');

    if ((await getVaultParams()).paused) throw new HttpError(503, ErrorCode.vault_paused, 'New agreements are paused; try again later');
    const used = await publicClient.readContract({ address: env.ESCROW_VAULT_ADDRESS as Addr, abi: nonceAbi, functionName: 'usedNonce', args: [provider, nonce] });
    if (used) throw new HttpError(409, ErrorCode.offer_conflict, 'This nonce was already used or cancelled on chain');

    const expiresAtSec = Math.min(b.expiresAt ?? nowSec + DEFAULT_LINK_TTL_SECONDS, b.deadline);
    if (expiresAtSec <= nowSec) throw bad('expiresAt must be in the future');

    // 2. Terms must have been stored first (POST /terms), so the client can read what they fund.
    const [t] = await db.select({ hash: terms.hash }).from(terms).where(eq(terms.hash, b.termsHash.toLowerCase())).limit(1);
    if (!t) throw new HttpError(422, ErrorCode.terms_not_found, 'Upload the terms with POST /terms first');

    // 3. Signature: exactly the typed data the vault will check in createAgreement.
    // ERC-6492 wraps the signature of a smart wallet that is not deployed yet. verifyTypedData accepts it, but the
    // vault (ERC-1271 only) does not: the client could never fund the offer. The wallet must be deployed first.
    if (isErc6492Signature(b.signature as HexT)) {
      throw new HttpError(422, ErrorCode.wallet_not_deployed, 'This smart wallet is not on chain yet. Send any transaction from it, then sign again.');
    }
    const ok = await publicClient.verifyTypedData({
      address: provider,
      domain: acceptDomain(env.CHAIN_ID, env.ESCROW_VAULT_ADDRESS as Addr),
      types: acceptTypes,
      primaryType: 'Accept',
      message: { client, provider, amount, deadline: b.deadline, termsHash: b.termsHash as HexT, nonce },
      signature: b.signature as HexT,
    });
    if (!ok) throw new HttpError(422, ErrorCode.bad_signature, 'Signature does not match the offer and your address');

    // 4. Store. unique(provider, nonce) turns a replay or nonce reuse into a 409.
    const [row] = await db.insert(offers).values({
      id: ulid(),
      provider,
      client,
      amount,
      deadline: new Date(b.deadline * 1000),
      termsHash: b.termsHash.toLowerCase(),
      nonce: b.nonce,
      signature: b.signature,
      expiresAt: new Date(expiresAtSec * 1000),
    }).onConflictDoNothing().returning();
    if (!row) throw new HttpError(409, ErrorCode.offer_conflict, 'You already used this nonce for another offer');

    return reply.code(201).send(view(row));
  });

  // ---------------------------------------------------------------- list mine (sent and received), still open
  // Funded offers are agreements (GET /agreements); this is what has not become one yet.
  app.get('/offers', {
    preHandler: requireSession,
    schema: {
      description: 'Offers not funded yet that you sent or were sent, newest first (at most 100).',
      response: {
        200: z.object({
          items: z.array(OfferView.omit({ signature: true, nonce: true }).extend({
            role: z.enum(['client', 'provider']), title: z.string().nullable(),
          })),
        }),
      },
    },
  }, async (req) => {
    const me = req.session!.address;
    const now = new Date();
    const rows = await db.select({ offer: offers, canonical: terms.canonical }).from(offers)
      .innerJoin(terms, eq(terms.hash, offers.termsHash))
      .where(and(
        // The sender also sees offers whose link has expired: the signature stays fundable until the
        // deadline, so they must still be able to find and cancel them.
        or(eq(offers.provider, me), and(eq(offers.client, me), gt(offers.expiresAt, now))),
        eq(offers.status, 'open'), gt(offers.deadline, now),
      ))
      .orderBy(desc(offers.createdAt))
      .limit(100);
    return {
      items: rows.map((r) => {
        const { signature: _s, nonce: _n, ...rest } = view(r.offer);
        const title = (JSON.parse(r.canonical) as { title?: unknown }).title;
        return { ...rest, role: r.offer.provider === me ? ('provider' as const) : ('client' as const), title: typeof title === 'string' ? title : null };
      }),
    };
  });

  // ---------------------------------------------------------------- read (public by id)
  // Anyone holding the link can view it: the id is a ULID with 80 random bits, so it is not guessable.
  // The offer is only usable by `client` anyway: the signature binds the client's address.
  app.get('/offers/:id', {
    schema: {
      params: z.object({ id: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, 'not an offer id') }),
      response: { 200: OfferView.extend({ terms: z.record(z.string(), z.unknown()) }) },
    },
  }, async (req) => {
    const [row] = await db
      .select({ offer: offers, canonical: terms.canonical })
      .from(offers)
      .innerJoin(terms, eq(terms.hash, offers.termsHash))
      .where(eq(offers.id, req.params.id))
      .limit(1);
    if (!row) throw new HttpError(404, ErrorCode.offer_not_found, 'No such offer');
    return { ...view(row.offer), terms: JSON.parse(row.canonical) };
  });

  // ---------------------------------------------------------------- cancel (provider)
  // A signed offer stays fundable until its deadline, whatever our database says: only the chain can
  // withdraw it. This returns the transaction the provider's wallet sends (vault.cancelNonce); the
  // offer shows `cancelled` once the change feed sees it on chain. Until then the client could still fund it.
  app.post('/offers/:id/cancel', {
    preHandler: requireSession,
    schema: {
      params: z.object({ id: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, 'not an offer id') }),
      response: {
        200: z.object({
          offerId: z.string(),
          tx: z.object({ chainId: z.number(), contract: z.string(), function: z.literal('cancelNonce(uint256)'), args: z.tuple([z.string()]) }),
        }),
      },
    },
  }, async (req) => {
    const [o] = await db.select().from(offers).where(and(eq(offers.id, req.params.id), eq(offers.provider, req.session!.address))).limit(1);
    if (!o) throw new HttpError(404, ErrorCode.offer_not_found, 'No such offer of yours');
    if (o.status !== 'open' || o.deadline <= new Date()) {
      throw new HttpError(409, ErrorCode.offer_not_open, `This offer is ${o.deadline <= new Date() && o.status === 'open' ? 'past its deadline and can no longer be funded' : o.status}`);
    }
    return {
      offerId: o.id,
      tx: { chainId: env.CHAIN_ID, contract: env.ESCROW_VAULT_ADDRESS.toLowerCase(), function: 'cancelNonce(uint256)' as const, args: [o.nonce] as [string] },
    };
  });
};
