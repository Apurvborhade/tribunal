import { config } from 'dotenv';
config({ path: '../../.env' });
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema/app.ts',
  out: './drizzle',
  schemaFilter: ['app'],
  dbCredentials: { url: process.env.DATABASE_URL! },
});
