// Change feed (apps/worker) against the local stack. Run the worker(s) with FEED_CONFIRMATIONS=3.
// Checks: offers become funded (matched exactly by provider + nonce), cancelled offers become cancelled,
// evidence becomes committed, confirmations are respected, orphan commits are ignored.
import { keccak256, toBytes, type Hex } from 'viem';
import pg from 'pg';
import { acceptDomain, acceptTypes } from '@repo/contracts';
import { CHAIN_ID, expect } from './_client.js';
import { USDC, VAULT, clientAcct, loggedIn, providerAcct, pub, send, vaultAbi, waitFor } from './_chain.js';

const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
const offerRow = async (id: string) => (await db.query('select status, agreement_id, funded_tx from app.offers where id=$1', [id])).rows[0];
const mine = (n: number) => pub.request({ method: 'anvil_mine' as any, params: [`0x${n.toString(16)}`] as any });

const { p, c } = await loggedIn();
const { json: t } = await p.call('POST', '/terms', { terms: { title: 'Feed job', description: `feed ${Date.now()}` } });
await send(clientAcct, USDC, [{ type: 'function', name: 'mint', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [], stateMutability: 'nonpayable' }], 'mint', [clientAcct.address, 1_000_000n]);
await send(clientAcct, USDC, [{ type: 'function', name: 'approve', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }], stateMutability: 'nonpayable' }], 'approve', [VAULT, 1_000_000n]);

const deadline = Math.floor(Date.now() / 1000) + 86400;
async function makeOffer(nonce: bigint) {
  const o = { client: clientAcct.address, amount: '500', deadline, termsHash: t.termsHash as Hex, nonce: nonce.toString() };
  const signature = await providerAcct.signTypedData({ domain: acceptDomain(CHAIN_ID, VAULT), types: acceptTypes, primaryType: 'Accept',
    message: { ...o, provider: providerAcct.address, amount: 500n, nonce } });
  const r = await p.call('POST', '/offers', { ...o, signature });
  return r.json;
}
async function fund(offerId: string) {
  const before = await pub.readContract({ address: VAULT, abi: vaultAbi, functionName: 'nextId' });
  const { json: v } = await c.call('GET', `/offers/${offerId}`);
  await send(clientAcct, VAULT, vaultAbi, 'createAgreement', [v.provider, BigInt(v.amount), v.deadline, v.termsHash, BigInt(v.nonce), v.signature]);
  return before;
}

console.log('\n=== checks');
// ---- 1. plain offer, and confirmations
const base = BigInt(Date.now()) * 1000n;
const o1 = await makeOffer(base + 1n);
const a1 = await fund(o1.id);
await new Promise((r) => setTimeout(r, 2500));                       // several worker polls
expect((await offerRow(o1.id)).status === 'open', 'not funded before 3 confirmations');
await mine(3);
await waitFor(async () => (await offerRow(o1.id)).status === 'funded', 'offer 1 funded');
const r1 = await offerRow(o1.id);
expect(BigInt(r1.agreement_id) === a1 && /^0x[0-9a-f]{64}$/.test(r1.funded_tx), 'offer linked to the right agreement + tx');
const api1 = await c.call('GET', `/offers/${o1.id}`);
expect(api1.json.status === 'funded' && api1.json.agreementId === String(a1), 'GET /offers/:id shows funded + agreementId');

// ---- 2. two offers identical except nonce; client funds the SECOND
const oA = await makeOffer(base + 2n);
const oB = await makeOffer(base + 3n);
const aB = await fund(oB.id);
await mine(3);
await waitFor(async () => (await offerRow(oB.id)).status === 'funded', 'offer B funded');
expect(BigInt((await offerRow(oB.id)).agreement_id) === aB, 'identical offers: the one whose nonce was used is linked');
expect((await offerRow(oA.id)).status === 'open', 'identical offers: the other stays open');

// ---- 2b. the provider withdraws the open offer A on chain
const stranger = await c.call('POST', `/offers/${oA.id}/cancel`);
expect(stranger.status === 404, 'only the provider can cancel (404 for the client)');
const cx = await p.call('POST', `/offers/${oA.id}/cancel`);
expect(cx.status === 200 && cx.json.tx.function === 'cancelNonce(uint256)' && cx.json.tx.args[0] === oA.nonce, 'cancel returns the cancelNonce transaction');
await send(providerAcct, VAULT, vaultAbi, 'cancelNonce', [BigInt(cx.json.tx.args[0])]);
expect((await offerRow(oA.id)).status === 'open', 'not cancelled before 3 confirmations');
await mine(3);
await waitFor(async () => (await offerRow(oA.id)).status === 'cancelled', 'offer A cancelled');
expect((await c.call('GET', `/offers/${oA.id}`)).json.status === 'cancelled', 'GET /offers/:id shows cancelled');
const again = await p.call('POST', `/offers/${oA.id}/cancel`);
expect(again.status === 409 && again.json.error === 'offer_not_open', 'cancelling twice: 409 offer_not_open');
const fundCancelled = await pub.simulateContract({ account: clientAcct, address: VAULT, abi: vaultAbi, functionName: 'createAgreement',
  args: [providerAcct.address, 500n, deadline, t.termsHash, BigInt(oA.nonce), (await c.call('GET', `/offers/${oA.id}`)).json.signature] }).then(() => 'ok', () => 'reverted');
expect(fundCancelled === 'reverted', 'the chain refuses to fund the cancelled offer');
const reuse = await makeOffer(BigInt(oA.nonce));
expect(reuse.error === 'offer_conflict', 'a used or cancelled nonce cannot be offered again (409)');
const burnt = 900_000_000n + BigInt(Date.now() % 1_000_000);
await send(providerAcct, VAULT, vaultAbi, 'cancelNonce', [burnt]);
const preCancelled = await makeOffer(burnt);
expect(preCancelled.error === 'offer_conflict', 'a nonce cancelled before it was offered is refused (409)');

// ---- 3. evidence committed
await send(providerAcct, VAULT, vaultAbi, 'markDelivered', [a1]);
await send(clientAcct, VAULT, vaultAbi, 'openDispute', [a1]);
await mine(3);
await waitFor(async () => (await c.call('GET', `/agreements/${a1}`)).json?.state === 'Disputed', 'Disputed indexed');
const { slot, put } = await p.upload(a1, 'text/plain', Buffer.from('feed evidence'));
const evRow = async () => (await db.query('select status, committed_tx from app.evidence where id=$1', [slot.json.id])).rows[0];
expect((await evRow()).status === 'uploaded', 'evidence uploaded, not yet committed');
await send(providerAcct, VAULT, vaultAbi, 'commitEvidence', [a1, put!.json.sha256]);
await send(clientAcct, VAULT, vaultAbi, 'commitEvidence', [a1, keccak256(toBytes('no file behind this'))]);   // orphan
await mine(3);
await waitFor(async () => (await evRow()).status === 'committed', 'evidence committed');
expect(/^0x[0-9a-f]{64}$/.test((await evRow()).committed_tx), 'committed_tx stored in app.evidence');
const { rows: [{ n }] } = await db.query("select count(*)::int as n from app.evidence where agreement_id=$1 and status='committed'", [String(a1)]);
expect(n === 1, 'orphan on-chain hash changed nothing');

// ---- 4. cursor reached the end
const { rows: [cur] } = await db.query("select block_number from app.feed_cursor where name='app-state'");
const head = await pub.getBlockNumber();
expect(BigInt(cur.block_number) <= head - 3n && BigInt(cur.block_number) > 0n, 'cursor saved, stays >= 3 blocks behind head');

await db.end();
console.log('\nALL FEED CHECKS PASSED');
