// Tiny test client: a cookie jar per wallet + SIWE login. Used by the smoke scripts.
import type { PrivateKeyAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';

export const API = process.env.API_URL ?? 'http://localhost:4000';
export const DOMAIN = process.env.SIWE_DOMAIN ?? 'localhost:3000';
export const CHAIN_ID = Number(process.env.CHAIN_ID ?? 84532);

export function client(label: string) {
  let cookie = '';
  let csrf = '';
  async function call(method: string, path: string, body?: unknown, opts: { csrf?: boolean } = {}) {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (cookie) headers.cookie = cookie;
    if (csrf && opts.csrf !== false) headers['x-tribunal-csrf'] = csrf;
    const res = await fetch(API + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0]!;
    const text = await res.text();
    console.log(`[${label}]`, method, path, '->', res.status, text.slice(0, 140));
    return { status: res.status, json: text ? JSON.parse(text) : null };
  }
  /** Raw bytes upload (evidence PUT). */
  async function put(path: string, bytes: Buffer, opts: { csrf?: boolean; contentType?: string } = {}) {
    const headers: Record<string, string> = { 'content-type': opts.contentType ?? 'application/octet-stream' };
    if (cookie) headers.cookie = cookie;
    if (csrf && opts.csrf !== false) headers['x-tribunal-csrf'] = csrf;
    const res = await fetch(API + path, { method: 'PUT', headers, body: new Uint8Array(bytes) });
    const text = await res.text();
    console.log(`[${label}]`, 'PUT', path, `(${bytes.length}b) ->`, res.status, text.slice(0, 140));
    return { status: res.status, json: text ? JSON.parse(text) : null };
  }
  /** Raw download. */
  async function download(path: string) {
    const res = await fetch(API + path, { headers: cookie ? { cookie } : {} });
    const body = Buffer.from(await res.arrayBuffer());
    console.log(`[${label}]`, 'GET', path, '->', res.status, `${body.length}b`);
    return { status: res.status, body, headers: res.headers };
  }
  /** Slot + PUT in one go. */
  async function upload(agreementId: bigint | string, mime: string, bytes: Buffer, filename = 'f', declared = bytes.length) {
    const slot = await call('POST', `/agreements/${agreementId}/evidence`, { kind: 'file', mime, size: declared, filename });
    if (slot.status !== 201) return { slot, put: null };
    return { slot, put: await put(slot.json.upload.url, bytes) };
  }

  async function login(account: PrivateKeyAccount) {
    const { json: n } = await call('POST', '/auth/nonce', { address: account.address });
    const message = createSiweMessage({
      domain: DOMAIN, address: account.address, chainId: CHAIN_ID, nonce: n.nonce, uri: `http://${DOMAIN}`,
      version: '1', issuedAt: new Date(), expirationTime: new Date(Date.now() + 5 * 60 * 1000),
    });
    const v = await call('POST', '/auth/verify', { message, signature: await account.signMessage({ message }) });
    csrf = v.json.csrfToken;
  }
  return { call, put, download, upload, login, anon: () => client(label + '/anon') };
}

export const expect = (cond: unknown, what: string) => {
  if (!cond) { console.error('\nFAIL:', what); process.exit(1); }
  console.log('  ok -', what);
};
