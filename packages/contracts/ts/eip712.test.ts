import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hashTypedData, recoverTypedDataAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { acceptDomain, acceptTypes } from './eip712.js';

const file = JSON.parse(readFileSync(new URL('./vectors/accept.json', import.meta.url), 'utf8'));

for (const v of file.vectors) {
  test(`golden vector: ${v.name}`, async () => {
    const domain = acceptDomain(v.chainId, v.verifyingContract as Address);
    const message = {
      client: v.client as Address, provider: v.provider as Address, amount: BigInt(v.amount),
      deadline: Number(v.deadline), termsHash: v.termsHash as Hex, nonce: BigInt(v.nonce),
    };
    const args = { domain, types: acceptTypes, primaryType: 'Accept', message } as const;

    assert.equal(hashTypedData(args), v.digest, 'digest drifted: the typed data changed');
    assert.equal(await privateKeyToAccount(file.providerKey).signTypedData(args), v.signature);
    assert.equal(await recoverTypedDataAddress({ ...args, signature: v.signature }), v.provider);
  });
}
