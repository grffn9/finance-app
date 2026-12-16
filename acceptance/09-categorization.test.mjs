// Done when: a user can view synced and manual purchases together, assign or split them
// across categories (excluding transfers and linked debt payments), and save
// merchant/description rules to auto-categorize future syncs.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { isoDay, startApp, userIdFor } from './support/app.mjs';
import {
  addTarget,
  amountNear,
  choose,
  click,
  createMember,
  eventually,
  fill,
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

const spent = (page, cat) => amountNear(page, { label: /spent/i, within: cat });

/** Opens the category editor on a transaction row. */
async function openCategorize(page, txn) {
  await openTransactions(page);
  const row = page
    .locator('li, tr, article, [role=row], [role=listitem], div')
    .filter({ hasText: txn })
    .filter({ has: page.getByRole('button', { name: /categor|edit|split/i }).or(page.getByRole('combobox')) })
    .last();
  const button = row.getByRole('button', { name: /categor|edit/i }).first();
  if (await button.isVisible().catch(() => false)) await button.click();
  return row;
}

describe('Transaction categorization', { timeout: 10 * 60_000 }, () => {
  let app;
  let bank;
  let browser;
  let page;
  let userId;

  before(async () => {
    bank = await startFakePlaid();
    bank.addAccount({ id: 'acc-checking', name: 'Joint Checking', type: 'depository', subtype: 'checking', balanceCents: 400000 });
    bank.addTransaction({ accountId: 'acc-checking', amountCents: 5520, date: isoDay(0), name: 'TRADER JOES #123', category: 'GENERAL_MERCHANDISE' });
    bank.addTransaction({ accountId: 'acc-checking', amountCents: 10000, date: isoDay(0), name: 'TARGET T-0911', category: 'GENERAL_MERCHANDISE' });
    bank.addTransaction({ accountId: 'acc-checking', amountCents: 50000, date: isoDay(0), name: 'ONLINE TRANSFER TO SAVINGS', category: 'TRANSFER_OUT', detailed: 'TRANSFER_OUT_SAVINGS' });
    app = await startApp({ fakePlaidUrl: bank.url });
    browser = await launchBrowser();
    const admin = await newSession(browser);
    await signIn(admin.page, app.url, app.admin);
    await createMember(admin.page, { username: 'kai', password: 'Kai-pass-123!', name: 'Kai' });
    ({ page } = await newSession(browser));
    await signIn(page, app.url, { username: 'kai', password: 'Kai-pass-123!' });
    userId = await userIdFor(app, 'kai');
    await linkFakeBank(app, userId);
    await addTarget(page, { category: 'Groceries', amount: '400', period: 'monthly' });
    await addTarget(page, { category: 'Household', amount: '300', period: 'monthly' });
    await page.reload();
  });

  after(async () => {
    await browser?.close();
    await app?.stop();
    await bank?.close();
  });

  it('lists synced and manual purchases together', async () => {
    await openTransactions(page);
    await logPurchase(page, { description: 'Farmers market', amount: '20.00', category: /Groceries/ });
    await openTransactions(page);
    const text = await pageText(page);
    assert.match(text, /TRADER JOES/);
    assert.match(text, /Farmers market/);
  });

  it('assigns a category, and splits one purchase across two', async () => {
    await openCategorize(page, /TRADER JOES/);
    await choose(page, /category/i, /Groceries/);
    const save = page.getByRole('button', { name: /^(save|apply|done)\b/i }).first();
    if (await save.isVisible().catch(() => false)) await save.click();
    await page.waitForLoadState('networkidle');

    await openCategorize(page, /TARGET T-0911/);
    await click(page, /split/i);
    const amounts = page.getByLabel(/amount/i);
    const categories = page.getByLabel(/category/i);
    if ((await amounts.count()) < 2) await click(page, /add (a )?(split|line|row|category)/i);
    await categories.nth(0).selectOption({ label: 'Groceries' }).catch(() => choose(page, /category/i, /Groceries/));
    await amounts.nth(0).fill('60');
    await categories.nth(1).selectOption({ label: 'Household' });
    await amounts.nth(1).fill('40');
    await click(formWith(page, /amount/i), /^(save|apply|done|split)\b/i);
    await page.waitForLoadState('networkidle');

    await goTo(page, /^spending$/i);
    await eventually(async () => {
      await page.reload();
      await goTo(page, /^spending$/i);
      assert.equal(await spent(page, 'Groceries'), 5520 + 6000 + 2000);
      assert.equal(await spent(page, 'Household'), 4000);
    });
  });

  it('keeps transfers out of category spending', async () => {
    await openTransactions(page);
    const row = await rowWith(page, 'ONLINE TRANSFER TO SAVINGS').innerText();
    assert.match(row, /transfer/i);
    await goTo(page, /^spending$/i);
    const total = (await spent(page, 'Groceries')) + (await spent(page, 'Household'));
    assert.equal(total, 17520, 'the $500 transfer counts toward no category');
  });

  it('saves a merchant rule that categorizes future synced purchases', async () => {
    await openCategorize(page, /TRADER JOES/);
    await click(page, /rule|always|future/i);
    const match = page.getByLabel(/merchant|description|contains|match/i).first();
    if (await match.isVisible().catch(() => false)) await match.fill('TRADER JOES');
    const cat = page.getByLabel(/category/i).last();
    if (await cat.isVisible().catch(() => false)) await choose(page, /category/i, /Groceries/).catch(() => {});
    await click(formWith(page, /merchant|description|contains|match|category/i), /^(save|create|add)\b/i);
    await page.waitForLoadState('networkidle');

    bank.addTransaction({ accountId: 'acc-checking', amountCents: 1000, date: isoDay(0), name: 'TRADER JOES #456', category: 'GENERAL_MERCHANDISE' });
    await syncNow(app, userId);

    await eventually(async () => {
      await page.reload();
      await goTo(page, /^spending$/i);
      assert.equal(await spent(page, 'Groceries'), 5520 + 6000 + 2000 + 1000, 'the new Trader Joe\'s purchase was filed under Groceries on its own');
    });
    await openTransactions(page);
    assert.match(await rowWith(page, 'TRADER JOES #456').innerText(), /Groceries/);
  });
});
