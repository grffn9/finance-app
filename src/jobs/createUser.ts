// Usage: npm run user:create -- "Alex"
import { PrismaClient } from '@prisma/client';
import 'dotenv/config';

const name = process.argv.slice(2).join(' ').trim();
if (!name) {
  console.error('Usage: npm run user:create -- "Display Name"');
  process.exit(1);
}
const db = new PrismaClient();
try {
  const user = await db.user.create({ data: { displayName: name } });
  console.log(`Created user "${user.displayName}" with id ${user.id}`);
} finally {
  await db.$disconnect();
}
