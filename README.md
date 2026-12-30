# finance-app

[![CI](https://github.com/grffn9/finance-app/actions/workflows/ci.yml/badge.svg)](https://github.com/grffn9/finance-app/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 22+](https://img.shields.io/badge/node-22%2B-blue.svg)
![TypeScript](https://img.shields.io/badge/typescript-5-blue.svg)

A **self-hosted** app for paying off debt and planning spending. It pulls balances, transactions
and loan terms from your banks through [Plaid](https://plaid.com), keeps them on your own machine,
and works out what to pay on each debt this month.

![Debt Payoff page for the demo household](docs/images/debt-payoff.png)

What it does:

- **Our plan**: one plan a household shares. It shows what is safe to spend until payday, what to pay from this
  paycheck, money set aside for taxes and trips, and any card that is filling back up.
- **Debt payoff plans**: compares avalanche, snowball and minimums-only with each one's debt-free
  date and total interest, then recommends a payment per debt from current balances. When a debt
  reaches $0, its minimum moves to the next one.
- **Monte Carlo simulation**: runs seven payoff strategies, month by month until retirement, over
  the same random paths of market returns, job losses and bonuses. It scores them on interest,
  missed payments, retirement readiness and more, with a sensitivity run for each main assumption.
- **Spending targets**: weekly and monthly categories, split purchases, and plain-text rules that
  file new transactions as they sync.
- **Recurring bills**: finds likely bills and subscriptions from payee, amount and timing, then
  tracks each one as paid, upcoming, due or overdue.
- **Several people, private by default**: everyone has their own login. A bank, account, debt or
  transaction stays hidden from other members until its owner shares it, and the server enforces
  that on every request.
- **Web and mobile**: a React dashboard, and a Capacitor app (Android, with an iOS project) that answers
  "Can I buy this?" and logs purchases.

It never moves money, and no AI model sees your data: bill detection and categorization are fixed
rules. The tax and simulation figures are estimates, not financial advice.

## Try it with the demo household

Needs Node 22.22.2+, 24.15.0+ or 26+. No bank or Plaid account is required.

```bash
git clone https://github.com/grffn9/finance-app.git && cd finance-app
npm ci
npx prisma generate
cp .env.example .env
npm run keys:generate
```

Paste the two printed values into `.env`, then:

```bash
npm run demo:seed
npm run web:build
npm run dev:demo
```

Open http://127.0.0.1:3000 and log in as `alex` (admin) or `sam` with the password `demo-password`.
The first login asks for income and tax details, which the payoff plan uses. Everyone in the demo is invented. It has 2 earners, 14 debts and 13 months of transactions, kept in
its own `prisma/demo.db`, so it never touches your real database. See
[docs/demo-household.md](docs/demo-household.md).

## Running with Docker Compose

You need a running Docker Linux engine, such as Docker Desktop on Windows or macOS, or Docker Engine on Linux. Check it with `docker info`: it must print a **Server** section with `OSType: linux`. If it can't connect, start Docker and run it again.

1. Copy `.env.example` to `.env`, run `npm run keys:generate`, and paste `APP_API_KEY` and `TOKEN_ENCRYPTION_KEY` into `.env`. Optionally set `ADMIN_USERNAME` and `ADMIN_PASSWORD` (at least 8 characters) to create the initial admin user on first start, and `APP_PORT` (defaults to `3000`). Set `TZ` to your time zone, such as `America/New_York`: the container uses UTC otherwise, so its day, and with it due dates, can change in your evening.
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

### Upgrading from an image that ran as root

The container now runs as the unprivileged `node` user with a read-only filesystem. A `finance_data` volume from before that belongs to root, so the new container stops with `/data is not writable` and changes nothing. Give the volume to `node` once:

```bash
docker compose down
docker compose build
docker compose run --rm --user root --cap-add CHOWN app chown -R node:node /data
docker compose up -d
```

## Running it locally

Install and create `.env` as in the demo steps above. Set `ADMIN_USERNAME` and `ADMIN_PASSWORD` (at
least 8 characters) in `.env` and the server creates that admin the first time it starts; restarting
never duplicates or resets it. Then:

```bash
npm run db:push
npm run web:build
npm run dev
```

Open http://127.0.0.1:3000 and log in. Admins add other people on the **Members** page. To link
banks, follow [docs/plaid-setup.md](docs/plaid-setup.md), then click **Connect a bank**.

You can also create the first admin by hand. The password can come from the `NEW_USER_PASSWORD`
environment variable instead, and leaving out `--username` adds a person with no login.

```bash
npm run user:create -- "Alex" --username alex --password "a long password" --admin
```

Other commands:

| Command | What it does |
|---|---|
| `npm run web:dev` | Dashboard with live reload at http://localhost:5173, next to `npm run dev` |
| `npm run sync` | Syncs every connection once; suits cron or Task Scheduler |
| `npm run user:email -- --person "Alex" --email alex@example.com` | Ties someone's profile to their Cloudflare Access email ([docs/hosting.md](docs/hosting.md#signing-in-with-cloudflare-only)) |
| `npm run user:login -- --person "Alex" --username alex` | Gives a person who is already in the database a login, or resets a forgotten password |
| `npm run db:studio` | Opens the database in Prisma Studio |

To reach it from anywhere, you can run it on your own server behind Cloudflare Access: see
[docs/hosting.md](docs/hosting.md).

There is also a developer console with raw tables and logs at http://127.0.0.1:3000/console.html. It
takes `APP_API_KEY`. The Android and iOS builds are covered in [mobile/README.md](mobile/README.md).

## How it works

```
 Browser (Plaid Link)
        │ public_token
        ▼
 ┌─────────────── HTTP (Fastify) ───────────────┐
 │ /api/link/plaid/*  /api/users/:id/debts  ...  │  session cookie or Bearer APP_API_KEY
 │ /webhooks/plaid (JWT-verified)                │  (hosted: Cloudflare Access first)
 └──────────────┬───────────────────────────────┘
                ▼
   ConnectionService ──► SyncService ◄── scheduler / webhooks
                            │  (serialized + coalesced per connection)
                            ▼
                      PlaidProvider          ← only place Plaid types exist
        (/accounts/get, /transactions/sync cursor, /liabilities/get)
                            │
                            ▼
                     SQLite via Prisma
```

| Decision | Why |
|---|---|
| **Plaid sits behind a `DataProvider` interface.** Plaid types never leave `src/providers/`. | The sync engine and tests don't depend on Plaid. Adding a second aggregator later (e.g. to get past the free connection limit) won't touch them. |
| **Canonical sign convention:** `amountCents > 0` = money out. For debt accounts, `currentBalanceCents > 0` = amount owed. | This is Plaid's own convention, so no conversion is needed. |
| **Integer cents. Calendar dates stored as `YYYY-MM-DD` strings.** | No float drift. Due dates don't shift with time zones. |
| **Access tokens encrypted with AES-256-GCM, bound to their connection (AAD).** | A database leak doesn't expose bank access. A ciphertext copied to another row won't decrypt. |
| **The `/transactions/sync` cursor moves forward in the same DB transaction as the data.** | If a sync crashes, the next run replays the same delta, so nothing is lost or duplicated. |
| **A transaction is saved even when the bank leaves its account out of that sync.** | The cursor moves past it, so the bank won't send it again. An account never seen before shows as closed, named "Account not listed by the bank", until a sync lists it. |
| **A pending purchase that posts under a new id keeps its row.** | Its category, sharing, splits and debt link stay, and a debt added by hand is lowered by the posted amount. |
| **When the bank changes an amount, what depends on it follows in the same DB transaction.** | A linked payment's debt added by hand moves by the difference, unless a balance typed in since already reflects the payment. Split lines are scaled in proportion and still add up to the cent; a split that can't be scaled (the sign flipped, or a line would reach $0.00) is cleared. |
| **Webhooks only trigger the same idempotent sync.** | Duplicate, out-of-order or missed webhooks do no harm. The scheduled sync remains the source of truth. |
| **`DebtProfile` (from Plaid Liabilities) and `ManualDebtTerms` (typed by the user) are stored separately and merged per field when read.** | Liabilities doesn't cover every institution or account. You fill in any gaps once, and later syncs never overwrite them. |
| **A sync without a balance keeps the last known one and its `balanceAsOf`.** | An account never drops to $0 because the bank left its balance out, and the old date shows that the figure isn't new. For checking and savings, the available balance is used when it is all the bank sends. |
| **Append-only `BalanceSnapshot`.** | Supports "you paid down $X this month" without extra work. |
| **Every bank connection, account and transaction has an owner (`userId`) and is private until its owner shares it (`isShared`). Checked on the server (`src/domain/ownership.ts`, `src/services/recordsService.ts`).** | Members choose what the household sees. Sharing a bank shares its accounts and their transactions; an account (or debt) or a single transaction can also be shared on its own. Debts added by hand are only ever shared one at a time, so each keeps its own switch and a new one starts private. Only owners change or share their records; `APP_API_KEY` scripts can act for any user. |

| Doc | What's in it |
|---|---|
| [docs/dashboard.md](docs/dashboard.md) | What each page does |
| [docs/household-plan.md](docs/household-plan.md) | How Our plan works out its figures, and who sees it |
| [docs/api.md](docs/api.md) | Every route, with its auth and privacy rules |
| [docs/simulation-engine.md](docs/simulation-engine.md) | The strategies, the monthly loop and what the engine leaves out |
| [docs/moving-an-older-database.md](docs/moving-an-older-database.md) | Moving a database to a new server, including one from before logins |
| [docs/plaid-setup.md](docs/plaid-setup.md) | Plaid keys, production access, connection limits and webhooks |
| [docs/hosting.md](docs/hosting.md) | Running your own copy on a server behind Cloudflare Access |
| [docs/DESIGN.md](docs/DESIGN.md) | The design system |

## Known limits

- Plaid doesn't report an APR, minimum payment or due date for every card. The dashboard flags what
  is missing so you can type it in, and later syncs never overwrite what you typed.
- The Android app has been built and run on an emulator. The iOS project is in the repo but has not been
  built on a Mac yet.
- It runs as a single server process. Several instances would need a queue and a database lease in
  place of the in-process `KeyedSerializer`.
- SQLite is the only database set up. For Postgres, change `provider` in `prisma/schema.prisma`, run
  `npx prisma generate`, put a `postgresql://` address in `DATABASE_URL`, and switch from `db push` to `prisma migrate`.

## How it was built

Most of this code was written by AI coding agents, mainly Claude Code, working from GitHub issues and
landing as pull requests. GitHub Copilot reviewed the early ones. The rules every agent follows are
in [AGENTS.md](AGENTS.md).

The multi-user, Docker and mobile work started from [CHARTER.md](CHARTER.md), a one-page spec of what
to build and what not to. The browser tests in [`acceptance/`](acceptance/) check each of its goals,
and agents were not allowed to edit them to make a feature pass.

## Develop

```bash
npm test
npm run typecheck
node --test --test-concurrency=1 acceptance/   # slow: a real server and browser; needs Docker
```

`npm test` runs the server tests on a throwaway SQLite file and the dashboard tests against a fake API
and a fake Plaid. The dashboard lives in `web/src/`: `api.ts` is the typed API client, `summarize.ts`
and `format.ts` are pure helpers, `plaid.ts` wraps Link, and tests sit next to the code.

GitHub Actions ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs the tests and typecheck,
and builds the Android debug APK, on every pull request and every push to `main`. Once the tests pass it
builds the Docker image and tries it out, and on `main` it publishes that image. It needs no secrets.

## License

[MIT](LICENSE)
