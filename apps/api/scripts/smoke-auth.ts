// End-to-end check of the login flow with a throwaway wallet.
// Run with the API up:  pnpm tsx scripts/smoke-auth.ts
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';

const API = process.env.API_URL ?? 'http://localhost:4000';
const DOMAIN = process.env.SIWE_DOMAIN ?? 'localhost:3000';
const CHAIN_ID = Number(process.env.CHAIN_ID ?? 84532);

const account = privateKeyToAccount(generatePrivateKey());
let cookie = '';

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0]!;
  const text = await res.text();
  console.log(method, path, '->', res.status, text.slice(0, 160));
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const expect = (cond: boolean, what: string) => { if (!cond) { console.error('FAIL:', what); process.exit(1); } };

// 1. nonce
const { json: n } = await call('POST', '/auth/nonce', { address: account.address });

// 2. build + sign EIP-4361 message (this is what the frontend + wallet do)
const message = createSiweMessage({
  domain: DOMAIN, address: account.address, chainId: CHAIN_ID, nonce: n.nonce,
  uri: `http://${DOMAIN}`, version: '1', statement: 'Sign in to Tribunal',
  issuedAt: new Date(), expirationTime: new Date(Date.now() + 5 * 60 * 1000),
});
const signature = await account.signMessage({ message });

// 3. verify
const v = await call('POST', '/auth/verify', { message, signature });
expect(v.status === 200 && !!cookie, 'login succeeds and sets cookie');

// replaying the same signed message must fail (nonce is single-use)
const saved = cookie; cookie = '';
const replay = await call('POST', '/auth/verify', { message, signature });
expect(replay.status === 401 && replay.json.error === 'nonce_invalid', 'replay rejected');
cookie = saved;

// 5. cookie works
const me = await call('GET', '/me');
expect(me.status === 200 && me.json.address === account.address.toLowerCase(), '/me returns address');

// CSRF: logout without header must fail, with header succeeds
const noCsrf = await call('POST', '/auth/logout');
expect(noCsrf.status === 403 && noCsrf.json.error === 'csrf_failed', 'write without csrf rejected');
const out = await call('POST', '/auth/logout', undefined, { 'x-tribunal-csrf': v.json.csrfToken });
expect(out.status === 204, 'logout ok');

// revoked session is dead immediately
cookie = saved;
const after = await call('GET', '/me');
expect(after.status === 401, 'revoked session rejected');

// tampered signature
const n2 = await call('POST', '/auth/nonce', { address: account.address });
const msg2 = message.replace(n.nonce, n2.json.nonce);
const bad = await call('POST', '/auth/verify', { message: msg2, signature }); // signature is for the old message
expect(bad.status === 401 && bad.json.error === 'bad_signature', 'bad signature rejected');

console.log('\nALL AUTH CHECKS PASSED');
