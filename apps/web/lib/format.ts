import type { Role, TermsDoc } from './types';

/** USDC base units -> "1,250.50". Exact: never goes through a float. */
export function money(base: string | bigint): string {
  const n = BigInt(base);
  const whole = (n / 1_000_000n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (n % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac.padEnd(2, '0')}` : whole;
}
export const usdc = (base: string | bigint) => `${money(base)} USDC`;

/** "400", "1,250.5" -> base units, or null if it is not a plain amount. */
export function parseAmount(text: string): bigint | null {
  const t = text.trim().replace(/,(?=\d{3}(\D|$))/g, '');
  const m = /^(\d{1,15})(?:\.(\d{1,6}))?$/.exec(t);
  if (!m) return null;
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0'));
}

/** Same rounding as the vault: the client's share rounds down, the provider gets the rest. */
export function split(amount: string | bigint, clientPct: number) {
  const a = BigInt(amount);
  const client = (a * BigInt(clientPct)) / 100n;
  return { client, provider: a - client };
}
export const fee = (amount: string | bigint, feeBps: number) => (BigInt(amount) * BigInt(feeBps)) / 10_000n;

export const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

const ms = (t: number | string) => (typeof t === 'number' ? t * 1000 : new Date(t).getTime());
export const day = (t: number | string) =>
  new Date(ms(t)).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
export const shortDay = (t: number | string) =>
  new Date(ms(t)).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
export const dayTime = (t: number | string) =>
  new Date(ms(t)).toLocaleString('en-GB', { day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', hour12: true });

/** "6 days", "5 hours", "12 minutes". Rounds down, so it never promises time that is not there. */
export function timeLeft(until: number, now: number): string {
  const s = Math.max(0, until - now);
  const unit = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  if (s >= 2 * 86_400) return unit(Math.floor(s / 86_400), 'day');
  if (s >= 3600) return unit(Math.floor(s / 3600), 'hour');
  if (s >= 60) return unit(Math.floor(s / 60), 'minute');
  return 'less than a minute';
}
export const duration = (seconds: number) => timeLeft(seconds, 0);

export function fileSize(n: number): string {
  if (n < 1024) return `${n} bytes`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${Number((n / 1024 / 1024).toFixed(1))} MB`;
}

/** Names come from the terms the provider wrote; the address is the fallback. */
export function partyNames(terms: TermsDoc | null, a: { client: string; provider: string }): Record<Role, string> {
  const pick = (v: unknown, addr: string) => (typeof v === 'string' && v.trim() ? v.trim() : shortAddress(addr));
  return { client: pick(terms?.parties?.client, a.client), provider: pick(terms?.parties?.provider, a.provider) };
}
export const other = (r: Role): Role => (r === 'client' ? 'provider' : 'client');
