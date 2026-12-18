// Done when: a user can link a Plaid or manual payment to a debt, with rules auto-linking
// future synced payments, updating paid-this-cycle status and manual balances; at $0, the
// debt marks paid off and its minimum reallocates to the next target.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { addManualDebt, isoDay, startApp, userIdFor } from './support/app.mjs';
import {
  activateStrategy,
  amountNear,
  createMember,
  eventually,
  goTo,
  launchBrowser,
  linkToDebt,
  logPurchase,
  moneyPattern,
  newSession,
  openTransactions,
  overrideExtra,
  rowWith,
  signIn,
} from './support/browser.mjs';
import { linkFakeBank, startFakePlaid, syncNow } from './support/fakePlaid.mjs';

const RECOMMENDED = /recommend|suggested|plan(ned)? payment|pay this|pay next/i;

describe('Linked debt payments and rollover', { timeout: 10 * 60_000 }, () => {
  let app;
  let bank;
  let browser;
  let page;
  let userId;

  async function debtPayoff() {
    await page.reload();
    await goTo(page, /debt payoff/i);
    await page.waitForLoadState('networkidle');
  }

  before(async () => {
    bank = await startFakePlaid();
    bank.addAccount({ id: 'acc-checking', name: 'Everyday Checking', type: 'depository', subtype: 'checking', balanceCents: 500000 });
    app = await startApp({ fakePlaidUrl: bank.url });
    browser = await launchBrowser();
    const admin = await newSession(browser);
    await signIn(admin.page, app.url, app.admin);
    await createMember(admin.page, { username: 'lee', password: 'Lee-pass-123!', name: 'Lee' });
    ({ page } = await newSession(browser));
    await signIn(page, app.url, { username: 'lee', password: 'Lee-pass-123!' }, { income: '6000' });
    userId = await userIdFor(app, 'lee');
    await addManualDebt(app, userId, { name: 'Dental Plan', type: 'loan', subtype: 'other', balanceCents: 30000, aprBps: 0, minimumPaymentCents: 10000 });
    await addManualDebt(app, userId, { name: 'Old Car Loan', type: 'loan', subtype: 'auto', balanceCents: 200000, aprBps: 500, minimumPaymentCents: 15000 });
    await linkFakeBank(app, userId);

    await goTo(page, /debt payoff/i);
    await activateStrategy(page, /snowball/i);
    await overrideExtra(page, '0');
  });

  after(async () => {
    await browser?.close();
    await app?.stop();
    await bank?.close();
  });

  it('starts with each debt getting only its minimum (snowball, no extra)', async () => {
    await debtPayoff();
    assert.equal(await amountNear(page, { label: RECOMMENDED, within: 'Old Car Loan' }), 15000);
  });

  it('links a manual payment to a debt, marking it paid this cycle and lowering its balance', async () => {
    await openTransactions(page);
    await logPurchase(page, { description: 'Check to Dental Office', amount: '100.00' });
    await linkToDebt(page, 'Check to Dental Office', 'Dental Plan');

    await eventually(async () => {
      await debtPayoff();
      const row = await rowWith(page, 'Dental Plan').innerText();
      assert.match(row, /paid this (cycle|month|period)|paid for this (cycle|month)|✓ paid/i);
      assert.equal(await amountNear(page, { label: /balance|owed|remaining/i, within: 'Dental Plan' }), 20000);
    });
  });

  it('links a synced bank payment and saves a rule that links future ones automatically', async () => {
    bank.addTransaction({ accountId: 'acc-checking', amountCents: 5000, date: isoDay(-1), name: 'DENTAL OFFICE PMT 0423', category: 'LOAN_PAYMENTS' });
    await syncNow(app, userId);
    await page.reload();
    await openTransactions(page);
    await page.getByText('DENTAL OFFICE PMT 0423').first().waitFor({ state: 'visible' });
    await linkToDebt(page, 'DENTAL OFFICE PMT 0423', 'Dental Plan', { rule: true });

    await eventually(async () => {
      await debtPayoff();
      assert.equal(await amountNear(page, { label: /balance|owed|remaining/i, within: 'Dental Plan' }), 15000);
    });

    // The next payment arrives through sync and links itself; the debt is now paid off.
    bank.addTransaction({ accountId: 'acc-checking', amountCents: 15000, date: isoDay(0), name: 'DENTAL OFFICE PMT 0517', category: 'LOAN_PAYMENTS' });
    await syncNow(app, userId);

    await eventually(async () => {
      await debtPayoff();
      const row = await rowWith(page, 'Dental Plan').innerText();
      assert.match(row, /paid off/i);
      assert.match(row, moneyPattern(0));
      // Its $100 minimum now goes to the next target.
      assert.equal(await amountNear(page, { label: RECOMMENDED, within: 'Old Car Loan' }), 25000);
    });
  });
});
