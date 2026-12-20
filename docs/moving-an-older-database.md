# Moving an older database

For a database from before the app had logins, or any other database you want to move to a new server.
At start the app adds the tables and columns that are missing and keeps the rows. A person from before
logins has no username yet, so the last step gives them one.

**Keep the same `TOKEN_ENCRYPTION_KEY`.** It decrypts the stored bank tokens. With a different key
every bank must be linked again. Copy the key itself over a private channel, never through the repo.

1. **Stop the app**, on the old machine and on the new one. Copying a database while it is in use can
   damage the copy.
2. **Copy the database file together with any file next to it that has the same name plus `-wal` or
   `-journal`.** Those hold changes that are not in the main file yet. If you rename the database, rename
   them the same way (`dev.db-wal` becomes `finance.db-wal`). Keep the originals until you have checked
   the result.
3. **On the new machine**, put the old `TOKEN_ENCRYPTION_KEY` in `.env` and leave `ADMIN_USERNAME` and
   `ADMIN_PASSWORD` empty for now. Otherwise the app creates a second, empty person with that username.
4. **Put the files in place and start the app.**
   - With Docker Compose, put the copied files in a folder called `old`, named `finance.db` and so on.
     The first command moves a database that is already there into a `before` folder on the same volume.
     The second copies yours in, owned by the user the app runs as.
     ```bash
     docker compose run --rm app sh -c "mkdir -p /data/before && if [ -e /data/finance.db ]; then mv /data/finance.db* /data/before/; fi"
     docker compose run --rm -v "${PWD}/old:/old:ro" app sh -c "cp /old/finance.db* /data/"
     docker compose up -d --wait
     ```
   - Without Docker, point `DATABASE_URL` at the copy, then run `npm run db:push` and `npm run dev`.

   If the schema update says it would lose data, stop there and don't force it.
5. **Give the person a login.** The command asks for the password twice and doesn't show it.
   ```bash
   docker compose exec app npm run user:login -- --username alex --admin   # with Docker Compose
   npm run user:login -- --username alex --admin                           # without
   ```
   Add `--person "Display Name"` (or an id) when the database has more than one person. Leave out
   `--admin` for someone who shouldn't add other members.
6. **Sign in** and check the accounts, then sync. The next sync continues where the last one stopped.

Simulations saved before logins existed belong to nobody, so they don't show up for the person who signs in.

## Resetting a forgotten password

The same command sets a new password for someone who already has a login. It ends all their sessions, and
keeps their username and admin rights when you leave those options out:

```bash
npm run user:login -- --person "Alex"
```

A script can set the `NEW_USER_PASSWORD` environment variable instead of typing. With Docker Compose, pass it
on with `docker compose exec -e NEW_USER_PASSWORD app npm run user:login -- --person "Alex"`.
