# Connecting real banks with Plaid

The demo household needs none of this. To link a bank, real or sandbox, you need a Plaid account.

## 1. Plaid account and keys
1. Create an account at **dashboard.plaid.com**. Copy your `client_id` and **Sandbox** secret from *Developers → Keys* into `PLAID_CLIENT_ID` / `PLAID_SECRET`.
2. **Test in Sandbox first.** Pick any test bank in Link and sign in with `user_good` / `pass_good`. To exercise the OAuth flow many large banks use, choose a "Platypus OAuth" test bank.

## 2. Real data (Production)
1. Request **Production** access in the dashboard. The free plan covers a limited number of connections.
2. Complete the **Company profile** and **Application profile** (app name and logo appear on the consent screen). Banks that use OAuth require both.
3. **Some banks need extra approval.** Plaid may require registration or approval before an OAuth bank, such as Charles Schwab or Capital One, works for your app. Check each institution's status in the dashboard. This can take days, so start early.
4. Set `PLAID_ENV=production` and use your Production secret.
5. *(Optional)* **Redirect URI.** On desktop web, Link runs OAuth in a popup, so this is often unnecessary. If you set `PLAID_REDIRECT_URI`, add the exact same URI under *Developers → API → Allowed redirect URIs*. In Production it must be HTTPS.

If you set `PLAID_REDIRECT_URI`, it must be the exact origin where you clicked **Connect a bank**. The saved Link session lives in that origin's browser storage, so `localhost` and `127.0.0.1` count as different sites:

| You're using | Open | `PLAID_REDIRECT_URI` |
|---|---|---|
| Built dashboard (`npm run dev` after `npm run web:build`) | `http://127.0.0.1:3000/` | `http://127.0.0.1:3000/` |
| Vite dev server (`npm run web:dev`) | `http://localhost:5173/` | `http://localhost:5173/` |

Restart the server after changing it, and register the same URI in the Plaid dashboard. Flows started from the developer console won't resume.

## 3. Budget your connections
- **One connection = one bank login** (a Plaid "Item"), not one account. One person's logins at two banks use two. People who share a login share its connection.
- **Removing a connection does not free a slot.** The app revokes it at Plaid (`/item/remove`), but on the Trial plan every Production access token ever created counts toward the Item limit. Removing and re-adding the same bank uses two slots.
- **To fix a broken bank login, reconnect instead.** Call `POST /api/link/plaid/token` with the `connectionId`. Plaid's update mode re-authenticates the existing Item and uses no new slot.
- Check how many Items you've used on the Plaid Dashboard homepage.
- Each new link asks Plaid for `transactions`, plus `liabilities` where the bank supports it. Liabilities is where APR, minimum payment and due date come from, for cards, mortgages, student loans, other loans (auto, personal) and lines of credit. A loan paid on any schedule but monthly gets no minimum payment: type in what it comes to per month.

## 4. Webhooks (optional; scheduled sync works without them)
1. Expose the server over HTTPS with a tunnel, e.g. `cloudflared tunnel --url http://localhost:3000`.
2. Put that URL in `PUBLIC_BASE_URL`. Plaid's webhook URL is then set automatically on new links.
3. Or skip webhooks: set `SYNC_INTERVAL_MINUTES=360`, or schedule `npm run sync`. Behind Cloudflare Access this is the only way, because Plaid can't get through.

**Scheduled sync.** With `SYNC_INTERVAL_MINUTES` above 0 (also passed through `compose.yml`), the server syncs every user's connections on that interval, using the same per-connection sync as `npm run sync` (`src/jobs/syncScheduler.ts`). A tick that comes while the last run is still going is skipped, a webhook sync of the same connection waits its turn in `KeyedSerializer`, one failing connection doesn't stop the others, and the scheduler stops (letting a run in progress finish) on `SIGINT`/`SIGTERM`. Intervals longer than Node's longest timer (about 24.8 days) are honored too. `0` turns it off.

## 5. Keep these safe
- **Back up `TOKEN_ENCRYPTION_KEY`** in a password manager. If you lose it, every bank has to be re-linked.
- The server listens on `127.0.0.1`. Members see only their own records and what others chose to share. To host it on your own server, follow [hosting.md](hosting.md): HTTPS behind Cloudflare Access (set `PUBLIC_BASE_URL` to the https address so the session cookie is marked `Secure`), and keep `APP_API_KEY` as secret as an admin password.
