# Finance App Charter

This is the spec the multi-user, Docker and mobile work was built from. The tests in [`acceptance/`](acceptance/) check each item under "Done when". The Android app has also been built and run on an emulator; the iOS project is generated but has not been built on a Mac yet.

Extend the app into a self-hosted, Dockerized, multi-user household finance system for eliminating debt and tracking weekly/monthly spending. Each member logs in on desktop or mobile, keeps personal accounts private or shares chosen ones with the household, completes a one-time financial profile setup (income, bonuses, savings, investments, retirement, tax location, bank connections) editable in their profile anytime, and has everything else auto-update: active debt-payoff payment plans, weekly/monthly category budgets across synced and manual transactions (including recurring bills), and payoff progress from linked debt payments.

## Non-goals

- **No AI assistant:** No AI assistant, chatbot, LLM, or external AI API calls for advice, categorization, or recurring detection.
- **No paid services or publishing:** No paid APIs, cloud hosting, Google Play / App Store publishing, or paid developer accounts. One exception, approved by the owner on 2026-12-20: the owner's own copy may run on their own server behind Cloudflare Access ([docs/hosting.md](docs/hosting.md)).
- **No real money movement:** Never initiate bank transfers, bill payments, or ACH/card payments; only track balances, recommend payments, and link transactions.
- **No tax filing or legal advice:** Location tax estimates use built-in editable static rate tables, not paid tax engines or filing integrations.

## Constraints

- **Backend & DB:** TypeScript on Node.js (`22.22.2+`, `24.15.0+`, or `26+`), Fastify (`src/http/`), Prisma ORM with SQLite (dev) and Postgres (prod), Vitest.
- **Web frontend:** React, TypeScript, Vite in `web/`, tested with Vitest/jsdom against `web/src/test/` fakes.
- **Containerization:** Docker and Docker Compose running the app, web UI, and persistent DB locally (single-command Compose stack with SQLite or Postgres volume).
- **Mobile target:** Android primary, iOS sideloaded; mobile-first React UI wrapped with Capacitor sharing API types with `web/`, producing a local Android APK and iOS Xcode/IPA target.
- **Auth & privacy:** Per-user local username/password login via HTTP-only cookies or bearer tokens, keeping `APP_API_KEY` for CLI/sync scripts and `public/console.html`; personal records stay private to their owner unless explicitly shared, enforced server-side, and all data stays strictly self-hosted.
- **Data invariants:** Preserve `DataProvider` isolation (Plaid types stay in `src/providers/plaid/`), integer cents (`amountCents > 0` = money out; `currentBalanceCents > 0` = debt owed), `YYYY-MM-DD` dates, AES-256-GCM AAD token encryption, idempotent `/transactions/sync` cursors, append-only `BalanceSnapshot`, and separate `DebtProfile` / `ManualDebtTerms` merging.
- **Must keep working:** Plaid linking, reconnect, webhooks, `npm run sync`, manual debts/payment matching, the 7-strategy Monte Carlo engine, sensitivity analysis, CSV export, `demo:seed` / `dev:demo`, `npm test`, and `npm run typecheck`.

## Done when

- **Dockerized deployment:** Docker Compose starts the server, web UI, and persistent DB locally, passes a health check, and keeps data across restarts.
- **Multi-user accounts:** An admin can create member accounts; each member can log in, stay signed in across reloads, and log out on web and mobile while `APP_API_KEY` CLI/console routes still work.
- **Private & shared household ownership:** Every bank connection, manual account, income, debt, category, and transaction belongs to a user and stays private by default (hidden from other members' API responses, views, and household totals); an owner can share or unshare individual items with the household (per-item toggle) so shared views and totals include only shared items plus the viewer's own items.
- **One-time financial profile:** First login runs a one-time setup (resumable wizard) saving income, pay frequency, bonuses, non-Plaid savings/investment/retirement accounts, tax location (built-in static rates + override), and bank links to the profile; users can edit these in Profile anytime, and budget capacity and simulation inputs auto-fill from them.
- **Automatic background updates:** After setup, scheduled syncs (configurable interval + Plaid webhooks) automatically refresh connected cash, savings, investment, retirement, and debt balances, ingest transactions, run categorization/payment rules, and update spending, recurring status, and payoff plans without manual re-entry.
- **Strategy & payment plan:** On Debt Payoff, a user can compare/activate a strategy, derive extra monthly debt funds from profile income minus targets and minimums (with override), and see per-debt recommended payments auto-updating with balances.
- **Linked debt payments & rollover:** A user can link a Plaid or manual payment to a debt (with rules auto-linking future synced payments), updating paid-this-cycle status and manual balances; at `$0`, the debt marks paid off and its minimum reallocates to the next target.
- **Weekly & monthly category targets:** On Spending, a user can create, edit, and archive weekly or monthly category targets and view live auto-updating spent, remaining, and over-target totals linked to remaining debt-paydown capacity.
- **Transaction categorization:** A user can view synced and manual purchases together, assign or split them across categories (excluding transfers and linked debt payments), and save merchant/description rules to auto-categorize future syncs.
- **Recurring payments & detection:** A user can mark a transaction/payee recurring (weekly, monthly, annual) and view upcoming bills; deterministic (non-AI) rules match merchant, amount tolerance, and cadence to surface probable bills/subscriptions for confirmation or dismissal and auto-update paid/upcoming status on sync.
- **Mobile app workflows:** On the Android APK (and sideloadable iOS target), a user can log in to their server URL, view personal and shared household budget/debt progress, check "Can I buy this?" for an amount and category against remaining target and cash buffer, and log a manual purchase to a category.
