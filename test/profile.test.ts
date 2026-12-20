import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import { buildApp } from '../src/http/app.js';
import type { Providers } from '../src/providers/registry.js';

const db = new PrismaClient();
const apiKey = 'k'.repeat(32);
const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: process.env.DATABASE_URL,
  APP_API_KEY: apiKey,
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
});
const silent = { info() {}, warn() {}, error() {} };
const keyAuth = { authorization: `Bearer ${apiKey}` };

let app: FastifyInstance;
let services: ReturnType<typeof createServices>;

async function loginCookie(username: string, password: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
  expect(res.statusCode).toBe(200);
  return String(res.headers['set-cookie']).split(';')[0]!;
}

beforeEach(async () => {
  await db.user.deleteMany();
  await db.simulationForm.deleteMany();
  services = createServices(env, silent, { providers: {} as Providers, db });
  app = await buildApp(env, services, { webRoot: join(tmpdir(), 'finance-app-no-web') });
});

afterEach(async () => {
  await app.close();
});

afterAll(async () => {
  await db.user.deleteMany();
  await db.$disconnect();
});

describe('Financial profile API', () => {
  it('reads an empty profile initially, saves step by step, resumes progress, and marks setup complete', async () => {
    const morgan = await services.auth.createMember({ username: 'morgan', password: 'Morgan-pass-123!', displayName: 'Morgan' });
    const cookie = await loginCookie('morgan', 'Morgan-pass-123!');

    const initial = await app.inject({ method: 'GET', url: '/api/profile', headers: { cookie } });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({
      profile: {
        userId: morgan.id,
        minimumCashBufferCents: 0,
        incomeCents: null,
        payFrequency: null,
        bonusCents: null,
        bonusMonths: [],
        taxState: null,
        taxRateOverrideBps: null,
        builtinStateTaxBps: null,
        effectiveStateTaxBps: null,
        setupStep: 0,
        setupCompletedAt: null,
      },
      accounts: [],
    });

    // Step 1: income and pay frequency
    const step1 = await app.inject({
      method: 'PATCH',
      url: '/api/profile',
      headers: { cookie },
      payload: { incomeCents: 640_000, payFrequency: 'MONTHLY', setupStep: 1 },
    });
    expect(step1.statusCode).toBe(200);
    expect(step1.json().profile).toMatchObject({
      incomeCents: 640_000,
      payFrequency: 'MONTHLY',
      setupStep: 1,
      setupCompletedAt: null,
    });

    // Reloading resumes at step 1 with previous answers kept
    const resumed = await app.inject({ method: 'GET', url: '/api/profile', headers: { cookie } });
    expect(resumed.json().profile).toMatchObject({
      incomeCents: 640_000,
      payFrequency: 'MONTHLY',
      setupStep: 1,
      setupCompletedAt: null,
    });

    // Step 2: bonus
    const step2 = await app.inject({
      method: 'PATCH',
      url: '/api/profile',
      headers: { cookie },
      payload: { bonusCents: 500_000, bonusMonths: [12, 3], setupStep: 2 },
    });
    expect(step2.statusCode).toBe(200);
    expect(step2.json().profile.bonusMonths).toEqual([3, 12]);

    // Step 4: tax location uses built-in static table, and override wins when provided
    const taxBuiltin = await app.inject({
      method: 'PATCH',
      url: '/api/profile',
      headers: { cookie },
      payload: { taxState: 'or', taxRateOverrideBps: null, setupStep: 4 },
    });
    expect(taxBuiltin.statusCode).toBe(200);
    expect(taxBuiltin.json().profile).toMatchObject({
      taxState: 'OR',
      taxRateOverrideBps: null,
      builtinStateTaxBps: 990,
      effectiveStateTaxBps: 990,
    });

    const taxOverride = await app.inject({
      method: 'PATCH',
      url: '/api/profile',
      headers: { cookie },
      payload: { taxRateOverrideBps: 725 },
    });
    expect(taxOverride.json().profile).toMatchObject({
      taxState: 'OR',
      taxRateOverrideBps: 725,
      builtinStateTaxBps: 990,
      effectiveStateTaxBps: 725,
    });

    // Complete setup
    const done = await app.inject({
      method: 'PATCH',
      url: '/api/profile',
      headers: { cookie },
      payload: { setupStep: 4, completeSetup: true },
    });
    expect(done.statusCode).toBe(200);
    expect(done.json().profile.setupCompletedAt).toEqual(expect.any(String));
  });

  it('rejects unknown state codes and out-of-range values', async () => {
    await services.auth.createMember({ username: 'morgan', password: 'Morgan-pass-123!' });
    const cookie = await loginCookie('morgan', 'Morgan-pass-123!');

    expect((await app.inject({ method: 'PATCH', url: '/api/profile', headers: { cookie }, payload: { taxState: 'ZZ' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PATCH', url: '/api/profile', headers: { cookie }, payload: { incomeCents: -1 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PATCH', url: '/api/profile', headers: { cookie }, payload: { taxRateOverrideBps: 10001 } })).statusCode).toBe(400);
  });

  it('manages accounts added by hand and enforces strict per-user privacy', async () => {
    const alex = await services.auth.createMember({ username: 'alex', password: 'Alex-pass-123!', displayName: 'Alex' });
    const blair = await services.auth.createMember({ username: 'blair', password: 'Blair-pass-123!', displayName: 'Blair' });
    const alexCookie = await loginCookie('alex', 'Alex-pass-123!');
    const blairCookie = await loginCookie('blair', 'Blair-pass-123!');

    await app.inject({
      method: 'PUT',
      url: '/api/profile',
      headers: { cookie: alexCookie },
      payload: { incomeCents: 777_700, payFrequency: 'MONTHLY', taxState: 'ME', completeSetup: true },
    });

    const created = await app.inject({
      method: 'POST',
      url: '/api/profile/accounts',
      headers: { cookie: alexCookie },
      payload: { name: 'Alex Roth IRA', kind: 'retirement', subtype: 'roth', balanceCents: 1_525_000 },
    });
    expect(created.statusCode).toBe(201);
    const accId = created.json().id as string;

    // Blair cannot read or touch Alex's profile or manual asset accounts
    expect((await app.inject({ method: 'GET', url: `/api/profile?userId=${alex.id}`, headers: { cookie: blairCookie } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PATCH', url: '/api/profile', headers: { cookie: blairCookie }, payload: { userId: alex.id, incomeCents: 100 } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PATCH', url: `/api/profile/accounts/${accId}`, headers: { cookie: blairCookie }, payload: { balanceCents: 0 } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/profile/accounts/${accId}`, headers: { cookie: blairCookie } })).statusCode).toBe(404);

    // Blair's own profile & simulation stay empty of Alex's private data
    const blairProfile = await app.inject({ method: 'GET', url: '/api/profile', headers: { cookie: blairCookie } });
    expect(blairProfile.json()).toMatchObject({ profile: { userId: blair.id, incomeCents: null }, accounts: [] });
    const blairSim = await app.inject({ method: 'GET', url: '/api/simulation', headers: { cookie: blairCookie } });
    expect(blairSim.body).not.toContain('777700');
    expect(blairSim.body).not.toContain('Alex Roth IRA');

    // Alex can update and delete their own account; APP_API_KEY can inspect by userId
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/profile/accounts/${accId}`,
      headers: { cookie: alexCookie },
      payload: { balanceCents: 2_000_000 },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().balanceCents).toBe(2_000_000);

    const viaKey = await app.inject({ method: 'GET', url: `/api/profile?userId=${alex.id}`, headers: keyAuth });
    expect(viaKey.statusCode).toBe(200);
    expect(viaKey.json().accounts).toHaveLength(1);

    const deleted = await app.inject({ method: 'DELETE', url: `/api/profile/accounts/${accId}`, headers: { cookie: alexCookie } });
    expect(deleted.statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/api/profile', headers: { cookie: alexCookie } })).json().accounts).toEqual([]);
  });

  it('pre-fills simulation inputs from the saved profile and keeps bank + manual assets live across syncs and edits', async () => {
    const quinn = await services.auth.createMember({ username: 'quinn', password: 'Quinn-pass-123!', displayName: 'Quinn' });
    const cookie = await loginCookie('quinn', 'Quinn-pass-123!');

    // Quinn also has linked Plaid bank accounts alongside accounts added by hand.
    const conn = await db.connection.create({
      data: { userId: quinn.id, provider: 'plaid', externalId: 'item_quinn', institutionName: 'Ally', accessTokenCiphertext: 'x' },
    });
    const bankSavings = await db.account.create({
      data: { connectionId: conn.id, userId: quinn.id, externalId: 'bsav', name: 'Bank Savings', type: 'depository', subtype: 'savings', currentBalanceCents: 1_000_000 },
    });
    await db.account.create({
      data: { connectionId: conn.id, userId: quinn.id, externalId: 'broth', name: 'Bank Roth', type: 'investment', subtype: 'roth', currentBalanceCents: 500_000 },
    });

    await app.inject({
      method: 'PUT',
      url: '/api/profile',
      headers: { cookie },
      payload: { incomeCents: 710_000, payFrequency: 'MONTHLY', bonusCents: 400_000, bonusMonths: [3], taxState: 'OR', taxRateOverrideBps: 810, completeSetup: true },
    });
    const manualSavings = (
      await app.inject({ method: 'POST', url: '/api/profile/accounts', headers: { cookie }, payload: { name: 'Emergency Savings', kind: 'savings', balanceCents: 500_000 } })
    ).json();
    const manualChecking = (
      await app.inject({ method: 'POST', url: '/api/profile/accounts', headers: { cookie }, payload: { name: 'Credit union', kind: 'checking', balanceCents: 70_000 } })
    ).json();
    const withChecking = (await app.inject({ method: 'GET', url: '/api/simulation', headers: { cookie } })).json();
    expect(withChecking.derived.assets.cashCents).toBe(1_570_000); // checking added by hand is cash, like savings
    await app.inject({ method: 'DELETE', url: `/api/profile/accounts/${manualChecking.id}`, headers: { cookie } });
    await app.inject({ method: 'POST', url: '/api/profile/accounts', headers: { cookie }, payload: { name: 'Brokerage', kind: 'investment', balanceCents: 300_000 } });
    await app.inject({ method: 'POST', url: '/api/profile/accounts', headers: { cookie }, payload: { name: 'Quinn Roth IRA', kind: 'retirement', balanceCents: 1_525_000 } });
    await app.inject({ method: 'POST', url: '/api/profile/accounts', headers: { cookie }, payload: { name: 'Work 401k', kind: 'retirement', subtype: 'traditional', balanceCents: 2_000_000 } });

    const sim = await app.inject({ method: 'GET', url: '/api/simulation', headers: { cookie } });
    expect(sim.statusCode).toBe(200);
    const body = sim.json();
    const earner = body.form.earners.find((e: { userId: string }) => e.userId === quinn.id);
    expect(earner).toMatchObject({
      grossSalaryCents: 8_520_000,
      payFrequency: 'MONTHLY',
      bonusTargetCents: 400_000,
      bonusMonths: [3],
    });
    // Asset form fields stay null so live bank + manual totals never freeze into a stale draft.
    expect(body.form.assets).toMatchObject({
      cashCents: null,
      taxableCents: null,
      rothCents: null,
      traditionalCents: null,
      hsaCents: null,
    });
    expect(body.derived.assets).toMatchObject({
      cashCents: 1_500_000,
      buckets: {
        taxable: 300_000,
        roth: 2_025_000,
        traditional: 2_000_000,
        hsa: 0,
      },
    });
    expect(body.form.taxes).toMatchObject({
      state: 'OR',
      stateTaxBps: 810,
    });
    expect(body.profile).toMatchObject({
      userId: quinn.id,
      incomeCents: 710_000,
      effectiveStateTaxBps: 810,
    });

    // Save the form as a draft (and complete required age/filingStatus/spending), then update both bank & manual balances.
    body.form.earners[0].age = 40;
    body.form.earners[0].retirementAge = 65;
    body.form.taxes.filingStatus = 'single';
    body.form.spending.essentialMonthlyCents = 200_000;
    body.form.spending.discretionaryMonthlyCents = 50_000;
    body.form.simulation.runs = 2;
    await app.inject({ method: 'PUT', url: '/api/simulation/form', headers: { cookie }, payload: body.form });

    await db.account.update({ where: { id: bankSavings.id }, data: { currentBalanceCents: 1_200_000 } });
    await app.inject({
      method: 'PATCH',
      url: `/api/profile/accounts/${manualSavings.id}`,
      headers: { cookie },
      payload: { balanceCents: 700_000 },
    });

    const refreshed = (await app.inject({ method: 'GET', url: '/api/simulation', headers: { cookie } })).json();
    expect(refreshed.derived.assets.cashCents).toBe(1_900_000);
    expect(refreshed.form.assets.cashCents).toBeNull();

    const runRes = await app.inject({ method: 'POST', url: '/api/simulation/runs', headers: { cookie }, payload: refreshed.form });
    expect(runRes.statusCode).toBe(202);
    const run = await db.simulationRun.findUniqueOrThrow({ where: { id: runRes.json().runId } });
    expect(JSON.parse(run.inputsJson).assets.cashCents).toBe(1_900_000);
  });

  it('does not invent default bonus months when a bonus has no months saved', async () => {
    const sam = await services.auth.createMember({ username: 'sam', password: 'Sam-pass-123!', displayName: 'Sam' });
    const cookie = await loginCookie('sam', 'Sam-pass-123!');

    await app.inject({
      method: 'PUT',
      url: '/api/profile',
      headers: { cookie },
      payload: { incomeCents: 500_000, bonusCents: 200_000, bonusMonths: [], completeSetup: true },
    });

    const sim = (await app.inject({ method: 'GET', url: '/api/simulation', headers: { cookie } })).json();
    const earner = sim.form.earners.find((e: { userId: string }) => e.userId === sam.id);
    expect(earner.bonusTargetCents).toBe(200_000);
    expect(earner.bonusMonths).toBeNull();
    expect(sim.missing.map((m: { path: string }) => m.path)).toContain(`earners.${sam.id}.bonusMonths`);
  });
});
