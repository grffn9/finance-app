# AGENTS.md

Household finance app: a Fastify + Prisma server (`src/`) that pulls bank data through Plaid, and
a React + Vite dashboard (`web/`). [`README.md`](README.md) explains the design;
[`docs/`](docs/) has the API, the simulation engine, Plaid setup and the design system.
[`CHARTER.md`](CHARTER.md) is the spec for the self-hosted, multi-user and mobile features, which are
built. Its end-to-end acceptance tests are in [`acceptance/`](acceptance/).

## Commands

Requires Node `^22.22.2 || ^24.15.0 || >=26` (jsdom needs these versions).

| What | Command |
|---|---|
| Install | `npm ci` then `npx prisma generate` (`npm ci` may not generate the Prisma client) |
| Configure | `cp .env.example .env`, `npm run keys:generate`, paste the two values into `.env`, `npm run db:push` |
| Run server | `npm run dev` (http://127.0.0.1:3000); `npm run web:build` first so `/` serves the dashboard |
| Run dashboard with reload | `npm run dev` and `npm run web:dev` side by side, open http://localhost:5173 |
| Demo data | `npm run demo:seed` then `npm run dev:demo` (uses `prisma/demo.db`, never `dev.db`) |
| Tests | `npm test` (Vitest: `test/` server tests on a throwaway SQLite file, `web/src/**` jsdom tests against fakes in `web/src/test/`) |
| Typecheck | `npm run typecheck` (server and `web/`) |
| Lint | There is no linter in this repo; `npm run typecheck` is the static check |
| Acceptance | `node --test --test-concurrency=1 acceptance/` (slow; Playwright + real server; see `acceptance/README.md`) |

Every change must pass `npm ci`, `npx prisma generate`, `npm test` and `npm run typecheck`
(`.switchboard/app.json`). CI (`.github/workflows/ci.yml`) runs the same checks and
builds the Android app, but not the iOS one. The acceptance tests are not in CI; run the ones your
change touches.

## Rules for agents

### Acceptance tests
- **Never edit, delete, skip or weaken anything in `acceptance/`.** Change the app until the tests
  pass. `acceptance/README.md` lists exactly what they rely on (labels, env vars, the Compose
  file, the Capacitor layout, the existing API routes); everything else is yours to design.
- Keep `npm test` from picking them up (Vitest's `include` stays on `test/` and `web/src/`).

### Non-goals (from the charter; do not build these)
- **No AI assistant:** no AI assistant, chatbot, LLM, or external AI API calls for advice,
  categorization, or recurring detection. Categorization and recurring detection are
  deterministic rules.
- **No paid services or publishing:** no paid APIs, cloud hosting, Google Play / App Store
  publishing, or paid developer accounts. One exception, approved by the owner on 2026-12-20: the
  owner's own copy may run on their own server behind Cloudflare Access
  ([`docs/hosting.md`](docs/hosting.md)).
- **No real money movement:** never initiate bank transfers, bill payments, or ACH/card payments;
  only track balances, recommend payments, and link transactions.
- **No tax filing or legal advice:** location tax estimates use built-in, editable static rate
  tables, not paid tax engines or filing integrations.
- Never spend money, create accounts or API keys, deploy or publish anything, apart from deploying
  that one copy when the owner asks for it.

### Constraints (from the charter)
- **Backend & DB:** TypeScript on Node.js (`22.22.2+`, `24.15.0+`, or `26+`), Fastify (`src/http/`),
  Prisma ORM with SQLite (dev) and Postgres (prod), Vitest.
- **Web frontend:** React, TypeScript, Vite in `web/`, tested with Vitest/jsdom against
  `web/src/test/` fakes.
- **Containerization:** Docker and Docker Compose running the app, web UI, and persistent DB
  locally (a single-command Compose stack with a SQLite or Postgres volume).
- **Mobile target:** Android primary, iOS sideloaded; a mobile-first React UI wrapped with
  Capacitor, sharing API types with `web/`, producing a local Android APK and an iOS Xcode/IPA
  target.
- **Auth & privacy:** per-user local username/password login via HTTP-only cookies or bearer
  tokens (or, approved by the owner on 2026-12-20 for a copy behind Cloudflare Access, the email
  Access verified: `SIGN_IN_WITH_ACCESS`), keeping `APP_API_KEY` for CLI/sync scripts and `public/console.html`. Personal records
  stay private to their owner unless explicitly shared, **enforced server-side**, and all data
  stays strictly self-hosted.
- **Data invariants:** keep `DataProvider` isolation (Plaid types stay in `src/providers/plaid/`),
  integer cents (`amountCents > 0` = money out; `currentBalanceCents > 0` = debt owed),
  `YYYY-MM-DD` date strings, AES-256-GCM AAD token encryption, idempotent `/transactions/sync`
  cursors (the cursor advances in the same DB transaction as the data), append-only
  `BalanceSnapshot`, and separate `DebtProfile` / `ManualDebtTerms` merged per field on read.
- **Must keep working:** Plaid linking, reconnect, webhooks, `npm run sync`, manual
  debts/payment matching, the 7-strategy Monte Carlo engine, sensitivity analysis, CSV export,
  `demo:seed` / `dev:demo`, `npm test`, and `npm run typecheck`.

### Repo conventions
- Enum-like columns are strings so the schema runs on both SQLite and Postgres.
- The container runs `prisma db push` at every start, without `--accept-data-loss`. A change it warns about
  stops the live app from starting: a unique or required column on an existing table, or a removed one. Use a
  new table or an optional column, and try `db push` on a database that has rows in the old shape.
- Open the database with `createDb` (`src/db.ts`), never `new PrismaClient`: it keeps dates readable next to existing
  rows and stops requests from ending up in each other's transactions. Inside a `$transaction` callback use only the
  `tx` it is given; awaiting the outer client there waits until the transaction times out.
- `prisma` and `@prisma/client` stay on the same version.
- Server tests never touch a real database: `vitest.config.ts` makes a fresh temp SQLite file per
  run and `test/globalSetup.ts` refuses anything else. Keep it that way.
- Web tests use the fake API and fake Plaid in `web/src/test/`; tests sit next to the code.
- New config goes in `.env` with a placeholder and comment in `.env.example`, and is validated in
  `src/config/env.ts`. Never commit `.env`, keys or databases (`*.db`).
- Code must run on Windows, macOS and Linux: no hard-coded path separators or shell-only scripts.
- This repo is public: never commit the hosted copy's hostname, emails, Access team domain or AUD tag.
- Update `README.md` when you change commands or setup steps, and `docs/api.md` when you change routes.
- After any dependency change, check `git diff package-lock.json`: npm 11.5.x can drop the
  `@rolldown/binding-*` / `lightningcss-*` optional entries, which breaks Vitest ("Cannot find
  native binding"). Restore them before committing.
- Leave work in a state another agent can pick up: small commits, passing checks, README and this
  file current.

## Learned conventions
