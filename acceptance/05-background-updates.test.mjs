// Done when: after setup, scheduled syncs (configurable interval + Plaid webhooks)
// automatically refresh connected cash, savings, investment, retirement, and debt balances,
// ingest transactions, run categorization/payment rules, and update spending, recurring
// status, and payoff plans without manual re-entry.
//
// The bank is a local fake of Plaid's API (support/fakePlaid.mjs). The interval is the
// existing SYNC_INTERVAL_MINUTES setting at its smallest value, 1 minute; nobody presses Sync.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { isoDay, startApp, userIdFor } from './support/app.mjs';
import { control, createMember, eventually, goTo, launchBrowser, moneyPattern, newSession, pageText, signIn } from './support/browser.mjs';
import { linkFakeBank, startFakePlaid } from './support/fakePlaid.mjs';

describe('Automatic background updates', { timeout: 15 * 60_000 }, () => {
  let app;
  let bank;
  let browser;
  let page;

  before(async () => {
    bank = await startFakePlaid();
    bank.addAccount({ id: 'acc-checking', name: 'Everyday Checking', type: 'depository', subtype: 'checking', balanceCents: 300000 });
    bank.addAccount({ id: 'acc-savings', name: 'Rainy Day Savings', type: 'depository', subtype: 'savings', balanceCents: 1000000 });
    bank.addAccount({ id: 'acc-brokerage', name: 'Index Brokerage', type: 'investment', subtype: 'brokerage', balanceCents: 2000000 });
    bank.addAccount({ id: 'acc-401k', name: 'Work 401k', type: 'investment', subtype: '401k', balanceCents: 5000000 });
    bank.addAccount({ id: 'acc-card', name: 'Rewards Card', type: 'credit', subtype: 'credit card', balanceCents: 90000, limitCents: 500000, aprPercent: 22.9, minimumPaymentCents: 3500 });
    bank.addTransaction({ accountId: 'acc-checking', amountCents: 2500, date: isoDay(-3), name: 'FIRST COFFEE', merchant: 'First Coffee', category: 'FOOD_AND_DRINK' });

    app = await startApp({ fakePlaidUrl: bank.url, env: { SYNC_INTERVAL_MINUTES: '1' } });
    browser = await launchBrowser();
    const admin = await newSession(browser);
    await signIn(admin.page, app.url, app.admin);
    await createMember(admin.page, { username: 'sam', password: 'Sam-pass-123!', name: 'Sam' });
    ({ page } = await newSession(browser));
    await signIn(page, app.url, { username: 'sam', password: 'Sam-pass-123!' });
    await linkFakeBank(app, await userIdFor(app, 'sam'));
  });

  after(async () => {
    await browser?.close();
    await app?.stop();
    await bank?.close();
  });

  it('refreshes every kind of balance and ingests new transactions on its own schedule', async () => {
    // The bank changes after the first sync.
    bank.setBalance('acc-card', 75000);
    bank.setBalance('acc-savings', 1050000);
    bank.setBalance('acc-brokerage', 2100000);
    bank.setBalance('acc-401k', 5200000);
    bank.addTransaction({ accountId: 'acc-checking', amountCents: 1234, date: isoDay(0), name: 'CORNER BAKERY CAFE', merchant: 'Corner Bakery', category: 'FOOD_AND_DRINK' });

    await eventually(async () => {
      await page.reload();
      await goTo(page, /debt payoff/i);
      await page.waitForLoadState('networkidle');
      const text = await pageText(page);
      assert.match(text, /Rewards Card/);
      assert.match(text, moneyPattern(75000), 'the card balance updated without pressing Sync');
      assert.doesNotMatch(text, moneyPattern(90000));
    }, 180_000);

    await goTo(page, /^spending$/i);
    await page.waitForLoadState('networkidle');
    await page.getByText(/corner bakery/i).first().waitFor({ state: 'visible' });

    // Balances may be shown in Profile or on an Accounts page.
    let profile = '';
    for (const name of [/profile/i, /^accounts$/i]) {
      if (!(await control(page, name).isVisible().catch(() => false)) && name.source !== 'profile') continue;
      await goTo(page, name);
      await page.waitForLoadState('networkidle');
      profile += await pageText(page);
    }
    assert.match(profile, moneyPattern(1050000), 'savings balance refreshed');
    assert.match(profile, moneyPattern(2100000), 'investment balance refreshed');
    assert.match(profile, moneyPattern(5200000), 'retirement balance refreshed');
    assert.ok(bank.calls().filter((c) => c === '/transactions/sync').length >= 2, 'the scheduled sync called the bank again');
  });
});
