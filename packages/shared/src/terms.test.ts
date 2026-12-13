import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalize, termsHash, CanonicalJsonError } from './terms.js';

const { vectors } = JSON.parse(readFileSync(new URL('./terms.vectors.json', import.meta.url), 'utf8'));

for (const v of vectors) {
  test(`vector: ${v.name}`, () => {
    const { canonical, hash } = termsHash(v.input);
    assert.equal(canonical, v.canonical);
    assert.equal(hash, v.hash);
  });
}

test('key order in the input does not change the hash', () => {
  assert.equal(termsHash({ a: 1, b: 2 }).hash, termsHash({ b: 2, a: 1 }).hash);
});

test('rejects floats, huge numbers, undefined, functions, dates', () => {
  for (const bad of [{ x: 1.5 }, { x: 2 ** 60 }, { x: undefined }, { x: () => 1 }, { x: new Date(0) }, { x: NaN }]) {
    assert.throws(() => canonicalize(bad), CanonicalJsonError);
  }
});
