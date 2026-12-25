// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const page = readFileSync(join(import.meta.dirname, '..', 'public', 'console.html'), 'utf8');

const debt = {
  accountId: 'acc_card', institutionName: 'Test Bank', name: 'Card', mask: null, balanceOwedCents: 50_000,
  aprBps: 2499, aprSource: 'manual', minimumPaymentCents: 4000, minimumPaymentSource: 'manual',
  // A rule of 31 falls on the 30th in November, so the date alone does not give the saved day.
  nextPaymentDueDate: '2026-11-30', dueDateSource: 'manual', manualPaymentDueDay: 31, missing: [],
};

/** What the page sent to save terms. */
let saved: unknown[];
const prompt = vi.fn<(message: string, value?: unknown) => string | null>();
const alert = vi.fn<(message: string) => void>();

/** Runs the real page against a fake API and waits for the debts to be listed. */
async function openConsole(over: Partial<Record<keyof typeof debt, unknown>> = {}) {
  const replies: Record<string, unknown> = {
    'GET /api/users': [{ id: 'u_alex', displayName: 'Alex' }],
    'GET /api/config': { plaid: null },
    'GET /api/users/u_alex/connections': [],
    'GET /api/users/u_alex/debts': { totalOwedCents: 50_000, debts: [{ ...debt, ...over }] },
    'PUT /api/accounts/acc_card/debt-terms': {},
  };
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    const key = `${init.method} ${path}`;
    if (!(key in replies)) throw new Error(`Unexpected request: ${key}`);
    if (init.method === 'PUT') saved.push(JSON.parse(init.body as string));
    return new Response(JSON.stringify(replies[key]));
  });
  document.documentElement.innerHTML = page;
  // Scripts set through innerHTML do not run, which also keeps Plaid's CDN script out.
  new Function(document.querySelector('script:not([src])')!.textContent!)();
  document.getElementById('load')!.click();
  await vi.waitFor(() => expect(editButton()).toBeDefined());
}

const editButton = () => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Edit terms');

/** Answers the prompts in order (`undefined` = press OK on what is filled in) and waits for the page to settle. */
async function editTerms(...answers: (string | undefined)[]) {
  for (const a of answers) prompt.mockImplementationOnce((_message, value) => a ?? String(value ?? ''));
  editButton()!.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  saved = [];
  prompt.mockReset().mockReturnValue(null);
  alert.mockReset();
  vi.stubGlobal('prompt', prompt);
  vi.stubGlobal('alert', alert);
});
afterEach(() => vi.unstubAllGlobals());

describe('"Edit terms" in the developer console', () => {
  it('keeps the saved due day when only the APR is changed', async () => {
    await openConsole();
    await editTerms('26.99', undefined, undefined);
    expect(saved).toEqual([{ userId: 'u_alex', aprBps: 2699, minimumPaymentCents: 4000, paymentDueDay: 31 }]);
  });

  it.each([
    ['APR', ['26.99%', undefined, undefined]],
    ['Minimum payment', [undefined, '1,200', undefined]],
    ['Due day', [undefined, undefined, '15th']],
    ['APR', ['Infinity', undefined, undefined]],
  ])('refuses a value for %s that is not a number: %j', async (field, answers) => {
    await openConsole();
    await editTerms(...answers);
    expect(saved).toEqual([]);
    expect(alert).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`${field} must be a number`));
  });

  it('clears the saved values when the fields are left blank', async () => {
    await openConsole();
    await editTerms('', ' ', '');
    expect(saved).toEqual([{ userId: 'u_alex', aprBps: null, minimumPaymentCents: null, paymentDueDay: null }]);
  });

  it('leaves the fields blank when the values come from the bank', async () => {
    await openConsole({ aprSource: 'provider', minimumPaymentSource: 'provider', dueDateSource: 'provider', manualPaymentDueDay: null });
    await editTerms(undefined, undefined, undefined);
    expect(saved).toEqual([{ userId: 'u_alex', aprBps: null, minimumPaymentCents: null, paymentDueDay: null }]);
  });
});
