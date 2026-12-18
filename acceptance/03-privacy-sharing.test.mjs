// Done when: every bank connection, manual account, income, debt, category, and transaction
// belongs to a user and stays private by default (hidden from other members' API responses,
// views, and household totals); an owner can share or unshare individual items with the
// household so shared views and totals include only shared items plus the viewer's own items.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { addManualDebt, startApp, userIdFor } from './support/app.mjs';
import {
  addTarget,
  amountNear,
  control,
  createMember,
  eventually,
  goTo,
  launchBrowser,
  logPurchase,
  newSession,
  pageText,
  setShared,
  signIn,
} from './support/browser.mjs';
import { INSTITUTION, linkFakeBank, startFakePlaid } from './support/fakePlaid.mjs';

const SECRETS = ['Alex Private Visa', 'Alex Hobby Fund', 'Alex Secret Purchase', 'Alex Checking', INSTITUTION, '$7,777'];

/** Opens Debt Payoff in its household (shared) view. */
async function householdDebts(page) {
  await goTo(page, /debt payoff/i);
  const household = control(page, /household|shared/i);
  await household.waitFor({ state: 'visible' });
  await household.click();
  await page.waitForLoadState('networkidle');
}

describe('Private and shared household ownership', { timeout: 15 * 60_000 }, () => {
  let app;
  let bank;
  let browser;
  let alex;
  let blair;

  before(async () => {
    bank = await startFakePlaid();
    bank.addAccount({ id: 'acc-alex-checking', name: 'Alex Checking', type: 'depository', subtype: 'checking', balanceCents: 250000 });
    app = await startApp({ fakePlaidUrl: bank.url });
    browser = await launchBrowser();
    const admin = await newSession(browser);
    await signIn(admin.page, app.url, app.admin);
    await createMember(admin.page, { username: 'alex', password: 'Alex-pass-123!', name: 'Alex' });
    await createMember(admin.page, { username: 'blair', password: 'Blair-pass-123!', name: 'Blair' });

    alex = await newSession(browser);
    await signIn(alex.page, app.url, { username: 'alex', password: 'Alex-pass-123!' }, { income: '7777' });
    blair = await newSession(browser);
    await signIn(blair.page, app.url, { username: 'blair', password: 'Blair-pass-123!' });

    await addManualDebt(app, await userIdFor(app, 'alex'), { name: 'Alex Private Visa', type: 'credit', subtype: 'credit card', balanceCents: 123456, minimumPaymentCents: 4000, aprBps: 2400 });
    await addManualDebt(app, await userIdFor(app, 'blair'), { name: 'Blair Car Loan', type: 'loan', subtype: 'auto', balanceCents: 10000, minimumPaymentCents: 2500, aprBps: 600 });
    await linkFakeBank(app, await userIdFor(app, 'alex'));

    await addTarget(alex.page, { category: 'Alex Hobby Fund', amount: '150', period: 'monthly' });
    await logPurchase(alex.page, { description: 'Alex Secret Purchase', amount: '42.00', category: /Alex Hobby Fund/ });
  });

  after(async () => {
    await browser?.close();
    await app?.stop();
    await bank?.close();
  });

  it("keeps a member's items out of other members' screens, API responses and household totals by default", async () => {
    blair.responses.length = 0;
    await blair.page.reload();
    for (const pageName of [/debt payoff/i, /^spending$/i, /profile/i]) {
      await goTo(blair.page, pageName);
      await blair.page.waitForLoadState('networkidle');
      const text = await pageText(blair.page);
      for (const s of SECRETS) assert.ok(!text.includes(s), `Blair can see "${s}" on ${pageName}`);
    }
    await householdDebts(blair.page);
    const text = await pageText(blair.page);
    assert.ok(text.includes('Blair Car Loan'), "Blair's own debt is in the household view");
    for (const s of SECRETS) assert.ok(!text.includes(s), `Blair can see "${s}" in the household view`);
    assert.equal(await amountNear(blair.page, { label: /total (owed|debt)|debt total|owed/i }), 10000, 'household total owed counts only what Blair may see');

    for (const r of blair.responses) {
      for (const s of SECRETS.filter((x) => !x.startsWith('$'))) assert.ok(!r.body.includes(s), `the server sent "${s}" to Blair in ${r.url}`);
    }
  });

  it('shows an item to the household once its owner shares it, and hides it again when unshared', async () => {
    await goTo(alex.page, /debt payoff/i);
    await setShared(alex.page, 'Alex Private Visa', true);
    await alex.page.waitForLoadState('networkidle');

    await eventually(async () => {
      await blair.page.reload();
      await householdDebts(blair.page);
      const text = await pageText(blair.page);
      assert.ok(text.includes('Alex Private Visa'), 'the shared debt appears in the household view');
      assert.equal(await amountNear(blair.page, { label: /total (owed|debt)|debt total|owed/i }), 133456);
      for (const s of ['Alex Hobby Fund', 'Alex Secret Purchase', 'Alex Checking']) assert.ok(!text.includes(s), `sharing one debt must not reveal "${s}"`);
    });

    await goTo(alex.page, /debt payoff/i);
    await setShared(alex.page, 'Alex Private Visa', false);
    await alex.page.waitForLoadState('networkidle');

    await eventually(async () => {
      blair.responses.length = 0;
      await blair.page.reload();
      await householdDebts(blair.page);
      assert.ok(!(await pageText(blair.page)).includes('Alex Private Visa'));
      assert.equal(await amountNear(blair.page, { label: /total (owed|debt)|debt total|owed/i }), 10000);
      for (const r of blair.responses) assert.ok(!r.body.includes('Alex Private Visa'), `still sent to Blair in ${r.url}`);
    });
  });

  it("still shows owners all of their own items", async () => {
    await goTo(alex.page, /debt payoff/i);
    await alex.page.getByText('Alex Private Visa').first().waitFor({ state: 'visible' });
    await goTo(alex.page, /^spending$/i);
    await alex.page.getByText('Alex Hobby Fund').first().waitFor({ state: 'visible' });
  });
});
