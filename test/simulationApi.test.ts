import { createDb } from '../src/db.js';
import type { FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createServices } from '../src/container.js';
import { buildApp } from '../src/http/app.js';
import { runPath, timeline } from '../src/simulation/engine.js';
import { drawPaths, mulberry32 } from '../src/simulation/random.js';
import { estimateMonthlyAfterTaxCents } from '../src/simulation/tax.js';

const db = createDb();
const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: process.env.DATABASE_URL,
  APP_API_KEY: 'k'.repeat(32),
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
});
const silent = { info() {}, warn() {}, error() {} };
const auth = { authorization: `Bearer ${'k'.repeat(32)}` };

let app: FastifyInstance;
let ids: { alex: string; sam: string; card: string; loan: string; checking: string };

async function connection(userId: string, institutionName: string) {
  return db.connection.create({
    data: { userId, provider: 'plaid', externalId: `item_${Math.random()}`, institutionName, accessTokenCiphertext: 'x' },
  });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-07T12:00:00Z'));
  await db.user.deleteMany();
  await db.simulationRun.deleteMany();
  await db.simulationForm.deleteMany();

  const alex = await db.user.create({ data: { displayName: 'Alex' } });
  const sam = await db.user.create({ data: { displayName: 'Sam' } });
  const schwab = await connection(alex.id, 'Schwab');
  const capOne = await connection(alex.id, 'Capital One');
  const servicer = await connection(sam.id, 'Nelnet');

  const checking = await db.account.create({
    data: { connectionId: schwab.id, externalId: 'chk', name: 'Checking', type: 'depository', subtype: 'checking', currentBalanceCents: 800_000 },
  });
  await db.account.create({
    data: { connectionId: schwab.id, externalId: 'sav', name: 'Savings', type: 'depository', subtype: 'savings', currentBalanceCents: 1_200_000, apyBps: 400 },
  });
  const card = await db.account.create({
    data: {
      connectionId: capOne.id, externalId: 'card', name: 'Venture', mask: '9999', type: 'credit', subtype: 'credit card',
      currentBalanceCents: 120_000, creditLimitCents: 500_000,
      debtProfile: {
        create: {
          aprBps: 2499, aprsJson: JSON.stringify([{ type: 'purchase_apr', bps: 2499, balanceSubjectCents: 120_000 }]),
          minimumPaymentCents: 4_000, nextPaymentDueDate: '2026-11-20', lastStatementBalanceCents: 110_000,
          lastStatementDate: '2026-10-25', lastPaymentCents: 4_000, lastPaymentDate: '2026-11-01',
        },
      },
    },
  });
  const loan = await db.account.create({
    data: {
      connectionId: servicer.id, externalId: 'loan', name: 'Direct Loan', type: 'loan', subtype: 'student', currentBalanceCents: 2_500_000,
      debtProfile: {
        create: {
          aprBps: 525, minimumPaymentCents: 21_000, nextPaymentDueDate: '2026-11-28',
          loanDetailsJson: JSON.stringify({
            kind: 'student', loanName: 'Direct Consolidated', guarantor: 'DEPT OF ED', originationDate: '2015-08-01',
            originationPrincipalCents: 3_000_000, expectedPayoffDate: '2035-08-01', outstandingInterestCents: 0, ytdInterestPaidCents: 0,
            loanStatusType: 'repayment', loanStatusEndDate: null, repaymentPlanType: 'income-driven repayment', repaymentPlanDescription: 'SAVE',
            pslfPaymentsMade: 60, pslfPaymentsRemaining: 60, pslfEligibilityDate: null,
          }),
        },
      },
    },
  });

  // Biweekly paychecks into Alex's checking, and a month of rent and groceries.
  const paydays = ['2026-09-04', '2026-09-18', '2026-10-02', '2026-10-16', '2026-10-30'];
  await db.transaction.createMany({
    data: [
      ...paydays.map((date, i) => ({
        accountId: checking.id, externalId: `pay${i}`, amountCents: -210_000, date, description: 'ACME PAYROLL', category: 'INCOME', categoryDetailed: 'INCOME_WAGES',
      })),
      { accountId: checking.id, externalId: 'rent', amountCents: 150_000, date: '2026-10-01', description: 'RENT', category: 'RENT_AND_UTILITIES' },
      { accountId: card.id, externalId: 'food', amountCents: 50_000, date: '2026-10-05', description: 'KROGER', category: 'FOOD_AND_DRINK', categoryDetailed: 'FOOD_AND_DRINK_GROCERIES' },
      { accountId: card.id, externalId: 'fun', amountCents: 20_000, date: '2026-10-06', description: 'CINEMA', category: 'ENTERTAINMENT' },
    ],
  });

  ids = { alex: alex.id, sam: sam.id, card: card.id, loan: loan.id, checking: checking.id };
  app = await buildApp(env, createServices(env, silent, { db }), { webRoot: join(tmpdir(), 'finance-app-no-web') });
});

afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});
afterAll(async () => {
  await db.user.deleteMany();
  await db.$disconnect();
});

const get = async () => {
  const res = await app.inject({ method: 'GET', url: '/api/simulation', headers: auth });
  expect(res.statusCode).toBe(200);
  return res.json();
};

/** Polls a run until it's no longer running, as the dashboard does. */
async function waitForRun(runId: string) {
  for (let i = 0; i < 400; i++) {
    const res = await app.inject({ method: 'GET', url: `/api/simulation/runs/${runId}`, headers: auth });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    if (body.status !== 'running') return body;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Run ${runId} did not finish`);
}

function fillRequired(form: any) {
  for (const e of form.earners) Object.assign(e, { grossSalaryCents: 9_000_000, age: 52, retirementAge: 65 });
  Object.assign(form.taxes, { filingStatus: 'married_joint', state: 'OH' });
  return form;
}

describe('GET /api/simulation', () => {
  it('derives household inputs from every member’s bank data, with a blank form to fill in', async () => {
    const body = await get();
    const { derived, form, defaults } = body;

    expect(derived.users.map((u: any) => u.displayName)).toEqual(['Alex', 'Sam']);
    expect(derived.incomeStreams).toMatchObject([
      { ownerUserId: ids.alex, accountName: 'Checking', institutionName: 'Schwab', frequency: 'BIWEEKLY', netPayCents: 210_000, monthlyNetCents: 455_000 },
    ]);
    expect(derived.spending).toMatchObject({ monthsOfData: 1, essentialMonthlyCents: 200_000, discretionaryMonthlyCents: 20_000 });
    expect(derived.assets).toMatchObject({ cashCents: 2_000_000, savingsApyBps: 400 });
    expect(derived.credit).toMatchObject({ utilizationBps: 2400, anyOverdue: false });

    const card = derived.debts.find((d: any) => d.accountId === ids.card);
    expect(card).toMatchObject({ ownerUserId: ids.alex, aprBps: 2499, statementDay: 25, dueDay: 20, paidInFull: false });
    const loan = derived.debts.find((d: any) => d.accountId === ids.loan);
    expect(loan).toMatchObject({ ownerUserId: ids.sam, remainingTermMonths: 105, loanDetails: { kind: 'student', pslfPaymentsMade: 60 } });

    expect(form.earners.map((e: any) => e.userId)).toEqual([ids.alex, ids.sam]);
    expect(form.debts.map((d: any) => d.accountId).sort()).toEqual([ids.card, ids.loan].sort());
    expect(body.saved).toBe(false);
    expect(defaults.simulation.runs).toBe(1000);
    expect(body.missing.map((m: any) => m.path)).toContain('taxes.state');
  });

  // Tests run in worker threads, where setting process.env.TZ does nothing, so this needs its own process.
  it('uses the local day when UTC is already in the next month, or still in the last one', async () => {
    const spend = (date: string) => ({ accountId: ids.checking, externalId: date, amountCents: 10_000, date, description: 'RENT', category: 'RENT_AND_UTILITIES' });
    await db.transaction.createMany({ data: ['2025-12-10', '2026-01-10', '2026-12-10'].map(spend) });

    const src = (path: string) => JSON.stringify(new URL(`../src/${path}`, import.meta.url).href);
    const script = `
      const { createDb } = await import(${src('db.ts')});
      const { DebtService } = await import(${src('services/debtService.ts')});
      const { deriveHousehold } = await import(${src('simulation/household.ts')});
      const { estimateMonthlyAfterTaxCents } = await import(${src('simulation/tax.ts')});
      const db = createDb();
      const { asOf, spending, debts } = await deriveHousehold(db, new DebtService(db), new Date(process.env.TEST_NOW));
      await db.$disconnect();
      globalThis.Date = class extends Date {
        constructor(...args) { super(...(args.length ? args : [process.env.TEST_NOW])); }
      };
      console.log(JSON.stringify({
        asOf,
        firstMonth: spending.months[0].month,
        lastMonth: spending.months.at(-1).month,
        loanMonthsLeft: debts.find((d) => d.accountId === process.env.TEST_LOAN).remainingTermMonths,
        takeHomeCents: estimateMonthlyAfterTaxCents(600_000, 0).monthlyNetCents,
      }));
    `;
    const at = (TZ: string, now: string) =>
      JSON.parse(
        execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
          env: { ...process.env, TZ, TEST_NOW: now, TEST_LOAN: ids.loan },
          encoding: 'utf8',
        }),
      );
    const takeHome = (day: string) => estimateMonthlyAfterTaxCents(600_000, 0, day).monthlyNetCents;
    expect(takeHome('2026-12-31')).not.toBe(takeHome('2027-01-01')); // or the tax year would go untested

    // 8 pm on New Year's Eve in New York, already January in UTC.
    expect(at('America/New_York', '2027-01-01T01:00:00Z')).toEqual({
      asOf: '2026-12-31', firstMonth: '2025-12', lastMonth: '2026-11', loanMonthsLeft: 104, takeHomeCents: takeHome('2026-12-31'),
    });
    // 5 am on New Year's Day in Tokyo, still December in UTC.
    expect(at('Asia/Tokyo', '2026-12-31T20:00:00Z')).toEqual({
      asOf: '2027-01-01', firstMonth: '2026-01', lastMonth: '2026-12', loanMonthsLeft: 103, takeHomeCents: takeHome('2027-01-01'),
    });
  });

  it('counts a bank CD as cash, and its rate toward the savings APY, but not an HSA', async () => {
    const checking = await db.account.findUniqueOrThrow({ where: { id: ids.checking } });
    const deposit = { connectionId: checking.connectionId, type: 'depository' };
    await db.account.create({ data: { ...deposit, externalId: 'cd', name: '12-month CD', subtype: 'cd', currentBalanceCents: 1_200_000, apyBps: 500 } });
    await db.account.create({ data: { ...deposit, externalId: 'hsa', name: 'HSA', subtype: 'hsa', currentBalanceCents: 300_000 } });

    const { assets } = (await get()).derived;
    expect(assets).toMatchObject({ cashCents: 3_200_000, savingsApyBps: 450, buckets: { hsa: 300_000 } });
    expect(assets.cashAccounts.map((a: { name: string }) => a.name)).toContain('12-month CD');
  });

  it('counts an investment account of an unknown kind as taxable, and leaves out a 529 plan', async () => {
    const { connectionId } = await db.account.findUniqueOrThrow({ where: { id: ids.checking } });
    const investment = { connectionId, type: 'investment' };
    await db.account.create({ data: { ...investment, externalId: 'other', name: 'Managed account', subtype: 'other', currentBalanceCents: 400_000 } });
    await db.account.create({ data: { ...investment, externalId: 'none', name: 'Advisory account', subtype: null, currentBalanceCents: 50_000 } });
    await db.account.create({ data: { ...investment, externalId: '529', name: 'College fund', subtype: '529', currentBalanceCents: 900_000 } });

    const { assets } = (await get()).derived;
    expect(assets.buckets).toEqual({ traditional: 0, roth: 0, taxable: 450_000, hsa: 0 });
    expect(assets.investmentAccounts.map((a: { name: string }) => a.name).sort()).toEqual(['Advisory account', 'Managed account']);
  });

  it('names the accounts whose bank never sent a balance', async () => {
    const before = (await get()).derived;
    await db.account.updateMany({ where: { id: { in: [ids.checking, ids.loan] } }, data: { currentBalanceCents: null } });
    const { assets, debts } = (await get()).derived;
    expect(assets.cashCents).toBe(before.assets.cashCents - 800_000);
    expect(assets.cashAccounts.filter((a: any) => a.balanceCents === null).map((a: any) => a.name)).toEqual(['Checking']);
    expect(debts.filter((d: any) => d.balanceMissing).map((d: any) => d.accountId)).toEqual([ids.loan]);
  });

  it('does not count a payment linked to a debt as spending on top of the debt itself', async () => {
    const before = (await get()).derived;
    await db.transaction.create({
      data: {
        accountId: ids.checking, externalId: 'loanpay', amountCents: 40_000, date: '2026-10-28', description: 'ACH DEBIT 0042',
        category: 'GENERAL_SERVICES', linkedDebtAccountId: ids.loan, debtLinkSource: 'user',
      },
    });
    const { derived } = await get();
    expect(derived.spending).toEqual(before.spending);
    expect(derived.debts.find((d: any) => d.accountId === ids.loan)).toMatchObject({ minimumPaymentCents: 21_000 });
  });
});

describe('PUT /api/simulation/form', () => {
  it('saves a draft that the next GET returns', async () => {
    const { form } = await get();
    form.earners[0].age = 52;
    form.spending.plannedExpenses = [{ label: 'New roof', amountCents: 1_500_000, month: '2027-05' }];
    const res = await app.inject({ method: 'PUT', url: '/api/simulation/form', headers: auth, payload: form });
    expect(res.statusCode).toBe(200);

    const again = await get();
    expect(again.saved).toBe(true);
    expect(again.form.earners[0].age).toBe(52);
    expect(again.form.spending.plannedExpenses).toEqual([{ label: 'New roof', amountCents: 1_500_000, month: '2027-05' }]);
  });

  it('rejects values that are out of range', async () => {
    const { form } = await get();
    form.earners[0].age = 7;
    const res = await app.inject({ method: 'PUT', url: '/api/simulation/form', headers: auth, payload: form });
    expect(res.statusCode).toBe(400);
  });
});

describe('POST /api/simulation/runs', () => {
  it('refuses to run with required answers missing, but keeps what was typed', async () => {
    const { form } = await get();
    form.earners[0].age = 52;
    const res = await app.inject({ method: 'POST', url: '/api/simulation/runs', headers: auth, payload: form });
    expect(res.statusCode).toBe(422);
    expect(res.json().missing.map((m: any) => m.label)).toContain('Sam: gross salary');
    expect(await db.simulationRun.count()).toBe(0);
    expect((await get()).form.earners[0].age).toBe(52);
  });

  it('accepts a complete form, stores the resolved inputs, and runs the engine in the background', async () => {
    const form = fillRequired((await get()).form);
    form.debts.find((d: any) => d.accountId === ids.card).aprBps = 1999;
    form.simulation.runs = 5;
    const res = await app.inject({ method: 'POST', url: '/api/simulation/runs', headers: auth, payload: form });
    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body).toMatchObject({ status: 'running', runId: expect.any(String) });

    const run = await db.simulationRun.findUniqueOrThrow({ where: { id: body.runId } });
    const inputs = JSON.parse(run.inputsJson);
    expect(inputs.debts.find((d: any) => d.accountId === ids.card)).toMatchObject({ aprBps: 1999, minimumPaymentCents: 4_000 });
    expect(inputs.debts.find((d: any) => d.accountId === ids.loan).student).toMatchObject({ federal: true, repaymentPlan: 'SAVE', pslfPaymentsMade: 60 });
    expect(inputs.earners[0]).toMatchObject({ name: 'Alex', netMonthlyPayCents: 455_000, grossSalaryCents: 9_000_000 });
    expect(inputs.strategies).toHaveLength(7);
    expect(inputs.strategies[0]).toMatchObject({ id: 'minimums-only', steps: [{ kind: 'invest' }], refinance: { policy: 'never' } });
    expect((await get()).saved).toBe(true);

    const done = await waitForRun(body.runId);
    expect(done).toMatchObject({ runId: body.runId, status: 'done', error: null, createdAt: expect.any(String) });
    expect(done.results).toMatchObject({ runs: 5, seed: 42, deterministic: false });
    // Through the later retirement: 13 years from December 2026.
    expect(done.results.months).toHaveLength(156);
    expect(done.results.strategies.map((s: any) => s.id)).toEqual(inputs.strategies.map((s: any) => s.id));
    // Sensitivity runs follow the main ones, over the same 5 runs.
    expect(done.results.sensitivity).toMatchObject({ runs: 5, variants: expect.arrayContaining([expect.objectContaining({ id: 'returnsLow' })]) });
  });

  it('refuses to run when a bonus target has no months', async () => {
    const form = fillRequired((await get()).form);
    form.earners[0].bonusTargetCents = 1_000_000;
    const res = await app.inject({ method: 'POST', url: '/api/simulation/runs', headers: auth, payload: form });
    expect(res.statusCode).toBe(422);
    expect(res.json().missing).toEqual([{ path: `earners.${ids.alex}.bonusMonths`, label: 'Alex: bonus months' }]);
  });
});

describe('GET /api/simulation/runs', () => {
  const start = async () => {
    const form = fillRequired((await get()).form);
    form.simulation.runs = 2;
    return (await app.inject({ method: 'POST', url: '/api/simulation/runs', headers: auth, payload: form })).json().runId as string;
  };

  it('returns the newest run as the latest, and 404 for a run that does not exist', async () => {
    const none = await app.inject({ method: 'GET', url: '/api/simulation/runs/latest', headers: auth });
    expect(none.statusCode).toBe(404);

    const first = await start();
    await waitForRun(first);
    vi.setSystemTime(new Date('2026-11-07T12:05:00Z'));
    const second = await start();
    await waitForRun(second);
    const latest = await app.inject({ method: 'GET', url: '/api/simulation/runs/latest', headers: auth });
    expect(latest.json()).toMatchObject({ runId: second, status: 'done' });

    const missing = await app.inject({ method: 'GET', url: '/api/simulation/runs/nope', headers: auth });
    expect(missing.statusCode).toBe(404);
  });

  it('marks a run failed, with the reason, when the engine throws', async () => {
    await app.close();
    const failing = async () => {
      throw new Error('The engine fell over');
    };
    app = await buildApp(env, createServices(env, silent, { db, simulationEngine: failing }), { webRoot: join(tmpdir(), 'finance-app-no-web') });
    const runId = await start();
    expect(await waitForRun(runId)).toMatchObject({ status: 'failed', error: 'The engine fell over', results: null });
  });

  it('stops a run in progress when the server shuts down, and marks it failed', async () => {
    await app.close();
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    // An engine that only finishes when it is told to stop.
    const endless = (_inputs: unknown, signal: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        started();
        signal.addEventListener('abort', () => reject(signal.reason));
      });
    app = await buildApp(env, createServices(env, silent, { db, simulationEngine: endless }), { webRoot: join(tmpdir(), 'finance-app-no-web') });
    const runId = await start();
    await running;
    await app.close();
    const run = await db.simulationRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run.status).toBe('failed');
    expect(JSON.parse(run.resultsJson!).error).toMatch(/server stopped/i);
    app = await buildApp(env, createServices(env, silent, { db }), { webRoot: join(tmpdir(), 'finance-app-no-web') });
  });

  it('retries saving a finished run, then logs it rather than crashing the server', async () => {
    await app.close();
    const errors: unknown[] = [];
    app = await buildApp(env, createServices(env, { ...silent, error: (o) => errors.push(o) }, { db }), { webRoot: join(tmpdir(), 'finance-app-no-web') });
    await app.ready(); // its startup hook saves too
    const save = vi.spyOn(db.simulationRun, 'updateMany').mockRejectedValue(new Error('disk full'));
    try {
      const runId = await start();
      await vi.waitFor(() => expect(errors).toHaveLength(1), { timeout: 10_000, interval: 25 });
      expect(save).toHaveBeenCalledTimes(3);
      expect(errors[0]).toMatchObject({ runId, err: 'disk full' });
    } finally {
      save.mockRestore();
    }
  });

  it('marks runs the server was still working on when it stopped as failed', async () => {
    const stale = await db.simulationRun.create({ data: { status: 'running', formJson: '{}', inputsJson: '{}' } });
    await app.close();
    app = await buildApp(env, createServices(env, silent, { db }), { webRoot: join(tmpdir(), 'finance-app-no-web') });
    const res = await app.inject({ method: 'GET', url: `/api/simulation/runs/${stale.id}`, headers: auth });
    expect(res.json()).toMatchObject({ status: 'failed', error: expect.stringMatching(/restarted/i) });
  });
});

describe('GET /api/simulation/runs/:id/paths/:strategyId', () => {
  const finished = async (runs: number) => {
    const form = fillRequired((await get()).form);
    form.simulation.runs = runs;
    const runId = (await app.inject({ method: 'POST', url: '/api/simulation/runs', headers: auth, payload: form })).json().runId as string;
    await waitForRun(runId);
    const inputs = JSON.parse((await db.simulationRun.findUniqueOrThrow({ where: { id: runId } })).inputsJson);
    return { runId, inputs };
  };
  const path = (runId: string, strategyId: string, query = '') =>
    app.inject({ method: 'GET', url: `/api/simulation/runs/${runId}/paths/${strategyId}${query}`, headers: auth });
  /** What the API sends: JSON. */
  const json = (v: unknown) => JSON.parse(JSON.stringify(v));

  it('replays the deterministic path month by month, with each debt, the events and each month’s deflator', async () => {
    const { runId, inputs } = await finished(3);
    const res = await path(runId, 'avalanche');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const label = inputs.strategies.find((s: any) => s.id === 'avalanche').label;
    expect(body).toMatchObject({ runId, strategyId: 'avalanche', label, run: null, runs: 3 });
    expect(body.months).toEqual(json(runPath(inputs, 'avalanche').months));
    expect(body.months[0].debts[ids.loan]).toMatchObject({ balanceCents: expect.any(Number), interestCents: expect.any(Number) });
    expect(body.months[0].events).toMatchObject({ missedPayments: [], pmiRemoved: [] });
    expect(body.debts).toEqual(expect.arrayContaining([{ id: ids.card, name: 'Venture' }, { id: ids.loan, name: 'Direct Loan' }]));
    // Divide by the deflator for today's dollars: a year in, a year of inflation.
    expect(body.deflators).toHaveLength(body.months.length);
    expect(body.deflators[11]).toBeCloseTo(1 + inputs.simulation.inflationBps / 10_000, 10);
  });

  it('replays Monte Carlo run N exactly as the simulation drew it, and says when the run or strategy does not exist', async () => {
    const { runId, inputs } = await finished(3);
    const res = await path(runId, 'snowball', '?run=2');
    expect(res.statusCode).toBe(200);
    const tl = timeline(inputs);
    const rng = mulberry32(inputs.simulation.seed);
    drawPaths(inputs, tl, rng);
    const second = drawPaths(inputs, tl, rng);
    expect(res.json()).toMatchObject({ run: 2, runs: 3 });
    expect(res.json().months).toEqual(json(runPath(inputs, 'snowball', second).months));

    for (const bad of ['?run=0', '?run=4', '?run=1.5', '?run=x']) expect((await path(runId, 'snowball', bad)).statusCode).toBe(400);
    expect((await path(runId, 'nope')).statusCode).toBe(404);
    expect((await path('nope', 'snowball')).statusCode).toBe(404);
  });
});
