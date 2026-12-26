// Settings for the Prisma CLI (generate, db push, studio). The app itself connects in src/db.ts.
import 'dotenv/config';
import { defineConfig } from 'prisma/config';
import { databaseUrl } from './src/lib/databaseUrl.js';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  // `prisma generate` works without a database, for example while the Docker image is built.
  datasource: { url: process.env.DATABASE_URL ? databaseUrl(process.env.DATABASE_URL) : undefined },
});
