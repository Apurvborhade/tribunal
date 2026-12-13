import { z } from 'zod';

export const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x address');
export const Hex = z.string().regex(/^0x[0-9a-fA-F]*$/, 'must be 0x hex');
export const Bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'must be 32 bytes of 0x hex');
/** Big integers travel as decimal strings in JSON, never numbers. */
export const UIntString = z.string().regex(/^(0|[1-9]\d*)$/, 'must be a non-negative integer as a decimal string');
