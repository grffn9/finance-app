import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PlaidClient } from 'plaid';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import { buildApp } from '../src/http/app.js';
import { PlaidProvider } from '../src/providers/plaid/provider.js';
import { PlaidWebhookVerifier } from '../src/providers/plaid/webhook.js';
import type { Providers } from '../src/providers/registry.js';
import { fakeKeyClient, webhookKey } from './plaidWebhookFixtures.js';

// The webhooks about revoked access are in plaidProvider.test.ts.

const db = new PrismaClient();
const silent = { info() {}, warn() {}, error() {} };
const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: process.env.DATABASE_URL,
  APP_API_KEY: 'k'.repeat(32),
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
});

let app: FastifyInstance;
let services: ReturnType<typeof createServices>;
let key: Awaited<ReturnType<typeof webhookKey>>;
/** The access tokens the bank was asked for accounts with: one for each sync. */
let synced: string[];

beforeEach(async () => {
  await db.user.deleteMany();
  await db.connection.deleteMany();
  synced = [];
  key = await webhookKey('key-1');

  // Plaid, without leaving the process. The public token 'n' links the Item 'item-n'.
  const client = {
    item: {
      exchangePublicToken: async ({ public_token }: { public_token: string }) => ({ access_token: `access-${public_token}`, item_id: `item-${public_token}` }),
      get: async () => ({ item: { institution_id: null, institution_name: 'Test Bank' } }),
    },
    accounts: {
      get: async ({ access_token }: { access_token: string }) => {
        synced.push(access_token);
        return { accounts: [] };
      },
    },
    transactions: { sync: async () => ({ added: [], modified: [], removed: [], next_cursor: 'c1', has_more: false }) },
    liabilities: { get: async () => ({ liabilities: { credit: null, mortgage: null, student: null } }) },
  } as unknown as PlaidClient;
  const plaid = new PlaidProvider(client, env);
  const providers: Providers = { plaid, plaidWebhooks: new PlaidWebhookVerifier(fakeKeyClient(key).client), get: () => plaid };
  services = createServices(env, silent, { providers });
  app = await buildApp(env, services, { webRoot: join(tmpdir(), 'finance-app-no-web') });

  const user = await db.user.create({ data: { displayName: 'Test User' } });
  await services.connections.plaidExchange(user.id, '1');
  await services.connections.plaidExchange(user.id, '2');
  synced = [];
});
afterEach(async () => {
  await app.close();
});
afterAll(async () => {
  await db.$disconnect();
});

const post = (body: string, jwt?: string) =>
  app.inject({
    method: 'POST',
    url: '/webhooks/plaid',
    headers: { 'content-type': 'application/json', ...(jwt === undefined ? {} : { 'plaid-verification': jwt }) },
    payload: body,
  });

/** A webhook about the first bank, signed like Plaid's. Indented, so the route has to check the exact text it received. */
async function webhook(type: string, code: string, extra: Record<string, unknown> = {}) {
  const body = JSON.stringify({ webhook_type: type, webhook_code: code, item_id: 'item-1', ...extra }, null, 2);
  const res = await post(body, await key.sign(body));
  expect(res.statusCode).toBe(200);
}

const status = (externalId: string) =>
  db.connection.findFirstOrThrow({ where: { externalId }, select: { status: true, statusReason: true } });
const ACTIVE = { status: 'active', statusReason: null };
/** The work happens after the reply, so wait for it. */
const eventually = (check: () => Promise<void> | void) => vi.waitFor(check, { timeout: 4000, interval: 20 });

/** Syncs the bank after the webhook's work has started. That is its only sync if the webhook did nothing, and a paused bank would not sync. */
async function expectNothingChanged() {
  await new Promise(setImmediate);
  expect(await services.sync.syncByExternalId('plaid', 'item-1')).toMatchObject({ ok: true });
  expect(synced).toEqual(['access-1']);
  expect(await status('item-1')).toEqual(ACTIVE);
}

describe('Plaid webhooks', () => {
  it.each([
    ['TRANSACTIONS', 'SYNC_UPDATES_AVAILABLE'],
    ['LIABILITIES', 'DEFAULT_UPDATE'],
    ['ITEM', 'NEW_ACCOUNTS_AVAILABLE'],
  ])('sync only the bank they name on %s %s', async (type, code) => {
    await webhook(type, code);

    await eventually(() => expect(synced).toEqual(['access-1']));
  });

  it.each([
    ['ERROR', 'ITEM_LOGIN_REQUIRED', { error: { error_code: 'ITEM_LOGIN_REQUIRED' } }],
    ['PENDING_EXPIRATION', 'PENDING_EXPIRATION', {}],
    ['PENDING_DISCONNECT', 'PENDING_DISCONNECT', {}],
  ])('ask for a new sign-in to only the bank they name on ITEM %s', async (code, reason, extra) => {
    await webhook('ITEM', code, extra);

    await eventually(async () => expect(await status('item-1')).toEqual({ status: 'reauth_required', statusReason: reason }));
    expect(await status('item-2')).toEqual(ACTIVE);
    expect(synced).toEqual([]);
  });

  it('resume and sync a paused bank on ITEM LOGIN_REPAIRED', async () => {
    await db.connection.updateMany({ data: { status: 'reauth_required', statusReason: 'ITEM_LOGIN_REQUIRED' } });

    await webhook('ITEM', 'LOGIN_REPAIRED');

    await eventually(async () => {
      expect(synced).toEqual(['access-1']);
      expect(await status('item-1')).toEqual(ACTIVE);
    });
    expect(await status('item-2')).toMatchObject({ status: 'reauth_required' });
  });

  it.each([
    ['an ITEM ERROR that a new sign-in would not fix', 'ITEM', 'ERROR', { error: { error_code: 'INSTITUTION_DOWN' } }],
    ['a code the app does not handle', 'TRANSACTIONS', 'INITIAL_UPDATE', {}],
    ['a bank that is not linked here', 'ITEM', 'PENDING_EXPIRATION', { item_id: 'item-unknown' }],
  ])('change nothing on %s', async (_case, type, code, extra) => {
    await webhook(type, code, extra);

    await expectNothingChanged();
  });

  it('are refused and change nothing without a valid signature', async () => {
    const body = JSON.stringify({ webhook_type: 'ITEM', webhook_code: 'PENDING_EXPIRATION', item_id: 'item-1' });

    const unsigned = await post(body);
    const tampered = await post(body, await key.sign(body.replace('item-1', 'item-2')));

    for (const res of [unsigned, tampered]) {
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'Invalid signature' });
    }
    await expectNothingChanged();
  });
});
