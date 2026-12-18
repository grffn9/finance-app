// Done when: on Debt Payoff, a user can compare/activate a strategy, derive extra monthly
// debt funds from profile income minus targets and minimums (with override), and see
// per-debt recommended payments auto-updating with balances.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { addManualDebt, startApp, userIdFor } from './support/app.mjs';
import {
  activateStrategy,
  addTarget,
  amountNear,
  createMember,
  eventually,
  goTo,
  launchBrowser,
  newSession,
  overrideExtra,
  pageText,
  signIn,
} from './support/browser.mjs';

const EXTRA = /extra/i;
const RECOMMENDED = /recommend|suggested|plan(ned)? payment|pay this|pay next/i;

const recommended = (page, debt) => amountNear(page, { label: RECOMMENDED, within: debt });

describe('Strategy and payment plan', { timeout: 10 * 60_000 }, () => {
  let app;
  let browser;
  let page;
  let userId;

  before(async () => {
    app = await startApp();
    browser = await launchBrowser();
    const admin = await newSession(browser);
    await signIn(admin.page, app.url, app.admin);
    await createMember(admin.page, { username: 'pat', password: 'Pat-pass-123!', name: 'Pat' });
    ({ page } = await newSession(browser));
    await signIn(page, app.url, { username: 'pat', password: 'Pat-pass-123!' }, { income: '6000' });
    userId = await userIdFor(app, 'pat');
    await addManualDebt(app, userId, { name: 'High Rate Card', type: 'credit', subtype: 'credit card', balanceCents: 100000, aprBps: 2500, minimumPaymentCents: 5000 });
    await addManualDebt(app, userId, { name: 'Small Store Card', type: 'credit', subtype: 'credit card', balanceCents: 50000, aprBps: 1000, minimumPaymentCents: 2500 });
  });
  after(async () => {
    await browser?.close();
    await app?.stop();
  });

  it('compares strategies side by side', async () => {
    await goTo(page, /debt payoff/i);
    await page.waitForLoadState('networkidle');
    const text = await pageText(page);
    assert.match(text, /avalanche/i);
    assert.match(text, /snowball/i);
    assert.match(text, /interest|debt.free|months?|payoff date/i, 'each strategy shows what it would achieve');
  });

  it('derives extra monthly funds from profile income minus targets and minimums', async () => {
    await goTo(page, /debt payoff/i);
    const before = await amountNear(page, { label: EXTRA });
    assert.ok(before > 0, 'income of $6,000 a month leaves extra money for debt');
    await addTarget(page, { category: 'Groceries', amount: '200', period: 'monthly' });
    await goTo(page, /debt payoff/i);
    await page.waitForLoadState('networkidle');
    assert.equal(await amountNear(page, { label: EXTRA }), before - 20000, 'a new $200 monthly target leaves $200 less for debt');
  });

  it('activates a strategy and recommends a payment for each debt, honoring an override', async () => {
    await goTo(page, /debt payoff/i);
    await activateStrategy(page, /avalanche/i);
    await overrideExtra(page, '300');
    await page.reload();
    await goTo(page, /debt payoff/i);

    await eventually(async () => {
      assert.equal(await amountNear(page, { label: EXTRA }), 30000);
      assert.equal(await recommended(page, 'High Rate Card'), 35000, 'avalanche: highest APR gets its minimum plus all the extra');
      assert.equal(await recommended(page, 'Small Store Card'), 2500, 'avalanche: the other debt gets its minimum');
    });

    await activateStrategy(page, /snowball/i);
    await eventually(async () => {
      assert.equal(await recommended(page, 'Small Store Card'), 32500, 'snowball: smallest balance gets its minimum plus the extra');
      assert.equal(await recommended(page, 'High Rate Card'), 5000);
    });
  });

  it('updates the recommended payments when a balance changes', async () => {
    const res = await app.api(`/api/accounts/${(await debtId(app, userId, 'Small Store Card'))}/manual-debt`, {
      method: 'PATCH',
      body: JSON.stringify({ userId, balanceCents: 20000 }),
    });
    assert.equal(res.status, 200);
    await eventually(async () => {
      await page.reload();
      await goTo(page, /debt payoff/i);
      await page.waitForLoadState('networkidle');
      const small = await recommended(page, 'Small Store Card');
      const high = await recommended(page, 'High Rate Card');
      assert.ok(small <= 20000, 'never recommends paying more than is owed');
      assert.equal(small + high, 37500, 'what the smaller debt no longer needs goes to the next debt');
    });
  });
});

async function debtId(app, userId, name) {
  const { body } = await app.api(`/api/users/${userId}/debts`);
  const list = Array.isArray(body) ? body : (body.debts ?? []);
  const debt = list.find((d) => JSON.stringify(d).includes(name));
  assert.ok(debt, `no debt named ${name}`);
  return debt.accountId ?? debt.id;
}
