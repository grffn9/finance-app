import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { databaseUrl, isPostgresUrl } from './lib/databaseUrl.js';

export type Db = PrismaClient;

type SqliteAdapter = Awaited<ReturnType<PrismaBetterSqlite3['connect']>>;
type AdapterFactory = Pick<PrismaBetterSqlite3, keyof PrismaBetterSqlite3>;

export function createDb(url: string | undefined = process.env.DATABASE_URL, { busyTimeoutMs = 5_000 } = {}): Db {
  const target = databaseUrl(url);
  const adapter = isPostgresUrl(target)
    ? new PrismaPg({ connectionString: target, connectionTimeoutMillis: 5_000 }, { schema: new URL(target).searchParams.get('schema') ?? undefined })
    : oneAtATime(
        // unixepoch-ms is how Prisma 6 stored dates. The default, text, would sort and filter wrongly next to existing rows.
        new PrismaBetterSqlite3({ url: target, timeout: busyTimeoutMs }, { timestampFormat: 'unixepoch-ms' }),
      );
  // SQLite transactions wait for each other, so give them longer than the default 2 seconds to start.
  return new PrismaClient({ adapter, transactionOptions: { maxWait: 5_000 } });
}

/**
 * The SQLite adapter has one connection for everything. By itself it lets a query that isn't part of an open
 * transaction run inside it: the write reports success, then disappears if that transaction is rolled back.
 * Here such a query waits until the transaction has ended.
 *
 * So code inside a `$transaction` callback must use the `tx` it is given. Awaiting the outer client there would
 * wait for itself until the transaction times out.
 */
function oneAtATime(factory: PrismaBetterSqlite3): AdapterFactory {
  return {
    provider: factory.provider,
    adapterName: factory.adapterName,
    connect: async () => serialize(await factory.connect()),
    connectToShadowDb: () => factory.connectToShadowDb(),
  };
}

function serialize(inner: SqliteAdapter): SqliteAdapter {
  let last: Promise<void> = Promise.resolve();
  /** Waits for everyone who asked earlier. Call the result to let the next one in. */
  const lock = async () => {
    const earlier = last;
    let release!: () => void;
    last = new Promise((r) => (release = r));
    await earlier;
    return release;
  };
  const alone = async <T>(run: () => Promise<T>): Promise<T> => {
    const release = await lock();
    try {
      return await run();
    } finally {
      release();
    }
  };

  return {
    provider: inner.provider,
    adapterName: inner.adapterName,
    queryRaw: (query) => alone(() => inner.queryRaw(query)),
    executeRaw: (query) => alone(() => inner.executeRaw(query)),
    executeScript: (script) => alone(() => inner.executeScript(script)),
    dispose: () => inner.dispose(),
    async startTransaction(isolationLevel) {
      const release = await lock();
      let tx: Awaited<ReturnType<SqliteAdapter['startTransaction']>>;
      try {
        tx = await inner.startTransaction(isolationLevel);
      } catch (err) {
        release();
        throw err;
      }
      const { commit, rollback } = tx;
      tx.commit = () => commit.call(tx).finally(release);
      tx.rollback = async () => {
        // After a failed COMMIT Prisma calls this without having sent a ROLLBACK, which would leave the transaction
        // open for whoever is next. In every other case there is nothing left to roll back, and this fails harmlessly.
        await Promise.resolve()
          .then(() => tx.executeRaw({ sql: 'ROLLBACK', args: [], argTypes: [] }))
          .catch(() => {});
        await rollback.call(tx).finally(release);
      };
      return tx;
    },
  };
}
