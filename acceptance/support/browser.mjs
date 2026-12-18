// Drives the app the way a person does: by visible labels, button names and text. Names are
// matched loosely (case-insensitive regular expressions), so any reasonable wording works.
import assert from 'node:assert/strict';
import { chromium, devices } from 'playwright';
import { run } from './app.mjs';

export async function launchBrowser() {
  try {
    return await chromium.launch();
  } catch (err) {
    if (!/Executable doesn't exist|install/i.test(String(err))) throw err;
    run('npx', ['playwright', 'install', 'chromium']);
    return chromium.launch();
  }
}

/** A separate browser profile (own cookies and storage), like a different person's device. */
export async function newSession(browser, { mobile = false } = {}) {
  const context = await browser.newContext(mobile ? { ...devices['Pixel 7'] } : { viewport: { width: 1280, height: 900 } });
  context.setDefaultTimeout(15_000);
  const page = await context.newPage();
  /** Every API response body this session received, to prove what the server sent to it. */
  const responses = [];
  page.on('response', async (res) => {
    if (!/\/api\//.test(res.url())) return;
    try {
      responses.push({ url: res.url(), body: await res.text() });
    } catch {}
  });
  return { context, page, responses };
}

const first = (locator) => locator.first();

/** A button, link, tab or menu item with this accessible name. */
export function control(scope, name) {
  return first(
    scope
      .getByRole('button', { name })
      .or(scope.getByRole('link', { name }))
      .or(scope.getByRole('tab', { name }))
      .or(scope.getByRole('menuitem', { name })),
  );
}

export async function click(scope, name) {
  const c = control(scope, name);
  await c.waitFor({ state: 'visible' });
  await c.click();
}

/** Opens a page/section from the app's navigation (opening a menu first if it is collapsed). */
export async function goTo(page, name) {
  const target = control(page, name);
  if (!(await target.isVisible().catch(() => false))) {
    const menu = control(page, /^(menu|open menu|navigation|more)$/i);
    if (await menu.isVisible().catch(() => false)) await menu.click();
  }
  await target.waitFor({ state: 'visible' });
  await target.click();
}

/** The form field with this label (text box, number box, select, date). */
export function field(scope, label) {
  return first(scope.getByLabel(label));
}

export async function fill(scope, label, value) {
  const f = field(scope, label);
  await f.waitFor({ state: 'visible' });
  await f.fill(String(value));
}

/** Picks an option: from a <select>, a radio group, or a combobox/listbox. */
export async function choose(scope, label, option) {
  const f = field(scope, label);
  if ((await f.count()) && (await f.evaluate((el) => el.tagName === 'SELECT'))) {
    const labels = await f.locator('option').allInnerTexts();
    const match = labels.find((l) => option.test(l));
    assert.ok(match, `no option matching ${option} in ${label}: ${labels.join(', ')}`);
    await f.selectOption({ label: match });
    return;
  }
  const radio = first(scope.getByRole('radio', { name: option }));
  if (await radio.isVisible().catch(() => false)) {
    await radio.check();
    return;
  }
  await f.click();
  await click(scope.page ? scope.page() : scope, option).catch(async () => {
    await first(scope.getByRole('option', { name: option })).click();
  });
}

export async function login(page, baseUrl, { username, password }) {
  await page.goto(baseUrl);
  await fill(page, /user ?name/i, username);
  await fill(page, /^password$/i, password);
  await click(page, /^(log ?in|sign ?in)$/i);
}

export async function logout(page) {
  const out = control(page, /^(log ?out|sign ?out)$/i);
  if (!(await out.isVisible().catch(() => false))) {
    const menu = control(page, /^(menu|open menu|account|profile menu|user menu)$/i);
    if (await menu.isVisible().catch(() => false)) await menu.click();
  }
  await out.click();
}

export async function expectLoginForm(page) {
  await field(page, /^password$/i).waitFor({ state: 'visible' });
}

/** The signed-in app shows its main navigation (a Spending page is always there). */
export async function expectSignedIn(page) {
  await control(page, /spending/i).waitFor({ state: 'visible', timeout: 20_000 });
}

const SETUP_HEADING = /set ?up|welcome|financial profile|get(ting)? started/i;

/** Is the one-time financial-profile setup on screen? */
export async function setupShowing(page) {
  return first(page.getByRole('heading', { name: SETUP_HEADING })).isVisible().catch(() => false);
}

/**
 * Answers one step of the one-time setup with simple values (skipping bank linking) and
 * moves on.
 * @param {{ income?: string, frequency?: RegExp, state?: RegExp }} [answers]
 */
export async function setupStep(page, answers = {}) {
  const { income = '5000', frequency = /monthly/i, state = /texas|tx/i } = answers;
  const inputs = await page.evaluate(() =>
    [...document.querySelectorAll('input, select, textarea')].map((el, i) => {
      const r = el.getBoundingClientRect();
      const label = [
        ...(el.labels ? [...el.labels].map((l) => l.innerText) : []),
        el.getAttribute('aria-label') ?? '',
        el.getAttribute('placeholder') ?? '',
        el.getAttribute('name') ?? '',
      ].join(' ');
      return { i, tag: el.tagName, type: el.getAttribute('type') ?? '', label, value: el.value, visible: r.width > 0 && r.height > 0 && !el.disabled };
    }),
  );
  const all = page.locator('input, select, textarea');
  for (const inp of inputs.filter((x) => x.visible)) {
    const el = all.nth(inp.i);
    if (inp.tag === 'SELECT') {
      const opts = await el.locator('option').allInnerTexts();
      const want = /frequen|how often|paid/i.test(inp.label) ? frequency : /state|location|where/i.test(inp.label) ? state : null;
      const pick = (want && opts.find((o) => want.test(o))) || (!inp.value ? opts.find((o) => o.trim() && !/select|choose/i.test(o)) : null);
      if (pick) await el.selectOption({ label: pick });
      continue;
    }
    if (['checkbox', 'radio', 'hidden', 'submit', 'button', 'file', 'date'].includes(inp.type) || inp.value) continue;
    if (/income|salary|take.?home|earn|pay amount|paycheck/i.test(inp.label)) await el.fill(income);
    else if (/name|description|institution|search/i.test(inp.label)) continue;
    else if (inp.type === 'number' || /amount|balance|bonus|rate|percent|\$/i.test(inp.label)) await el.fill('0');
  }
  const radio = page.getByRole('radio', { name: frequency }).first();
  if (await radio.isVisible().catch(() => false)) await radio.check();
  await click(page, /^(next|continue|save( and continue)?|finish( setup)?|done|complete( setup)?|skip( for now| this step)?|get started)$/i);
  await page.waitForTimeout(300);
  await page.waitForLoadState('networkidle');
}

/** Walks through the whole one-time setup, if it is showing. */
export async function completeSetup(page, answers = {}) {
  for (let step = 0; step < 25; step++) {
    if (!(await setupShowing(page))) {
      await page.waitForTimeout(500);
      if (!(await setupShowing(page))) return;
    }
    await setupStep(page, answers);
  }
  throw new Error('The one-time setup never finished');
}

/** Signs in and finishes first-run setup if it is shown. */
export async function signIn(page, baseUrl, creds, answers) {
  await login(page, baseUrl, creds);
  await page.waitForLoadState('networkidle');
  await completeSetup(page, answers);
  await expectSignedIn(page);
}

/** An admin adds a household member (username + password) from the app's member admin page. */
export async function createMember(page, { username, password, name = username }) {
  await goTo(page, /members|users|people/i);
  const open = control(page, /^(add|create|new|invite)\b.*(member|user|account|person)?/i);
  if (await open.isVisible().catch(() => false)) await open.click();
  const display = page.getByLabel(/^(display )?name$/i).first();
  if (await display.isVisible().catch(() => false)) await display.fill(name);
  await fill(page, /user ?name/i, username);
  await fill(page, /password/i, password);
  const confirm = page.getByLabel(/confirm|repeat/i).first();
  if (await confirm.isVisible().catch(() => false)) await confirm.fill(password);
  await click(formWith(page, /user ?name/i), /^(create|add|save|invite)\b/i);
  await first(page.getByText(username, { exact: false })).waitFor({ state: 'visible' });
}

/** "$1,234.56" for a number of cents. */
export function money(cents) {
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Regex matching a dollar amount as shown on screen, with or without cents. */
export function moneyPattern(cents) {
  const whole = Math.trunc(Math.abs(cents) / 100).toLocaleString('en-US').replace(/,/g, ',?');
  const frac = String(Math.abs(cents) % 100).padStart(2, '0');
  const tail = frac === '00' ? '(\\.00)?' : `\\.${frac}`;
  return new RegExp(`\\$\\s?${whole}${tail}(?!\\d)`);
}

/**
 * Reads the dollar amount shown next to a label, inside the smallest element that also
 * contains `within` (e.g. a debt's name). Returns cents.
 */
export async function amountNear(page, { label, within }) {
  const result = await page.evaluate(
    ({ label, flags, within }) => {
      const re = new RegExp(label, flags);
      const candidates = [...document.body.querySelectorAll('*')].filter((el) => {
        const t = el.innerText ?? '';
        return t && re.test(t) && (!within || t.includes(within)) && /\$\s?[\d,]+(\.\d\d)?/.test(t);
      });
      candidates.sort((a, b) => a.innerText.length - b.innerText.length);
      const el = candidates[0];
      if (!el) return null;
      const text = el.innerText;
      const at = text.search(re);
      const after = text.slice(at).match(/(-|−)?\$\s?([\d,]+(?:\.\d\d)?)/) ?? text.match(/(-|−)?\$\s?([\d,]+(?:\.\d\d)?)/);
      return after ? { neg: Boolean(after[1]), value: after[2], text } : null;
    },
    { label: label.source, flags: label.flags.replace('g', ''), within },
  );
  assert.ok(result, `no dollar amount near ${label}${within ? ` with "${within}"` : ''} on the page`);
  const cents = Math.round(Number(result.value.replace(/,/g, '')) * 100);
  return result.neg ? -cents : cents;
}

/** Polls until `fn` stops throwing (the UI updates on its own). */
export async function eventually(fn, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (Date.now() > end) throw err;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

/** The visible text of the page. */
export const pageText = (page) => page.locator('body').innerText();

/**
 * Logs a manual purchase from wherever the page offers it.
 * @param {{ description: string, amount: string, category?: RegExp, date?: string }} p
 */
export async function logPurchase(page, { description, amount, category, date }) {
  await click(page, /^(log|add|new|record)\b.*(purchase|transaction|expense|spending)/i);
  await fill(page, /description|merchant|payee|what/i, description);
  await fill(page, /amount/i, amount);
  if (category) await choose(page, /category/i, category);
  if (date) await fill(page, /^date|when/i, date);
  await click(formWith(page, /amount/i), /^(save|add|log|record)\b/i);
  await first(page.getByText(description)).waitFor({ state: 'visible' });
}

/** The form or dialog that contains the field with this label. */
export function formWith(page, label) {
  return page.locator('form, [role=dialog]').filter({ has: page.getByLabel(label) }).last();
}

/**
 * Creates a weekly or monthly category target on the Spending page.
 * @param {{ category: string, amount: string, period: 'weekly'|'monthly' }} t
 */
export async function addTarget(page, { category, amount, period }) {
  await goTo(page, /^spending$/i);
  await click(page, /^(add|new|create)\b.*(target|budget|category)/i);
  await fill(page, /category|name/i, category);
  await fill(page, /amount|target|limit|budget/i, amount);
  await choose(page, /period|frequency|every|cadence|weekly or monthly/i, period === 'weekly' ? /weekly|week/i : /monthly|month/i);
  await click(formWith(page, /category|name/i), /^(save|add|create)\b/i);
  await first(page.getByText(category)).waitFor({ state: 'visible' });
}

/** The innermost list row, card or table row that shows `text`. */
export function rowWith(page, text) {
  return page.locator('li, tr, article, [role=row], [role=listitem], section, div').filter({ hasText: text }).last();
}

/** Turns household sharing on or off for the item shown with `text`. */
export async function setShared(page, text, shared) {
  const row = page
    .locator('li, tr, article, [role=row], [role=listitem], section, div')
    .filter({ hasText: text })
    .filter({ has: page.getByRole('checkbox', { name: /share/i }).or(page.getByRole('switch', { name: /share/i })).or(page.getByRole('button', { name: /share/i })) })
    .last();
  const toggle = first(
    row.getByRole('checkbox', { name: /share/i }).or(row.getByRole('switch', { name: /share/i })).or(row.getByRole('button', { name: /share/i })),
  );
  await toggle.waitFor({ state: 'visible' });
  const role = await toggle.getAttribute('role');
  const tag = await toggle.evaluate((el) => el.tagName);
  if (tag === 'INPUT' || role === 'checkbox' || role === 'switch') {
    if ((await toggle.isChecked()) !== shared) await toggle.click();
    return;
  }
  // A button: its name says what it will do ("Share" / "Unshare" / "Make private").
  const name = (await toggle.innerText()) || (await toggle.getAttribute('aria-label')) || '';
  const willShare = !/unshare|stop sharing|make private/i.test(name);
  const pressed = await toggle.getAttribute('aria-pressed');
  const isShared = pressed != null ? pressed === 'true' : !willShare;
  if (isShared !== shared) await toggle.click();
}

/** On Debt Payoff, makes a strategy (e.g. /snowball/i) the active one. */
export async function activateStrategy(page, strategy) {
  const button = /^(activate|use|use this|choose|select|start|make active|set active)\b/i;
  const row = page
    .locator('li, tr, article, [role=row], [role=listitem], section, div')
    .filter({ hasText: strategy })
    .filter({ has: page.getByRole('button', { name: button }) })
    .last();
  await row.getByRole('button', { name: button }).first().click();
  await page.waitForLoadState('networkidle');
}

/** On Debt Payoff, overrides the extra monthly money for debt. */
export async function overrideExtra(page, dollars) {
  await fill(page, /extra|override/i, dollars);
  await click(formWith(page, /extra|override/i), /^(save|apply|update|set)\b/i);
  await page.waitForLoadState('networkidle');
}

/**
 * Links the transaction shown as `transaction` to a debt, optionally saving a rule so future
 * synced payments like it link themselves.
 */
export async function linkToDebt(page, transaction, debt, { rule = false } = {}) {
  const row = page
    .locator('li, tr, article, [role=row], [role=listitem], div')
    .filter({ hasText: transaction })
    .filter({ has: page.getByRole('button', { name: /link/i }) })
    .last();
  await row.getByRole('button', { name: /link/i }).first().click();
  await choose(page, /debt/i, new RegExp(debt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  if (rule) {
    const box = first(page.getByRole('checkbox', { name: /future|always|rule|automatic/i }).or(page.getByRole('switch', { name: /future|always|rule|automatic/i })));
    await box.check();
  }
  await click(formWith(page, /debt/i), /^(save|link|confirm|done)\b/i);
  await page.waitForLoadState('networkidle');
}

/** Opens the page that lists transactions (Spending, or a Transactions page if there is one). */
export async function openTransactions(page) {
  const txPage = control(page, /^transactions$/i);
  if (await txPage.isVisible().catch(() => false)) await txPage.click();
  else await goTo(page, /^spending$/i);
  await page.waitForLoadState('networkidle');
}
