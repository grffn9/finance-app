# Acceptance tests: Finance App Charter

End-to-end tests of the **Done when** list in [`CHARTER.md`](../CHARTER.md). They start the real
server, open the real web UI in a headless Chromium (Playwright) and act like a household member.
They fail until the charter is built. **Do not edit, delete or weaken anything in this folder**;
change the app until they pass.

```bash
node --test --test-concurrency=1 acceptance/
```

`npm test` does not run them (Vitest only looks in `test/` and `web/src/`), and `npm run typecheck`
does not check them. Run one file with `node --test acceptance/06-payoff-strategy.test.mjs`. If
Playwright's Chromium is missing, the harness downloads it once (`npx playwright install chromium`).

| File | Charter goal |
|---|---|
| `01-docker.test.mjs` | Dockerized deployment |
| `02-multi-user.test.mjs` | Multi-user accounts |
| `03-privacy-sharing.test.mjs` | Private & shared household ownership |
| `04-financial-profile.test.mjs` | One-time financial profile |
| `05-background-updates.test.mjs` | Automatic background updates |
| `06-payoff-strategy.test.mjs` | Strategy & payment plan |
| `07-linked-payments.test.mjs` | Linked debt payments & rollover |
| `08-category-targets.test.mjs` | Weekly & monthly category targets |
| `09-categorization.test.mjs` | Transaction categorization |
| `10-recurring.test.mjs` | Recurring payments & detection |
| `11-mobile.test.mjs` | Mobile app workflows |

## Isolation

Each test file gets its own free port, a fresh SQLite file in its own temp directory, and freshly
generated `APP_API_KEY` / `TOKEN_ENCRYPTION_KEY`. Nothing reads your `.env` database. Bank data
comes from a local fake of Plaid's HTTP API (`support/fakePlaid.mjs`) on another free port: no
Plaid account, keys or network. The Docker test uses its own Compose project name and removes its
containers, volumes and images afterwards. Files run one at a time because each builds the
dashboard into this copy's `dist/web`.

## What the tests rely on (the contract)

Anything not listed here is free to change. The tests find things by what a person sees: page
names, field labels, button names, text and dollar amounts, all matched loosely and
case-insensitively (e.g. a button named "Log in" or "Sign in").

**Starting the app**
- `npm run web:build` builds the dashboard that the server serves at `/`.
- `npx prisma db push` creates the schema in an empty SQLite `file:` database (so
  `prisma/schema.prisma` keeps working with SQLite; Postgres support can't break that), and
  `node --import tsx src/server.ts` starts the server with `HOST`, `PORT`, `DATABASE_URL` and the
  other existing env vars.
- **New:** when `ADMIN_USERNAME` and `ADMIN_PASSWORD` are set, the server makes sure an admin with
  that username and password exists at startup (creating it once; restarting doesn't duplicate it).
  This is how the first admin is created, in tests and in Docker.
- `SYNC_INTERVAL_MINUTES` (existing) sets the scheduled sync interval; the tests use `1`.
- The app talks to Plaid only through the official `plaid` SDK (`PlaidEnvironments` picks the
  base URL), which is how the fake bank is plugged in (`support/plaidRedirect.mjs`).

**APP_API_KEY routes that must keep working** (`Authorization: Bearer $APP_API_KEY`), used to set
up data and to check the CLI/console still works: `GET /api/users` (members the admin creates
appear here; their username or display name is one of the string fields),
`POST /api/users/:id/manual-debts`, `PATCH /api/accounts/:id/manual-debt`,
`GET /api/users/:id/debts`, `GET /api/users/:id/connections`, `POST /api/link/plaid/exchange`,
`POST /api/connections/:id/sync`, `GET /health`, `/console.html`. Without a key or a signed-in
session, `/api/*` answers `401`.

**Web UI**
- Sign-in form with **Username** and **Password** fields and a **Log in**/**Sign in** button; a
  wrong password shows an error such as "incorrect" or "invalid". **Log out**/**Sign out** returns
  to the form (it may sit behind a **Menu**/**Account** button).
- Navigation (links, buttons or tabs) includes **Spending**, **Debt Payoff**, **Profile**,
  **Simulation**, and for admins a members page named like **Members**/**Users**/**People**
  with **Username** and **Password** fields and an **Add**/**Create** button. Members who aren't
  admins don't get that form.
- First login shows a setup heading (e.g. "Set up", "Welcome", "Financial profile", "Get started")
  with **Next**/**Continue**/**Skip**/**Finish**-style buttons; Back goes to the previous step. It
  asks about income, pay frequency, bonus, savings, investment, retirement, tax location (shows the
  built-in rate as a % and offers an **override**), and bank linking (skippable).
- Money is shown as dollars like `$1,234.56`; a figure sits in the same row/card as its label
  ("Spent", "Remaining"/"Left", "Over", "Recommended", "Extra", "Balance", "Total owed").
- Debts, targets and transactions are shown in rows/cards containing their name, with their own
  buttons: **Share** (checkbox, switch or button), **Edit**, **Archive**, **Link** (to a debt),
  **Categorize**/**Split**, **Recurring**. Forms are `<form>` elements or dialogs, with labelled
  fields (**Category**, **Amount**, **Description**, **Date**, **Debt**, **How often**…).
- Debt Payoff has a **Household**/**Shared** view next to the personal one, lists the strategies
  (Avalanche, Snowball…) each with an **Activate**/**Use** button, and an **Extra** amount with an
  override field and **Save**.
- Spending has **Add target** (Category, Amount, Weekly/Monthly), **Log purchase**, the money left
  for debt, and upcoming **Bills**/**Recurring** (or those live on their own page). A
  **Transactions** page is optional; without one, transactions are on Spending.

**Mobile** (`11-mobile.test.mjs`)
- `capacitor.config.ts|json|js` at the repo root or one folder down, with a `webDir`.
  `android/` (with `app/` and a Gradle wrapper) and `ios/App/*.xcodeproj` sit next to it.
- The test runs `npm run web:build`, then `npm run mobile:build` if that script exists; after
  that, `webDir` must contain `index.html`. It serves `webDir` from a different origin than the
  server (like the native shell), so the server must accept that cross-origin app.
- The app first asks for the **Server URL**, then Username/Password; it shows budget and debt
  progress with **Personal** and **Household** views, a **Can I buy this?** screen (Amount,
  Category, **Check** → an answer with "yes"/"you can" or "no"/"over"/"not enough cash"), and **Log
  purchase**.

**Docker** (`01-docker.test.mjs`)
- `compose.yaml` (or `docker-compose.yml`) at the repo root. `docker compose up -d --build --wait`
  starts the server (serving the built web UI) and a persistent database, publishing the app on host
  port `${APP_PORT}`, with a healthcheck. It reads `APP_API_KEY`, `TOKEN_ENCRYPTION_KEY`,
  `ADMIN_USERNAME` and `ADMIN_PASSWORD` from the environment, and data survives
  `docker compose down` + `up` (no `-v`). It must not hard-code `container_name` or a fixed host
  port, so several copies can run at once.
- Docker must be running; the test fails, not skips, when it isn't.
