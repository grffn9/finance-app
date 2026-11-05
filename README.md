# Finance App — Data Layer

This service collects account, balance, transaction and debt-terms data from **Plaid** (Charles Schwab) and **Teller** (Capital One). It converts both into one schema and keeps that data in sync. The debt-management UI will be built on top of it.

```
 Browser (Plaid Link / Teller Connect)
        │ public_token / enrollment
        ▼
 ┌─────────────── HTTP (Fastify) ───────────────┐
 │ /api/link/*   /api/users/:id/debts   ...      │  Bearer APP_API_KEY
 │ /webhooks/plaid (JWT)  /webhooks/teller (HMAC)│
 └──────────────┬───────────────────────────────┘
                ▼
   ConnectionService ──► SyncService ◄── scheduler / webhooks
                            │  (serialized + coalesced per connection)
              ┌─────────────┴─────────────┐
       PlaidProvider                TellerProvider      ← only place vendor types exist
   (/transactions/sync cursor,   (mTLS, trailing-window
    /liabilities/get)             reconciliation)
                            │
                            ▼
        SQLite (dev) / Postgres (prod) via Prisma
```

## Design decisions

| Decision | Why |
|---|---|
| **One `DataProvider` interface.** Plaid and Teller types never leave `src/providers/`. | You can add a third aggregator or reroute a bank by editing one table (`providers/registry.ts`). |
| **Canonical sign convention:** `amountCents > 0` = money out. For debt accounts, `currentBalanceCents > 0` = amount owed. | Plaid uses this already. Teller amounts are converted in one tested function. |
| **Integer cents. Calendar dates stored as `YYYY-MM-DD` strings.** | No float drift. Due dates don't shift with time zones. |
| **Access tokens encrypted with AES-256-GCM, bound to their connection (AAD).** | A database leak doesn't expose bank access. A ciphertext copied to another row won't decrypt. |
| **The cursor moves forward in the same DB transaction as the data.** | If a sync crashes, the next run replays the same delta, so nothing is lost or duplicated. |
| **Two sync models.** Plaid is `delta`. Teller is `window`: re-read the last 30 days and delete local rows Teller no longer returns. | Teller has no change feed. Pending charges that post under a new ID would otherwise show up twice. |
| **Webhooks only trigger the same idempotent sync.** | Duplicate, out-of-order or missed webhooks do no harm. The scheduled sync remains the source of truth. |
| **`DebtProfile` (from the provider) and `ManualDebtTerms` (typed by the user) are stored separately and merged per field when read.** | **Teller does not provide APR, minimum payment or due date.** You enter those once for Capital One, and later syncs never overwrite them. |
| **Append-only `BalanceSnapshot`.** | Supports "you paid down $X this month" without extra work. |

## Running it locally

```bash
npm install
```
```bash
cp .env.example .env
```
```bash
npm run keys:generate
```
Paste the two printed values into `.env`, then fill in the Plaid and Teller keys described below.
```bash
npm run db:push
```
```bash
npm run user:create -- "Alex"
```
```bash
npm run dev
```
Open http://127.0.0.1:3000 and paste your `APP_API_KEY`. Click **Load**, then use the Connect buttons. This page is a developer console, not the main UI.

Other commands: `npm test` (48 tests), `npm run typecheck`, `npm run sync` (one-off sync of every connection, suitable for Task Scheduler), `npm run db:studio` (browse the database).

## API

All `/api/*` routes need `Authorization: Bearer $APP_API_KEY`.

| Method & path | Purpose |
|---|---|
| `POST /api/link/plaid/token` `{userId, connectionId?}` | Link token. Pass `connectionId` for update mode (re-auth). |
| `POST /api/link/plaid/exchange` `{userId, publicToken}` | Save the Item and run the first sync. |
| `POST /api/link/teller/session` `{userId, connectionId?}` | Config + single-use nonce for Teller Connect. |
| `POST /api/link/teller/enroll` `{userId, nonce, accessToken, tellerUserId, enrollmentId, institutionName, signatures}` | Save the enrollment and run the first sync. |
| `GET /api/users/:id/connections` | Connections, statuses and accounts. The token is never returned. |
| `GET /api/users/:id/debts` | **Main read model.** Each debt with its effective APR, minimum payment, due date and source, plus a `missing[]` list of fields still to fill in. |
| `PUT /api/accounts/:id/debt-terms` `{userId, aprBps?, minimumPaymentCents?, paymentDueDay?}` | Manual terms (needed for Capital One). |
| `GET /api/accounts/:id/transactions?userId&from&to&limit` | Transactions for one account. |
| `GET /api/accounts/:id/balance-history?userId` | Balance snapshots over time. |
| `POST /api/connections/:id/sync` · `/reauth-complete` · `DELETE /api/connections/:id?userId` | Sync now, finish re-auth, revoke and delete. |
| `POST /webhooks/plaid` · `POST /webhooks/teller` | Signature-verified. Unsigned requests get a 401. |

---

# What you need to get or do

### 1. Plaid (Charles Schwab)
1. Create an account at **dashboard.plaid.com**. Copy your `client_id` and **Sandbox** secret from *Developers → Keys* into `PLAID_CLIENT_ID` / `PLAID_SECRET`.
2. **Test in Sandbox first.** Pick any test bank in Link and sign in with `user_good` / `pass_good`. To exercise the OAuth flow Schwab uses, choose a "Platypus OAuth" test bank.
3. **For real Schwab data you need Production access.** Request it in the dashboard. Plaid has a free, limited-production option for a small number of real connections; check the current terms there. Before that:
   - Complete the **Company profile** and **Application profile** (app name and logo appear on the consent screen). OAuth banks require both.
   - Schwab is an **OAuth institution**. Plaid may need extra registration or approval before Schwab works for your app. Check the institution's status in the dashboard. This can take days, so start early.
   - Then set `PLAID_ENV=production` and use your Production secret.
4. *(Optional)* **Redirect URI.** On desktop web, Link runs OAuth in a popup, so this is often unnecessary. If you set `PLAID_REDIRECT_URI`, add the exact same URI under *Developers → API → Allowed redirect URIs*. In Production it must be HTTPS.

### 2. Teller (Capital One)
1. Create an account at **teller.io** and create an application. Copy the **Application ID** into `TELLER_APPLICATION_ID`.
2. Download the **certificate and private key** from the dashboard. Save them as `secrets/teller/certificate.pem` and `secrets/teller/private_key.pem`. `secrets/` is gitignored; never commit these files or ship them to a client.
3. **Sandbox:** set `TELLER_ENV=sandbox` and sign in with `username` / `password` in Connect. No certificate is needed.
4. **Real Capital One:** set `TELLER_ENV=development`. This is free, uses real banks, and allows up to 100 enrollments, which is plenty for one household. The certificate is **required** here.
5. *(Optional, recommended)* Copy the **Token Signing Key** into `TELLER_TOKEN_SIGNING_KEY`. The server will then reject forged or replayed enrollments.

### 3. Two things to check against your real Capital One card
These details aren't in Teller's docs, so the code makes a documented, test-pinned assumption for each:
- **Transaction sign.** After linking, check that a known purchase shows as **positive** in `/api/accounts/:id/transactions` and a payment shows as **negative**. If they're reversed, flip `TELLER_AMOUNT_SIGN.credit` in `src/providers/teller/mappers.ts` and update the matching test.
- **Balance sign.** The card's balance should be the amount you owe, as a positive number.
- Also confirm that the **Capital One institution ID** (`TELLER_CAPITAL_ONE_INSTITUTION_ID=capital_one`) pre-selects the bank in Connect. If it doesn't, clear the variable and the picker will show instead.

### 4. Webhooks (optional; scheduled sync works without them)
1. Expose the server over HTTPS with a tunnel, e.g. `cloudflared tunnel --url http://localhost:3000`. Put that URL in `PUBLIC_BASE_URL`. Plaid's webhook URL is then set automatically on new links.
2. In Teller's *Application Settings*, set the webhook to `https://<tunnel>/webhooks/teller`. Copy the signing secret into `TELLER_WEBHOOK_SECRETS`.
3. Or skip webhooks: set `SYNC_INTERVAL_MINUTES=360`, or schedule `npm run sync`.

### 5. Keep these safe
- **Back up `TOKEN_ENCRYPTION_KEY`** in a password manager. If you lose it, every bank has to be re-linked.
- The server listens on `127.0.0.1` and uses one shared API key. **Add real per-user login before hosting it anywhere.** That belongs in the app layer, not this one.

## Known limits / next steps
- **Capital One debt terms are entered by hand** (see above). If automatic APRs become important, test whether Plaid's Liabilities product covers Capital One for you. Switching would be a one-line routing change.
- Webhook work is fire-and-forget in-process, and the scheduled sync covers anything lost. Running more than one server instance would need a queue and a database lease instead of `KeyedSerializer`.
- Before moving to Postgres, change `provider` in `prisma/schema.prisma` and switch to `prisma migrate`.
