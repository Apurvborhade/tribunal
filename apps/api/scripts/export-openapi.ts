// Writes apps/api/openapi.json from the route schemas. No DB, chain or secrets needed.
// Run after changing any route: pnpm --filter api openapi   (commit the result)
import { writeFileSync } from 'node:fs';

// Placeholders: building the app parses env, but nothing here connects to anything.
const placeholders: Record<string, string> = {
  DATABASE_URL: 'postgres://openapi:openapi@localhost:5432/openapi',
  ESCROW_VAULT_ADDRESS: '0x0000000000000000000000000000000000000001',
  EVIDENCE_MASTER_KEY: Buffer.alloc(32).toString('base64'),
  LOG_LEVEL: 'error',
};
for (const [k, v] of Object.entries(placeholders)) process.env[k] ??= v;

const { buildApp } = await import('../src/app.js');
const { pool } = await import('../src/lib/context.js');
const app = await buildApp();
await app.ready();
const doc = app.swagger();
const out = new URL('../openapi.json', import.meta.url);
writeFileSync(out, JSON.stringify(doc, null, 2) + '\n');
await app.close();
await pool.end();
console.log(`wrote ${out.pathname}: ${Object.keys((doc as any).paths).length} paths`);
