import dotenv from 'dotenv';
import { defineConfig } from 'prisma/config';

dotenv.config();
dotenv.config({ path: '.env.migration' });

// Generation works without secrets. Migration commands require an explicit URL.
// A separate owner URL can be supplied to the CLI; the API uses DATABASE_URL only.
const url = process.env['MIGRATION_DATABASE_URL'] ?? process.env['DATABASE_URL'];
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  ...(url ? { datasource: { url } } : {}),
});
