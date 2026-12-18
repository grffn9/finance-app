// Done when: a user can mark a transaction/payee recurring (weekly, monthly, annual) and view
// upcoming bills; deterministic (non-AI) rules match merchant, amount tolerance, and cadence
// to surface probable bills/subscriptions for confirmation or dismissal and auto-update
// paid/upcoming status on sync.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { isoDay, startApp, userIdFor } from './support/app.mjs';
import {
  choose,
  click,
  control,
  createMember,
  eventually,
  formWith,
  goTo,
  launchBrowser,
  logPurchase,
  newSession,
  openTransactions,
  pageText,
  rowWith,
  signIn,
} from './support/browser.mjs';
import { linkFakeBank, startFakePlaid, syncNow } from './support/fakePlaid.mjs';

/** Opens the upcoming-bills view (its own page, or a section of Spending). */
async function openBills(page) {
  const bills = control(page, /bills|recurring|subscriptions|upcoming/i);
  if (!(await bills.isVisible().catch(() => false))) await goTo(page, /^spending$/i);
  await control(page, /bills|recurring|subscriptions|upcoming/i).click();
  await page.waitForLoadState('networkidle');
}

describe('Recurring payments and detection', { timeout: 10 * 60_000 }, () => {
  let app;
  let bank;
  let browser;
  let page;
  let userId;

  before(async () => {
    bank = await startFakePlaid();
    bank.addAccount({ id: 'acc-card', name: 'Everyday Card', type: 'credit', subtype: 'credit card', balanceCents: 30000, limitCents: 500000 });
    // Three monthly charges a few cents apart: a subscription a deterministic rule should spot.
    for (const [days, cents] of [[-91, 1199], [-61, 1199], [-30, 1209]]) {
      bank.addTransaction({ accountId: 'acc-card', amountCents: cents, date: isoDay(days), name: 'SPOTIFY USA', category: 'ENTERTAINMENT' });
    }
    // Another regular charge the user will dismiss.
    for (const days of [-84, -56, -28]) bank.addTransaction({ accountId: 'acc-card', amountCents: 4500, date: isoDay(days), name: 'IRONWORKS GYM', category: 'PERSONAL_CARE' });
    // A one-off purchase that must not be flagged.
    bank.addTransaction({ accountId: 'acc-card', amountCents: 8999, date: isoDay(-20), name: 'GARDEN CENTER', category: 'HOME_IMPROVEMENT' });

    app = await startApp({ fakePlaidUrl: bank.url });
    browser = await launchBrowser();
    const admin = await newSession(browser);
    await signIn(admin.page, app.url, app.admin);
    await createMember(admin.page, { username: 'ari', password: 'Ari-pass-123!', name: 'Ari' });
    ({ page } = await newSession(browser));
    await signIn(page, app.url, { username: 'ari', password: 'Ari-pass-123!' });
    userId = await userIdFor(app, 'ari');
    await linkFakeBank(app, userId);
    await page.reload();
  });

  after(async () => {
    await browser?.close();
    await app?.stop();
    await bank?.close();
  });

  it('marks a transaction recurring and shows it among upcoming bills', async () => {
    await openTransactions(page);
    await logPurchase(page, { description: 'Water utility', amount: '38.50', date: isoDay(-2) });
    await openTransactions(page);
    const row = rowWith(page, 'Water utility');
    await row.getByRole('button', { name: /recurring|repeat/i }).first().click();
    await choose(page, /how often|frequency|cadence|repeats|every/i, /monthly|month/i);
    await click(formWith(page, /how often|frequency|cadence|repeats|every/i), /^(save|mark|done|confirm)\b/i);
    await page.waitForLoadState('networkidle');

    await openBills(page);
    const bill = await rowWith(page, 'Water utility').innerText();
    assert.match(bill, /month/i);
    // Next due one month after the last payment.
    const due = new Date();
    due.setDate(due.getDate() - 2);
    due.setMonth(due.getMonth() + 1);
    const monthName = due.toLocaleString('en-US', { month: 'short' });
    assert.ok(new RegExp(`${monthName}|${due.getMonth() + 1}/${due.getDate()}|${isoDayOf(due)}`, 'i').test(bill), `expected the next due date around ${isoDayOf(due)} in: ${bill}`);
  });

  it('surfaces probable subscriptions found by matching rules, for confirmation or dismissal', async () => {
    await openBills(page);
    const text = await pageText(page);
    assert.match(text, /SPOTIFY/i, 'three monthly charges within a few cents are a probable bill');
    assert.match(text, /IRONWORKS GYM/i);
    assert.doesNotMatch(text, /GARDEN CENTER/i, 'a one-off purchase is not a bill');

    await rowWith(page, /SPOTIFY/i).getByRole('button', { name: /confirm|yes|keep|add/i }).first().click();
    await page.waitForLoadState('networkidle');
    await rowWith(page, /IRONWORKS GYM/i).getByRole('button', { name: /dismiss|no|ignore|not a bill/i }).first().click();
    await page.waitForLoadState('networkidle');

    await page.reload();
    await openBills(page);
    const after = await pageText(page);
    assert.match(after, /SPOTIFY/i, 'a confirmed bill stays in upcoming bills');
    assert.doesNotMatch(after, /IRONWORKS GYM/i, 'a dismissed suggestion does not come back');
  });

  it('marks a bill paid when its payment arrives through sync', async () => {
    bank.addTransaction({ accountId: 'acc-card', amountCents: 1209, date: isoDay(0), name: 'SPOTIFY USA', category: 'ENTERTAINMENT' });
    await syncNow(app, userId);
    await eventually(async () => {
      await page.reload();
      await openBills(page);
      assert.match(await rowWith(page, /SPOTIFY/i).innerText(), /paid/i);
    });
  });
});

function isoDayOf(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
