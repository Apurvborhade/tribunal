import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpinionError, opinionHash } from './opinion.js';

const doc = {
  version: 1, agreementId: '42', round: 1, clientPct: 30,
  termsHash: '0x' + 'ab'.repeat(32),
  summary: 'Partly delivered.', reasoning: 'The logo was delivered as SVG but not PNG.',
  findings: [{ issue: 'PNG delivered?', finding: 'No' }],
  evidenceConsidered: [{ evidenceId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', sha256: '0x' + 'cd'.repeat(32), submittedBy: '0x' + '11'.repeat(20) }],
  issuedAt: '2026-12-13T00:00:00.000Z',
};

test('pinned vector: hash is keccak256 of canonical JSON', () => {
  const r = opinionHash(doc);
  assert.equal(r.canonical.slice(0, 40), '{"agreementId":"42","clientPct":30,"evid');
  assert.equal(r.hash, '0xf5ed32a66856ee88e11b64b98ef0559516127d90663e8a93600e81b353c51b24');
});

test('changing the split, round or agreement changes the hash', () => {
  const h = opinionHash(doc).hash;
  for (const patch of [{ clientPct: 31 }, { round: 2 }, { agreementId: '43' }, { reasoning: doc.reasoning + ' ' }]) {
    assert.notEqual(opinionHash({ ...doc, ...patch }).hash, h, JSON.stringify(patch));
  }
});

test('malformed documents rejected', () => {
  for (const bad of [{ ...doc, clientPct: 101 }, { ...doc, round: 3 }, { ...doc, summary: '' }, { ...doc, termsHash: '0xAB' }]) {
    assert.throws(() => opinionHash(bad), OpinionError);
  }
});
