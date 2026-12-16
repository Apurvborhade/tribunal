// End-to-end: provider stores terms, signs an offer, client opens the link.
// Run with the API up:  pnpm tsx --env-file=../../.env scripts/smoke-offers.ts
import { serializeErc6492Signature } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { acceptDomain, acceptTypes } from '@repo/contracts';
import { termsHash } from '@repo/shared';
import { CHAIN_ID, client, expect } from './_client.js';

const VAULT = process.env.ESCROW_VAULT_ADDRESS as `0x${string}`;
if (!VAULT) throw new Error('set ESCROW_VAULT_ADDRESS');

const providerAcct = privateKeyToAccount(generatePrivateKey());
const clientAcct = privateKeyToAccount(generatePrivateKey());
const p = client('provider');
await p.login(providerAcct);

// ---- terms
const myTerms = { title: 'Logo design', description: 'A vector logo for Acme', deliverables: ['logo.svg', 'logo.png'] };
const t1 = await p.call('POST', '/terms', { terms: myTerms });
expect(t1.status === 200 && t1.json.termsHash === termsHash(myTerms).hash, 'server hash == local hash');
const t2 = await p.call('POST', '/terms', { terms: { deliverables: myTerms.deliverables, description: myTerms.description, title: myTerms.title } });
expect(t2.json.termsHash === t1.json.termsHash && t2.json.created === false, 'same terms, different key order -> same hash, not re-created');
const tFloat = await p.call('POST', '/terms', { terms: { ...myTerms, price: 1.5 } });
expect(tFloat.status === 422 && tFloat.json.error === 'invalid_terms', 'floats rejected');
const tNoCsrf = await p.call('POST', '/terms', { terms: myTerms }, { csrf: false });
expect(tNoCsrf.status === 403, 'write without csrf rejected');

// ---- offer
const deadline = Math.floor(Date.now() / 1000) + 7 * 24 * 3600;
const offer = { client: clientAcct.address, amount: '5000000', deadline, termsHash: t1.json.termsHash, nonce: '42' };
const sign = (o: typeof offer, acct = providerAcct) => acct.signTypedData({
  domain: acceptDomain(CHAIN_ID, VAULT), types: acceptTypes, primaryType: 'Accept',
  message: { client: o.client, provider: providerAcct.address, amount: BigInt(o.amount), deadline: o.deadline, termsHash: o.termsHash, nonce: BigInt(o.nonce) },
});

const created = await p.call('POST', '/offers', { ...offer, signature: await sign(offer) });
expect(created.status === 201 && created.json.status === 'open', 'offer stored');

// A list for the two parties: without the signature, and nobody else sees it.
const mine = await p.call('GET', '/offers');
expect(mine.json.items.some((o: any) => o.id === created.json.id && o.role === 'provider' && o.title === myTerms.title && !('signature' in o)), 'provider lists the offer with its title, no signature');
const c = client('client'); await c.login(clientAcct);
expect((await c.call('GET', '/offers')).json.items.some((o: any) => o.id === created.json.id && o.role === 'client'), 'client lists the offer too');
const x = client('stranger'); await x.login(privateKeyToAccount(generatePrivateKey()));
expect((await x.call('GET', '/offers')).json.items.length === 0, 'a stranger lists nothing');

// Smart wallet that is not deployed yet: the vault could not verify this signature, so the API must not store it.
const undeployed = { ...offer, nonce: '41' };
const wrapped = serializeErc6492Signature({ address: clientAcct.address, data: '0x', signature: await sign(undeployed) });
const und = await p.call('POST', '/offers', { ...undeployed, signature: wrapped });
expect(und.status === 422 && und.json.error === 'wallet_not_deployed', 'ERC-6492 signature refused');

const dup = await p.call('POST', '/offers', { ...offer, signature: await sign(offer) });
expect(dup.status === 409 && dup.json.error === 'offer_conflict', 'same nonce -> 409');

const tampered = { ...offer, nonce: '43', amount: '4000000' };
const badSig = await p.call('POST', '/offers', { ...tampered, signature: await sign({ ...tampered, amount: '1' }) });
expect(badSig.status === 422 && badSig.json.error === 'bad_signature', 'signature over different amount rejected');

const otherKey = await p.call('POST', '/offers', { ...tampered, signature: await sign(tampered, clientAcct) });
expect(otherKey.status === 422 && otherKey.json.error === 'bad_signature', 'someone else\'s signature rejected');

const { json: pub } = await p.call('GET', '/config/public');
const overCap = { ...offer, nonce: '44', amount: (BigInt(pub.caps.offerMax) + 1n).toString() };   // cap comes from the deployed vault
const cap = await p.call('POST', '/offers', { ...overCap, signature: await sign(overCap) });
expect(cap.status === 422 && cap.json.error === 'offer_invalid', 'amount over cap rejected');

const noTerms = { ...offer, nonce: '45', termsHash: ('0x' + '11'.repeat(32)) as `0x${string}` };
const nt = await p.call('POST', '/offers', { ...noTerms, signature: await sign(noTerms) });
expect(nt.status === 422 && nt.json.error === 'terms_not_found', 'unknown terms rejected');

const self = { ...offer, nonce: '46', client: providerAcct.address };
const s = await p.call('POST', '/offers', { ...self, signature: await sign(self) });
expect(s.status === 422 && s.json.error === 'offer_invalid', 'offer to yourself rejected');

// ---- client opens the link without logging in
const anon = client('client');
const got = await anon.call('GET', `/offers/${created.json.id}`);
expect(got.status === 200 && got.json.terms.title === 'Logo design' && got.json.signature === created.json.signature, 'public link shows terms + signature');
expect((await anon.call('GET', '/offers/not-an-id')).status === 400, 'malformed id -> 400');
expect((await anon.call('GET', '/offers/01ARZ3NDEKTSV4RRFFQ69G5FAV')).json?.error === 'offer_not_found', 'unknown id -> 404');

console.log('\nALL TERMS + OFFERS CHECKS PASSED');
