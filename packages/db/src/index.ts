import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';

export * from './schema/app.js';
export * from './schema/chain.js';

export function createDb(databaseUrl: string) {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
  const db = drizzle({ client: pool });
  return { db, pool };
}

export type Db = ReturnType<typeof createDb>['db'];
export * from './opinions.js';
export * from './cases.js';
