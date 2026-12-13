// Canonical JSON for contract terms, and the hash that goes on chain as `termsHash`.
//
// Rules (a subset of RFC 8785 / JCS, chosen so other languages can reproduce them easily):
//   - objects: keys sorted by UTF-16 code units (JS default sort), no duplicate keys
//   - no whitespace anywhere
//   - strings: JSON.stringify escaping; text is NFC-normalised first, so "é" typed two ways hashes the same
//   - numbers: only safe integers (amounts and big values must be decimal STRINGS)
//   - allowed values: object, array, string, safe integer, true, false, null
//   - the result is encoded as UTF-8 and hashed with keccak256
// Vectors in terms.vectors.json pin the exact output; a verifier in another language must match them.
import { keccak256, stringToBytes, type Hex } from 'viem';

export type CanonicalJson = null | boolean | number | string | CanonicalJson[] | { [k: string]: CanonicalJson };

export class CanonicalJsonError extends Error {}

export function canonicalize(value: unknown, path = '$'): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'string':
      return JSON.stringify(value.normalize('NFC'));
    case 'number':
      if (!Number.isSafeInteger(value)) {
        throw new CanonicalJsonError(`${path}: only safe integers are allowed; use a decimal string for ${value}`);
      }
      return Object.is(value, -0) ? '0' : String(value);
    case 'object': {
      if (Array.isArray(value)) {
        return '[' + value.map((v, i) => canonicalize(v, `${path}[${i}]`)).join(',') + ']';
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new CanonicalJsonError(`${path}: only plain objects are allowed`);
      }
      const entries = Object.keys(value).map((k) => [k.normalize('NFC'), (value as Record<string, unknown>)[k]] as const);
      entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      for (let i = 1; i < entries.length; i++) {
        if (entries[i]![0] === entries[i - 1]![0]) throw new CanonicalJsonError(`${path}: duplicate key after NFC: ${entries[i]![0]}`);
      }
      return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + canonicalize(v, `${path}.${k}`)).join(',') + '}';
    }
    default:
      throw new CanonicalJsonError(`${path}: ${typeof value} is not allowed in terms`);
  }
}

export function hashCanonical(canonical: string): Hex {
  return keccak256(stringToBytes(canonical));
}

export function termsHash(terms: unknown): { canonical: string; hash: Hex } {
  const canonical = canonicalize(terms);
  return { canonical, hash: hashCanonical(canonical) };
}
