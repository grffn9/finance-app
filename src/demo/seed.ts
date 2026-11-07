import type { Db } from '../db.js';
import { buildDemoForm, buildDemoRows, DEMO_ID_PREFIX } from './build.js';

export { DEMO_ID_PREFIX };

/** prisma/demo.db (relative paths resolve against prisma/schema.prisma). Kept apart from dev.db, which holds real bank data. */
export const DEMO_DATABASE_URL = 'file:./demo.db';

export interface SeedOptions {
  /** The day the bank data is dated back from. Defaults to now. */
  today?: Date;
  /** Seed bank data only, leaving the simulation form unsaved, as a household would start. */
  blankForm?: boolean;
}

export interface SeedSummary {
  users: number;
  connections: number;
  accounts: number;
  transactions: number;
  formSaved: boolean;
}

export class NotADemoDatabaseError extends Error {
  constructor(names: string[]) {
    super(`Not a demo database: it holds ${names.map((n) => `"${n}"`).join(', ')}. Seed into prisma/demo.db instead.`);
  }
}

/**
 * Replaces the demo household in `db`. Refuses to touch a database holding any user it didn't
 * create, so it can never mix with or delete real bank data.
 */
export async function seedDemo(db: Db, opts: SeedOptions = {}): Promise<SeedSummary> {
  const outsiders = await db.user.findMany({ where: { NOT: { id: { startsWith: DEMO_ID_PREFIX } } }, select: { displayName: true } });
  if (outsiders.length) throw new NotADemoDatabaseError(outsiders.map((u) => u.displayName));

  const today = opts.today ?? new Date();
  const rows = buildDemoRows(today);
  const form = opts.blankForm ? null : buildDemoForm(rows, today);
  await db.$transaction(
    async (tx) => {
      // Everything below a user cascades. The form and runs are household-wide, so they go too.
      await tx.user.deleteMany({ where: { id: { startsWith: DEMO_ID_PREFIX } } });
      await tx.simulationRun.deleteMany();
      await tx.simulationForm.deleteMany();

      await tx.user.createMany({ data: rows.users });
      await tx.connection.createMany({ data: rows.connections });
      await tx.account.createMany({ data: rows.accounts });
      await tx.debtProfile.createMany({ data: rows.debtProfiles });
      await tx.manualDebtTerms.createMany({ data: rows.manualTerms });
      await tx.balanceSnapshot.createMany({ data: rows.snapshots });
      await tx.transaction.createMany({ data: rows.transactions });
      if (form) await tx.simulationForm.create({ data: { id: 'household', formJson: JSON.stringify(form) } });
    },
    { timeout: 60_000 },
  );

  return {
    users: rows.users.length,
    connections: rows.connections.length,
    accounts: rows.accounts.length,
    transactions: rows.transactions.length,
    formSaved: form !== null,
  };
}
