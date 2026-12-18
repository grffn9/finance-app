# Finance App — Data Layer

This service collects account, balance, transaction and debt-terms data through **Plaid** for Charles Schwab, Capital One and any other bank Plaid supports. It converts everything into one schema and keeps it in sync. A React dashboard in `web/` shows the results.

```
 Browser (Plaid Link)
        │ public_token
        ▼
 ┌─────────────── HTTP (Fastify) ───────────────┐
 │ /api/link/plaid/*  /api/users/:id/debts  ...  │  session cookie or Bearer APP_API_KEY
 │ /webhooks/plaid (JWT-verified)                │
 └──────────────┬───────────────────────────────┘
                ▼
   ConnectionService ──► SyncService ◄── scheduler / webhooks
                            │  (serialized + coalesced per connection)
                            ▼
                      PlaidProvider          ← only place Plaid types exist
        (/accounts/get, /transactions/sync cursor, /liabilities/get)
                            │
                            ▼
        SQLite (dev) / Postgres (prod) via Prisma
```

## Design decisions

| Decision | Why |
|---|---|
| **Plaid sits behind a `DataProvider` interface.** Plaid types never leave `src/providers/`. | The sync engine and tests don't depend on Plaid. Adding a second aggregator later (e.g. to get past the free connection limit) won't touch them. |
| **Canonical sign convention:** `amountCents > 0` = money out. For debt accounts, `currentBalanceCents > 0` = amount owed. | This is Plaid's own convention, so no conversion is needed. |
| **Integer cents. Calendar dates stored as `YYYY-MM-DD` strings.** | No float drift. Due dates don't shift with time zones. |
| **Access tokens encrypted with AES-256-GCM, bound to their connection (AAD).** | A database leak doesn't expose bank access. A ciphertext copied to another row won't decrypt. |
| **The `/transactions/sync` cursor moves forward in the same DB transaction as the data.** | If a sync crashes, the next run replays the same delta, so nothing is lost or duplicated. |
| **Webhooks only trigger the same idempotent sync.** | Duplicate, out-of-order or missed webhooks do no harm. The scheduled sync remains the source of truth. |
| **`DebtProfile` (from Plaid Liabilities) and `ManualDebtTerms` (typed by the user) are stored separately and merged per field when read.** | Liabilities doesn't cover every institution or account. You fill in any gaps once, and later syncs never overwrite them. |
| **Append-only `BalanceSnapshot`.** | Supports "you paid down $X this month" without extra work. |
| **Every bank connection, account and transaction has an owner (`userId`) and is private until its owner shares it (`isShared`). Checked on the server (`src/domain/ownership.ts`, `src/services/recordsService.ts`).** | Household members keep their own finances to themselves and choose what the household sees. Sharing a bank shares its accounts and their transactions; an account (or debt) or a single transaction can also be shared on its own. Debts added by hand are only ever shared one at a time, so each keeps its own switch and a new one starts private. Only owners change or share their records; `APP_API_KEY` scripts can act for any user. |

## Running with Docker Compose

You need a running Docker Linux engine, such as Docker Desktop on Windows or macOS, or Docker Engine on Linux. Check it with `docker info`: it must print a **Server** section with `OSType: linux`. If it can't connect, start Docker and run it again.

1. Copy `.env.example` to `.env`, run `npm run keys:generate`, and paste `APP_API_KEY` and `TOKEN_ENCRYPTION_KEY` into `.env`. Optionally set `ADMIN_USERNAME` and `ADMIN_PASSWORD` (at least 8 characters) to create the initial admin user on first start, and `APP_PORT` (defaults to `3000`).
2. Start the server, built dashboard, and persistent SQLite volume with one command:
   ```bash
   docker compose up -d --build
   ```
3. Open http://127.0.0.1:3000 (or your `APP_PORT`). Database data is stored on the `finance_data` named volume and persists across `docker compose down` and `docker compose up`. Container health is checked via `GET /healthz`.

To verify the stack from a checkout, with the engine running and dependencies installed (`npm ci`):
```bash
node --test acceptance/01-docker.test.mjs
```
It builds and starts a separate copy of the stack on a free port, checks its health, the web UI and that data survives a restart, then removes its containers, volume and image.

## Running it locally

Requires Node 22.22.2+, 24.15.0+ or 26+. jsdom, which the dashboard tests use, requires these versions.

```bash
npm install
```
```bash
cp .env.example .env
```
```bash
npm run keys:generate
```
Paste the two printed values into `.env`, then add your Plaid keys as described below.
```bash
npm run db:push
```
Set `ADMIN_USERNAME` and `ADMIN_PASSWORD` in `.env` (at least 8 characters) and the server creates that admin the first time it starts; restarting never duplicates or resets it. Or create the first admin by hand:
```bash
npm run user:create -- "Alex" --username alex --password "a long password" --admin
```
The password can also come from the `NEW_USER_PASSWORD` environment variable. `npm run user:create -- "Alex"` on its own adds a person with no login.
```bash
npm run dev
```
```bash
npm run web:build
```
Open http://127.0.0.1:3000 and log in with the admin's username and password. The browser keeps you signed in (a 30-day, HTTP-only session cookie) until you press **Log out**. Logging out is remembered in that browser: every tab and reload stays on the login form, without checking for a leftover session, until someone logs in again. Admins add the rest of the household on the **Members** page. Click **Connect a bank** and search for Schwab or Capital One.

The login form also accepts a **Server URL**. Leave it blank when the dashboard is served by the same server. In the Capacitor app, enter the full URL of your self-hosted server, then your username and password. The app remembers the URL and its session token across reloads and opens a mobile home with personal or shared-household category target and debt payoff progress. The mobile home also has a "Can I buy this?" form (amount and category, answered by `GET /api/spending/can-i-buy`) and a "Log purchase" action that records a manual purchase in that category and refreshes the target totals. Logging out revokes and removes the token. Use HTTPS when reaching the server over an untrusted network.

The developer console (raw tables, logs) is still at http://127.0.0.1:3000/console.html and still takes `APP_API_KEY`, as do the CLI and `npm run sync`.

### Working on the dashboard
Run `npm run dev` and `npm run web:dev` side by side, then open http://localhost:5173. Vite reloads on every save and forwards `/api` to the server on :3000. Rebuild with `npm run web:build` when you want `:3000` to serve the latest version. No server restart is needed.

The dashboard shows:
- **First-run setup & Profile:** on first login, each member completes a resumable setup wizard (monthly gross income, pay frequency, bonuses, non-Plaid savings/investment/retirement accounts, tax location with built-in static state rates or a custom override, and optional Plaid bank linking). Choose **Skip for now** when Plaid is unavailable, or **Finish setup** to continue with or without a linked bank when Plaid is configured. These details stay private to each member and can be edited anytime on **Profile**. They feed **Spending** (estimated after-tax capacity minus debt minimums) and **Simulation** pre-fill.
- **Spending:** weekly (Sunday–Saturday) and monthly category targets you can create, edit, archive and share, with purchases logged by hand (**Log purchase**) listed next to synced ones. **Categorize** on one of your purchases files it under one of your targets, or **Split across categories** divides it (the amounts must add up to the purchase). **Rule for future purchases** saves a merchant/description rule: when a sync brings in a purchase nobody has categorized yet, the owner's rule whose text it contains (case-insensitive; the longest text wins, then the oldest rule) files it. Plain text matching only, no AI. Rules are private to their owner and listed under **Categorization rules**. Transfers between accounts (`TRANSFER_IN`/`TRANSFER_OUT`) and debt payments (`LOAN_PAYMENTS`, or a debt's "Payments show in the bank as" text) are marked as not spending and never count toward a category. Spent, remaining and over-target totals sit beside the debt-paydown capacity left after minimum payments and active targets. The page reloads the selected scope at local midnight and whenever it becomes visible or the window regains focus.
- **Bills:** recurring bills and subscriptions, soonest due first: each with how often it repeats (weekly, monthly or annually), its usual amount and allowed difference, the next due date, the last payment and **Paid** / **Upcoming** / **Due** / **Overdue**. **Mark recurring** on one of your payments in Spending, or **Add bill** for a payee, starts tracking one; **Edit**, **Share** and **Stop tracking** are on your own bills, and **Household** shows what others shared (read only). **Probable bills** lists what the server's matching rules found in your own payments (the same merchant, amounts within 5% or $1.00 of each other, and at least three payments a week or a month apart, or two a year apart, the latest still recent); **Confirm** tracks one, and **Dismiss** means that payee is never suggested again (**Show dismissed** → **Suggest again** undoes it). No AI. Every sync links each new payment that matches a bill (its merchant or description contains the payee, and the amount is within the allowed difference), which marks it paid and moves the next due date one cadence on; logging a purchase by hand does the same.
- **Debt Payoff:** compares the payoff strategies (avalanche, snowball, minimums only) side by side with each one's debt-free date and total interest, and **Activate** makes one yours (avalanche until you choose). **Extra each month** is the money left for debt: your profile income after estimated tax, minus your category targets' monthly equivalents, minus your minimum payments, floored at $0 (the same figure Spending shows). Type an amount in **Override extra amount** and **Save** to use it instead; **Clear override** goes back to the derived amount. The payment table shows what to pay on each debt this month: every minimum (never more than is owed), then the rest of the monthly budget in the active strategy's order, so a debt that needs less passes the difference on. **Personal** covers your debts; **Household** adds what others shared. The server rebuilds the plan from current balances on every read (`src/domain/payoff.ts`), so a sync or a balance edit changes it by itself; the dashboard keeps both plans loaded and refreshes them after any change you make, on focus and every minute.
- **Viewing:** your own records (private to you until shared), another member (only what they shared), or **Household** (yours plus everything shared with the household). Summary totals count only what is on screen.
- **Summary:** total owed, minimum payments (noting any that are unknown), cash in checking and savings, and the next payment due.
- **Debts:** balance, APR, minimum payment and due date for each card and loan, with overdue and missing-details flags. **Add details / Edit** saves manual terms. Leave a field blank to fall back to the bank's value. **Add a debt** adds one no bank reports (an IRS payment plan, a private lender); those get **Update balance** and **Delete**. **Share** on your own debt shows it to the household; another member's shared debt says who shared it and can't be changed. A debt's "Payments show in the bank as" text keeps its payments out of spending when the bank files them as something other than a loan payment.
- **Accounts:** every account grouped by bank login, with **Sync now**, **Reconnect** (update mode; no new Plaid slot) and **Remove**, and a **Share** switch for the whole bank and for each account. Only on your own banks.
- **Simulation:** your simulation inputs (your records plus what others shared), and the results of the latest run (see [Simulation engine](#simulation-engine)).

If you set `PLAID_REDIRECT_URI`, it must be the exact origin where you clicked **Connect a bank**. The saved Link session lives in that origin's browser storage, so `localhost` and `127.0.0.1` count as different sites:

| You're using | Open | `PLAID_REDIRECT_URI` |
|---|---|---|
| Built dashboard (`npm run dev` after `npm run web:build`) | `http://127.0.0.1:3000/` | `http://127.0.0.1:3000/` |
| Vite dev server (`npm run web:dev`) | `http://localhost:5173/` | `http://localhost:5173/` |

Restart the server after changing it, and register the same URI in the Plaid dashboard. Flows started from the developer console won't resume.

Code layout: `web/src/api.ts` (typed API client), `summarize.ts` and `format.ts` (pure helpers), `plaid.ts` (Link wrapper), `components/`. Tests sit next to the code and run with `npm test`, in a simulated browser with a fake API and a fake Plaid.

### Demo household
`npm run demo:seed` fills a separate `prisma/demo.db` with a detailed made-up household: 2 earners, 21 debts, 13 months of transactions and a filled-in simulation form. The demo members share everything with each other (each linked bank whole, each debt added by hand on its own), so either one sees the whole household; a debt added later starts private. `npm run dev:demo` runs the app on it. Add `-- --blank-form` to seed the bank data only. Log in as `alex` (admin) or `sam` with the password `demo-password`. Your real `dev.db` is never touched. See [docs/demo-household.md](docs/demo-household.md).

### Strategies
The simulation compares the seven strategies in spec section 2 (minimums only, avalanche, snowball, emergency fund first, match first, invest the spread, hybrid). They're defined as templates in `src/simulation/strategies.ts`: each is a list of steps that monthly leftover money flows through, plus optional overrides of the household's strategy settings. To try another strategy, add one entry to `STRATEGY_TEMPLATES`; to rank debts another way, add one entry to `DEBT_ORDERS`. Both are checked when the module loads, and new strategies show up on the Simulation page, in each run's stored inputs and in its results on their own.

### Simulation engine
**Simulate** runs every strategy against the same Monte Carlo paths (market returns, job losses, bonus outcomes, correlated as the form sets), month by month to the later earner's retirement. The Simulation page then shows (spec section 4), all in today's dollars:
- **Scorecard:** median and 10th–90th percentile of each metric, best per row marked, plus a score from the goal weights. Interest is after tax; retirement readiness is 4% of after-tax savings a year plus Social Security, against today's spending.
- **Charts:** total debt, net worth (one strategy's 10th–90th percentile range shaded), cash buffer (danger line at 1 month), required payments as steps, and the estimated credit score, over time; trade-off plots of interest against missed payments and retirement savings against the debt-free month.
- **Sensitivity:** the scorecard again with one input changed at a time (bonus at 0×, 1× and the top multiplier; returns 2 points either side of the mean; the highest-paid earner out of work from month 1, or no random job losses; planned borrowing a year earlier or later), each over the same seeded runs (at most 200) and compared with the base over those runs. Bonus dependency puts each metric with no bonus next to the target bonus, and small charts show total debt for each bonus outcome.
- **Month by month:** one strategy replayed along the expected path or any Monte Carlo run (redrawn from the seed), with each debt, pay, cash, savings, credit and events, downloadable as CSV.

| File | What's in it |
|---|---|
| `src/simulation/engine.ts` | The monthly loop (spec section 3) for one strategy along one path, and `simulate` / `simulateAsync` over many runs |
| `src/simulation/debts.ts` | Balances split by APR, promo and deferred interest, minimum rules, penalty APR |
| `src/simulation/credit.ts` | The estimated credit score: rules of thumb (`CREDIT_RULES`) that move the lowest score entered with card utilization, late payments, new loans and payoffs; score bands; planned-loan rates from the rate table |
| `src/simulation/random.ts` | Seeded random paths, and the deterministic path the tests check against hand-worked numbers |
| `src/simulation/tax.ts`, `taxTables.ts` | Federal brackets, payroll tax and plan limits as versioned yearly data (2026; later years indexed by inflation). State tax is one flat rate from the form. |
| `src/simulation/scorecard.ts` | Per-path metrics, percentiles, winners, the weighted score, and the notes on what this version leaves out |
| `src/simulation/interestDeduction.ts` | Each year's income tax for the April true-up, with the student-loan and mortgage interest deductions, and interest after tax month by month |
| `src/simulation/sensitivity.ts` | The sensitivity variants: which inputs change and how |
| `src/simulation/vesting.ts` | Employer-match vesting: the share vested after so many months at a job, cliff or graded |

Planned loans are priced from the rate table at the score band in their month; for the months set before one, leftover money first pays cards under 10% utilization and nothing is refinanced. Under the "when worth it" policy, a refinance offer takes cards and unsecured loans above its APR (not mortgages, secured loans or federal student loans), highest first and only as much as the household can repay from those debts' minimums plus that month's leftover, into one loan with the fee added, when the interest it saves over its term clears the minimum.

A simulation is capped at 10,000 runs and 1.5 million run-months (runs × months to retirement, about two minutes of work); the sensitivity runs after it add up to nine variants × 200 runs (about a minute and a half more at the longest horizon). The charts' bands over time come from at most 1,000 of the runs, evenly spaced. Flexibility is scored by the month required payments first fall to 36% of take-home pay. When the household doesn't file jointly, each earner's federal tax is worked out on their own return. Withholding is a flat twelfth of the annual tax on each month's pay (bonuses and severance at the supplemental rate); each April the year before is settled in whole dollars, interest deductions included, so the tax they save reaches cash. A refund follows the strategy's refund rule; an amount owed comes out of April's take-home pay, then the shortfall order.

Employer match vests by the schedule on the form: cliff (nothing until the vesting period ends) or graded (an equal share each full year), counting service from the month the job started. Unvested match sits in the Traditional balance and grows with it, but can't be borrowed or withdrawn; a job loss or a contract's end forfeits it, even with no time out of work, and the next job starts service over, and retiring at 65 or later vests it all (`src/simulation/vesting.ts`). Only match paid in during the simulation is tracked: the Traditional balance entered counts as vested.

Not modelled yet: variable-rate paths, income-driven student-loan plans, and the year-end match true-up. A run in progress is lost if the server stops; the next start marks it failed. Replaying a path uses today's engine, so a run saved before an engine change may replay differently from what its scorecard summarized.

Other commands: `npm test`, `npm run typecheck`, `npm run sync` (one-off sync of every connection, suitable for Task Scheduler), `npm run db:studio` (browse the database).

## API

Every `/api/*` route except login and logout needs either `Authorization: Bearer $APP_API_KEY` (CLI, scripts, console) or a signed-in session: the HTTP-only `finance_session` cookie the browser gets from login, or the same token sent as a bearer token (for the mobile app). Without one the answer is `401`. `/health`, `/healthz`, the static pages and `/webhooks/plaid` need no login. Passwords are hashed with scrypt; only a SHA-256 of each session token is stored.

API requests from a different origin (including the Capacitor shell) allow CORS for bearer-token clients. Cross-origin cookie credentials are not enabled; the same-origin dashboard continues to use its HTTP-only cookie.

**Privacy.** A signed-in member sees their own connections, accounts, debts and transactions plus what other members shared with the household; anything else is left out of lists and totals, and asking for it by id is a `404`. Only the owner can change, delete, sync or share a record: another member gets `403` for a shared record (`404` for an unshared one). Members always act as themselves, so `userId` in bodies and queries may be left out; naming someone else in a change is a `403`. With `APP_API_KEY`, `userId` names the user the call acts for (required when creating records; a record that isn't theirs is a `404`), and lists cover every user. Older databases get their owners filled in on startup and by `npm run sync`.

| Method & path | Purpose |
|---|---|
| `POST /api/auth/login` `{username, password}` | Sets the session cookie and returns `{user, token, expiresAt}`. `401` for a wrong username or password. Open without a login. |
| `GET /api/auth/me` · `POST /api/auth/logout` | The signed-in user (`401` when nobody is); end this session and clear the cookie (`204`, open). |
| `GET /api/members` · `POST /api/members` `{username, password, displayName?, isAdmin?}` | Admins only (`403` for other members; `APP_API_KEY` counts as admin). List household members; add one (`201`, `409` if the username is taken). |
| `GET /api/users` | Every household member's `id`, `displayName`, `username`, `isAdmin`, `createdAt` (not what they own). Never a password hash. |
| `POST /api/link/plaid/token` `{userId?, connectionId?}` | Link token. Pass `connectionId` for update mode (re-auth; owner only). |
| `POST /api/link/plaid/exchange` `{userId?, publicToken}` | Save the Item (owned by that user, private) and run the first sync. |
| `GET /api/users/:id/connections` | One member's connections, statuses and accounts, each with `userId`, `ownerDisplayName` and `isShared`. All of your own; for another member only what they shared (a bank they shared whole, or the accounts they shared, without sync errors). The token is never returned. |
| `GET /api/connections?scope=household\|personal` | Connections you may see: your own, plus (household, the default) what others shared. |
| `GET /api/users/:id/debts` | **Main read model.** Each debt with its effective APR, minimum payment, due date and source, plus a `missing[]` list of fields still to fill in, its owner (`userId`, `ownerDisplayName`), `isShared` and `connectionShared` (shared through its bank). Paid status from linked payments: `cycleStart`/`cycleEnd` (the month up to the due date, else the calendar month), `paidThisCycleCents`, `paidThisCycle` (at least the minimum paid, or nothing owed) and `paidOff`/`paidOffAt` (its balance reached 0 through linked payments or a sync). Same visibility as connections; `totalOwedCents` counts only what is listed. |
| `GET /api/debts?scope=household\|personal` | Debts you may see and their total: the household view (yours plus shared) or just yours. |
| `PATCH /api/connections/:id/sharing` · `PATCH /api/accounts/:id/sharing` · `PATCH /api/transactions/:id/sharing` `{isShared}` | Owner only. Share a whole bank, one account or debt, or one transaction with the household, or make it private again. Returns `{id, kind, userId, isShared}`. The "Added by hand" connection can't be shared whole (`400`): share each of its debts instead. |
| `PUT /api/accounts/:id/debt-terms` `{userId, aprBps?, minimumPaymentCents?, paymentDueDay?, paymentMatch?, notes?}` | Manual terms where Plaid has none. `paymentMatch` is text from the bank description of this debt's payments; matching transactions are left out of spending. |
| `POST /api/users/:id/manual-debts` `{name, type: loan\|credit, subtype?, balanceCents, creditLimitCents?, isShared?, …terms}` | Add a debt no bank reports (private unless `isShared`; members only for themselves). It goes under the user's one "Added by hand" connection (provider `manual`), which is never synced and has no Plaid Item. `201` with the debt. |
| `PATCH /api/accounts/:id/manual-debt` `{userId, name?, balanceCents?, creditLimitCents?}` · `DELETE /api/accounts/:id?userId` | Update or delete a debt added by hand (balance changes are kept in balance history). `404` for a bank's account. |
| `GET /api/accounts/:id/transactions?userId&from&to&limit` | Transactions for one account you own or that is shared with you. |
| `GET /api/transactions?scope&userId&from&to&limit` · `GET /api/transactions/:id` | Transactions you may see: yours, plus (household) those shared on their own or through their account or bank. `accountId`/`accountName` are null when you may see the transaction but not its account; likewise `categoryTargetId`/`categoryTargetName` unless you may see the purchase's target. |
| `POST /api/transactions` · `DELETE /api/transactions/:id` | Log a manual purchase (`description`, `amountCents`, `date?`, `category?`, `categoryTargetId?` of your own target, `isShared?`) or delete one you own. `date`, `from`, `to` and `asOf` must be real days (`2027-02-30` is a `400`). Every transaction in a list also has `isManual`, `splits[]` (`{categoryTargetId, categoryTargetName, amountCents}`, target hidden as for single categories), `categorySource` (`user`, `rule` or null) and `spendingExclusion` (`transfer`, `debtPayment` or null). |
| `PUT /api/transactions/:id/categorization` `{categoryTargetId}` or `{splits: [{categoryTargetId, amountCents}, …]}` | Owner only. File a synced or manual transaction under one of your active targets (`null` clears it), or split it across two or more, in integer cents with the transaction's sign, adding up to its amount exactly (`400` otherwise, or for a repeated, archived target; another member's target is a `404`). Transfers and debt payments are a `400`. Rules never override a category set here. Returns the transaction. |
| `PUT /api/transactions/:id/debt-link` `{debtAccountId, rule?}` · `DELETE /api/transactions/:id/debt-link` | Owner only. Link a payment (money out of any account or logged by hand, or money in on the debt's own account; anything else is a `400`) to one of your open debts, move it to another, or unlink it (`null` or `DELETE`). Another member's debt is a `404`. A linked payment is a debt payment: it never counts toward a category. On a debt added by hand it comes off the balance (never below 0) through a new balance snapshot, and unlinking, deleting it or the bank removing it puts that back the same way. `rule` (`{pattern, field?, amountCents?, amountToleranceCents?}`) also saves a payment rule for that debt in the same transaction (`409` for a duplicate, and nothing is saved). Rules never relink a payment you linked or unlinked by hand. Transactions in lists carry `linkedDebtAccountId`/`linkedDebtName` (null unless you may see that debt) and `debtLinkSource` (`user`, `rule` or null). |
| `GET /api/debt-link-rules` · `POST` · `PATCH /api/debt-link-rules/:id` · `DELETE …/:id` | Your own payment rules, never anyone else's (another member's rule is a `404`; `APP_API_KEY` names the `userId`). Body: `debtAccountId` of your own open debt, `pattern` (text to look for, case-insensitive), `field: any\|merchant\|description` (default `any`), `amountCents` (the usual payment; omit or `null` for any amount) and `amountToleranceCents` (how far either way, default `0`). `409` for a second rule with the same text and field. Sync links new, posted payments that match to the debt (longest text wins, then a rule with an amount, then the oldest), in the same DB transaction as the cursor. |
| `GET /api/recurring?scope&asOf&includeDismissed` | Recurring bills you may see, soonest due first: your own, plus (household, the default) active ones others shared. Each has `payee`, `cadence: weekly\|monthly\|annual`, `expectedAmountCents`, `amountToleranceCents`, `lastPaidDate`/`lastPaidCents` (the latest linked payment), `nextDueDate`, `paymentStatus` (`paid`, `upcoming`, `due` up to 3 days after the due date, `overdue`) and `daysUntilDue` as of `asOf` (default today), `occurrences`, `source` (`user` or `detected`), `isShared` and the owner. `includeDismissed=true` adds your dismissed suggestions (`status: dismissed`). `APP_API_KEY` may narrow to one `userId`. |
| `POST /api/recurring` `{transactionId?, payee?, cadence, expectedAmountCents?, amountToleranceCents?, nextDueDate?, isShared?}` · `PATCH /api/recurring/:id` · `PATCH /api/recurring/:id/sharing` `{isShared}` · `DELETE /api/recurring/:id` | Mark one of your payments (`transactionId`; payee and amount default to it, and must match it) or a payee (`payee` and `expectedAmountCents`) recurring. Private unless shared; only the owner changes it (another member's private bill is a `404`, a shared one a `403`). The tolerance defaults to 5% of the amount, at least $1.00. Your posted payments that match (merchant or description contains the payee, case-insensitive; amount within the tolerance) are linked to it, and the next due date is one cadence after the latest (else `nextDueDate`, default today). `409` for a payment already on a bill or a second bill for the same payee at about the same amount. A new cadence moves the next due date from the last payment. `DELETE` stops tracking (the payments stay) or removes a dismissal. Transactions in lists carry `recurringSeriesId`/`recurringCadence` (null unless you may see that bill). |
| `GET /api/recurring/suggestions?asOf` · `POST /api/recurring/suggestions/confirm` `{key, asOf?, isShared?}` · `POST /api/recurring/suggestions/dismiss` `{key, asOf?}` | Your probable bills (never anyone else's; `APP_API_KEY` names the `userId`), from deterministic rules over your own posted payments of the last 800 days (`src/domain/recurring.ts`, no AI): grouped by payee (merchant name, else the description without reference numbers), then by amount (within 5% or $1.00), offered when the latest run repeats weekly (5–9 days apart, 3+ payments), monthly (25–35 days, 3+) or annually (350–380 days, 2+) and is still recent. Transfers, debt payments and payments already on a bill are left out. Confirm makes it a bill with those payments; dismiss means that payee is never suggested again. `404` once a `key` is no longer offered. |
| `GET /api/categorization-rules` · `POST` · `PATCH /api/categorization-rules/:id` · `DELETE …/:id` | Your own merchant/description rules, never anyone else's (another member's rule is a `404`; `APP_API_KEY` names the `userId`). Body: `pattern` (text to look for, case-insensitive), `field: any\|merchant\|description` (default `any`), `categoryTargetId` of your own active target. `409` for a second rule with the same text and field. Sync files new, uncategorized purchases with them. |
| `GET /api/category-targets?scope&includeArchived` · `GET /api/category-targets/:id` | Category targets you may see (private by default). |
| `POST /api/category-targets` · `PATCH /api/category-targets/:id` | Create or edit your target (`name`, `cadence: weekly\|monthly`, `amountCents`, `isShared?`, `isArchived?`). `409` if you have an active target with that name (case-insensitive, enforced by a unique index). |
| `PATCH /api/category-targets/:id/sharing` · `POST /api/category-targets/:id/archive` · `/unarchive` | Share, archive or restore your target. |
| `GET /api/spending/summary?scope&asOf` | Spent, remaining and over-target totals for the week and month holding `asOf` (default today; later purchases excluded), and remaining debt-paydown capacity: estimated take-home minus debt minimums and active targets. |
| `GET /api/spending/can-i-buy?amountCents&categoryId&scope=personal\|household` | Signed-in member's purchase check against that visible active category's remaining weekly or monthly target and cash after their `minimumCashBufferCents` reserve. Returns `verdict` (`yes`, `over-target`, or `over-buffer`), `canAfford`, period and category details, remaining target, cash balance, available cash, and both after-purchase amounts in integer cents. Cash always includes own and household-shared open deposit accounts, plus the member's private manual savings; `scope` controls category visibility. `APP_API_KEY` callers pass `userId`. |
| `GET /api/payoff-plan?scope=personal\|household&userId` | Your payment plan (household, the default: your debts plus what others shared; personal: yours), rebuilt from current balances on every call: each strategy's `monthsToDebtFree`, `debtFreeMonth` and `totalInterestCents`; `activeStrategyId` (`strategyChosen` false until you activate one); `extra` (`derivedCents` = estimated take-home − active targets' monthly equivalents − your debt minimums, floored at 0, null without a profile income; `overrideCents`; `effectiveCents`, the one used); and per debt `recommendedPaymentCents` this month, `paidThisCycle`/`paidThisCycleCents` and `paidOff`. A paid-off debt's minimum keeps going toward debt: `rolledOverMinimumsCents` is added to the monthly budget, and the active strategy sends it to its current target (`minimumRollsTo` on the paid-off debt). A balance typed in by hand is a correction, so it doesn't mark a debt paid off. Other members' private debts never appear. `APP_API_KEY` must pass `userId`. |
| `PUT /api/payoff-plan/strategy` `{userId?, strategyId}` | Activate a strategy: `avalanche`, `snowball` or `minimums-only` (`400` otherwise). Returns `{userId, activeStrategyId, extraOverrideCents}`. |
| `PUT /api/payoff-plan/extra` `{userId?, extraOverrideCents}` · `DELETE /api/payoff-plan/extra?userId` | Set the extra-payment override in cents (`0` counts), or clear it (`null` or `DELETE`) to use the derived amount again. Stored per member in `PayoffPlan`, private to them. |
| `GET /api/accounts/:id/balance-history?userId` | Balance snapshots over time (owner, or shared). |
| `POST /api/connections/:id/sync` · `/reauth-complete` · `DELETE /api/connections/:id?userId` | Sync now, finish re-auth, revoke and delete (owner only). Sync links new posted payments to the owner's recurring bills they match, in the same DB transaction as the cursor (`billsPaid` in the result), and a removed payment puts its bill's next due date back. |
| `GET /api/simulation` | Simulation form over what you may see (your records plus shared ones; `APP_API_KEY`: everyone's): inputs derived from bank data (paychecks, spending, debt terms, balances) and pre-filled from your private financial profile, your saved form, assumption defaults, and required answers still `missing[]`. Each member has their own form (blank until they save one) and runs. |
| `GET /api/profile` · `PATCH` / `PUT /api/profile` | Read and save the signed-in member's private financial profile step by step (`incomeCents`, `payFrequency`, `bonusCents`, `bonusMonths`, `taxState`, `taxRateOverrideBps`, `minimumCashBufferCents`, `setupStep`, `completeSetup`) and non-Plaid accounts. `APP_API_KEY` passes `userId`. |
| `POST /api/profile/accounts` · `PATCH` / `DELETE /api/profile/accounts/:id` | Create, edit, or delete the signed-in member's private non-Plaid savings, investment, or retirement accounts. |
| `PUT /api/simulation/form` | Save your form as a draft. |
| `POST /api/simulation/runs` | Save the form and submit it. `422` with `missing[]` until required answers are filled in; otherwise `202` with a `runId` and status `running`. The engine runs in the server process, in the background. |
| `GET /api/simulation/runs/:id` · `GET /api/simulation/runs/latest` | One of your runs' (`APP_API_KEY`: any run's) `status` (`running`, `done` or `failed`), its `results` (scorecard, percentile bands over time, sensitivity runs) once done, or its `error`. `404` if there's no such run, or nothing has been simulated yet. |
| `GET /api/simulation/runs/:id/paths/:strategyId?run=N` | One strategy's path month by month (each debt, pay, cash, savings, credit, events), replayed from the run's saved inputs: the expected path, or Monte Carlo run `N` (1 = the first). Money is in each month's dollars; divide by `deflators[i]` for today's. `404` for an unknown run or strategy, `400` for a run number out of range. |
| `POST /webhooks/plaid` | Verifies the `Plaid-Verification` JWT. Unsigned requests get a 401. |

---

# What you need to get or do

### 1. Plaid account and keys
1. Create an account at **dashboard.plaid.com**. Copy your `client_id` and **Sandbox** secret from *Developers → Keys* into `PLAID_CLIENT_ID` / `PLAID_SECRET`.
2. **Test in Sandbox first.** Pick any test bank in Link and sign in with `user_good` / `pass_good`. To exercise the OAuth flow Schwab and Capital One use, choose a "Platypus OAuth" test bank.

### 2. Real data (Production)
1. Request **Production** access in the dashboard. Your free plan covers a limited number of connections.
2. Complete the **Company profile** and **Application profile** (app name and logo appear on the consent screen). OAuth banks require both.
3. **Schwab and Capital One both use OAuth.** Plaid may need extra registration or approval before each one works for your app. Check each institution's status in the dashboard. This can take days, so start early.
4. Set `PLAID_ENV=production` and use your Production secret.
5. *(Optional)* **Redirect URI.** On desktop web, Link runs OAuth in a popup, so this is often unnecessary. If you set `PLAID_REDIRECT_URI`, add the exact same URI under *Developers → API → Allowed redirect URIs*. In Production it must be HTTPS.

### 3. Budget your connections
- **One connection = one bank login** (a Plaid "Item"), not one account. Alex's Schwab plus Alex's Capital One is 2. People who share a login share its connection.
- **Removing a connection does not free a slot.** The app revokes it at Plaid (`/item/remove`), but on the Trial plan every Production access token ever created counts toward the Item limit. Removing and re-adding the same bank uses two slots.
- **To fix a broken bank login, reconnect instead.** Call `POST /api/link/plaid/token` with the `connectionId`. Plaid's update mode re-authenticates the existing Item and uses no new slot.
- Check how many Items you've used on the Plaid Dashboard homepage.
- Each new link asks Plaid for `transactions`, plus `liabilities` where the bank supports it. Liabilities is where APR, minimum payment and due date come from.

### 4. Webhooks (optional; scheduled sync works without them)
1. Expose the server over HTTPS with a tunnel, e.g. `cloudflared tunnel --url http://localhost:3000`.
2. Put that URL in `PUBLIC_BASE_URL`. Plaid's webhook URL is then set automatically on new links.
3. Or skip webhooks: set `SYNC_INTERVAL_MINUTES=360`, or schedule `npm run sync`.

**Scheduled sync.** With `SYNC_INTERVAL_MINUTES` above 0 (also passed through `compose.yml`), the server syncs every user's connections on that interval, using the same per-connection sync as `npm run sync` (`src/jobs/syncScheduler.ts`). A tick that comes while the last run is still going is skipped, a webhook sync of the same connection waits its turn in `KeyedSerializer`, one failing connection doesn't stop the others, and the scheduler stops (letting a run in progress finish) on `SIGINT`/`SIGTERM`. Intervals longer than Node's longest timer (about 24.8 days) are honored too. `0` turns it off.

### 5. Keep these safe
- **Back up `TOKEN_ENCRYPTION_KEY`** in a password manager. If you lose it, every bank has to be re-linked.
- The server listens on `127.0.0.1`. Members see only their own records and what others chose to share. Put it behind HTTPS before hosting it anywhere (set `PUBLIC_BASE_URL` to the https address so the session cookie is marked `Secure`), and keep `APP_API_KEY` as secret as an admin password.

## Known limits / next steps
- After the first real Capital One link, check `GET /api/users/:id/debts`. If its `missing[]` lists APR, minimum payment or due date, Plaid Liabilities isn't covering that card, and you fill those in once through `debt-terms`.
- Webhook work is fire-and-forget in-process, and the scheduled sync covers anything lost. Running more than one server instance would need a queue and a database lease instead of `KeyedSerializer`.
- Before moving to Postgres, change `provider` in `prisma/schema.prisma` and switch to `prisma migrate`.

