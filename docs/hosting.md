# Hosting your own copy

The app was built to run at home on `127.0.0.1`. It can also run on your own server behind
[Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/), so you can open it from anywhere. It holds
bank data, so never put it on the internet without Access.

## How it is protected

1. **Cloudflare Access.** Cloudflare asks every visitor to sign in and lets only the emails in your Access policy through. It adds
   a signed token to each request. The server checks that token itself (signature, team, application, expiry and email), so a
   request that gets around Cloudflare is refused with `403`. A plain email header is never trusted.
2. **The app's own sign-in.** Everyone still logs in with their app username and password, and still sees only their own records
   and what others shared. `APP_API_KEY` works for scripts, but only on requests that also got through Access.

Only `GET` and `HEAD` on `/healthz` and `/health` skip Access, for health checks. They return no data.

## Settings

| Variable | Value |
|---|---|
| `APP_ENV` | `production`. The server then refuses to start without the three Access values below. |
| `CF_ACCESS_TEAM_DOMAIN` | Your team's address, `https://<team>.cloudflareaccess.com` |
| `CF_ACCESS_AUD` | The Application Audience (AUD) tag of the Access application |
| `ALLOWED_EMAILS` | Who may use the app, separated by commas. Keep it the same as the Access policy. |
| `PUBLIC_BASE_URL` | The app's `https://` address. Without it the session cookie isn't marked `Secure`. |
| `SYNC_INTERVAL_MINUTES` | For example `360`. The default, `0`, means no automatic sync, and webhooks don't work here (see below). |

With only some of the Access values set, the server stops at startup and names the missing ones. With none of them and no `APP_ENV`, the app
runs without Access, as it does at home. The startup log line says `"cloudflareAccess":"on"` or `"off"`.

`compose.yml` passes the Access values and `APP_ENV` to the container. A copy of it from before 2026-12-20 doesn't, so setting them
in `.env` does nothing there: take the new file first. After starting, the log has to say `"cloudflareAccess":"on"`.

## What works differently

- **Plaid webhooks don't arrive.** Plaid can't sign in to Access, so `SYNC_INTERVAL_MINUTES` does the syncing. Linking and
  reconnecting a bank happen in your browser and work as usual.
- **The phone app can't connect.** The Android and iOS app has no way through Access, and the server allows no other origin while
  Access is on. Open the site in the phone's browser instead.
- **Access sessions end.** The page then says your sign-in to the site has expired. Reload it to sign in to Cloudflare again. Your
  app session is separate and lasts 30 days.
- **Commands inside the container** (`npm run sync`, `npm run user:create`) don't go through HTTP, so Access doesn't affect them.

## Password guesses

Signing in is limited to 10 tries per username and 100 tries over all usernames in 15 minutes. After that the answer is `429`, with
the time to wait. A correct password clears the count for that username.

Behind Access the counts are kept per Cloudflare email, so nobody can lock out somebody else. Without Access everyone shares them:
anyone who can reach the server can block new sign-ins for up to 15 minutes at a time. People who are already signed in are not
affected. The counts are in memory, so a restart clears them.
