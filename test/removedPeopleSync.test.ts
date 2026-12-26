import { PrismaClient } from '@prisma/client';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import type { NormalizedAccount } from '../src/domain/types.js';
import { connectionAad, TokenCipher } from '../src/lib/crypto.js';
import type { Providers } from '../src/providers/registry.js';

const db = new PrismaClient();
const encryptionKey = Buffer.alloc(32, 1).toString('base64');
const cipher = new TokenCipher(encryptionKey);

const account: NormalizedAccount = {
  externalId: 'chk',
  name: 'Checking',
  officialName: null,
  mask: '0001',
  type: 'depository',
  subtype: 'checking',
  currency: 'USD',
  isClosed: false,
  currentBalanceCents: 1,
  availableBalanceCents: 1,
  creditLimitCents: null,
  apyBps: null,
  supportsTransactions: true,
};

/** Which banks were asked for data, and from which cursor. */
let asked: string[] = [];
const bank = {
  name: 'plaid',
  fetchAccounts: async (c: { externalId: string }) => [{ ...account, externalId: `${c.externalId}_chk` }],
  syncTransactions: async (c: { externalId: string }, cursor: string | null) => {
    asked.push(`${c.externalId} from ${cursor}`);
    return { upserted: [], removedExternalIds: [], nextCursor: 'c1' };
  },
  fetchDebtProfiles: async () => [],
};

function app(settings: NodeJS.ProcessEnv) {
  const env = loadEnv({ DATABASE_URL: 'file:unused.db', APP_API_KEY: 'k'.repeat(32), TOKEN_ENCRYPTION_KEY: encryptionKey, ...settings });
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { log, sync: createServices(env, log, { db, providers: { get: () => bank } as unknown as Providers }).sync };
}
const access = { CF_ACCESS_TEAM_DOMAIN: 'team', CF_ACCESS_AUD: 'aud' };

async function person(name: string, emails: string[]) {
  const externalId = `bank_${name}`;
  await db.user.create({
    data: {
      displayName: name,
      accessEmails: { create: emails.map((email) => ({ email })) },
      connections: {
        create: { provider: 'plaid', externalId, institutionName: 'Bank', accessTokenCiphertext: cipher.encrypt('tok', connectionAad('plaid', externalId)) },
      },
    },
  });
}

beforeEach(async () => {
  asked = [];
  await db.user.deleteMany();
  await person('alex', ['old@example.com', 'alex@example.com']);
  await person('blair', ['blair@example.com']);
  await person('casey', []);
});
afterAll(() => db.$disconnect());

it("doesn't sync the banks of people who were taken off ALLOWED_EMAILS, and goes on where it stopped when they are back", async () => {
  const both = { ...access, SIGN_IN_WITH_ACCESS: 'true', ALLOWED_EMAILS: 'Alex@Example.com, blair@example.com' };
  await app(both).sync.syncAll();
  expect(asked.sort()).toEqual(['bank_alex from null', 'bank_blair from null']);

  asked = [];
  const { sync, log } = app({ ...both, ALLOWED_EMAILS: 'alex@example.com' });
  expect(await sync.syncAll()).toHaveLength(1);
  expect(asked).toEqual(['bank_alex from c1']);
  expect(log.info).toHaveBeenCalledWith({ skipped: 2 }, expect.stringContaining('ALLOWED_EMAILS'));

  asked = [];
  await app(both).sync.syncAll();
  expect(asked.sort()).toEqual(['bank_alex from c1', 'bank_blair from c1']);
});

it.each([
  ['people sign in with a password behind Access', { ...access, ALLOWED_EMAILS: 'alex@example.com' }],
  ['there is no Access', {}],
])('syncs everyone when %s', async (_name, settings) => {
  await app(settings).sync.syncAll();
  expect(asked).toHaveLength(3);
});
