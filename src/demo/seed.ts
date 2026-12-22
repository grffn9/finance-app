import type { Db } from '../db.js';
import { API_KEY_VIEWER, userViewer } from '../domain/ownership.js';
import { MANUAL_PROVIDER } from '../domain/types.js';
import { hashPassword } from '../lib/password.js';
import { simulationFormId } from '../services/simulationService.js';
import { buildDemoForm, buildDemoRows, DEMO_ID_PREFIX } from './build.js';
import { buildDemoPlan } from './plan.js';

export { DEMO_ID_PREFIX };

/** prisma/demo.db (relative paths resolve against prisma/schema.prisma). Kept apart from dev.db, which holds real bank data. */
export const DEMO_DATABASE_URL = 'file:./demo.db';

/** The demo people log in as `alex` or `sam` with this password (Alex is the admin). Made-up data in a throwaway database. */
export const DEMO_PASSWORD = 'demo-password';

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
  constructor(reason: string) {
    super(`Not a demo database: ${reason}`);
  }
}

type Tx = Parameters<Parameters<Db['$transaction']>[0]>[0];

/**
 * Throws unless everything the reseed would delete is demo data: no users the demo didn't create,
 * and no bank logins linked to the demo users through the app (deleting one would drop its access
 * token without revoking the Item at Plaid).
 */
async function assertOnlyDemoData(tx: Tx) {
  const outsiders = await tx.user.findMany({ where: { NOT: { id: { startsWith: DEMO_ID_PREFIX } } }, select: { displayName: true } });
  if (outsiders.length) {
    throw new NotADemoDatabaseError(`it holds ${outsiders.map((u) => `"${u.displayName}"`).join(', ')}. Seed into prisma/demo.db instead.`);
  }
  // Debts added by hand through dev:demo have no bank to revoke, so they go with the demo users.
  const linked = await tx.connection.findMany({
    where: { NOT: { id: { startsWith: DEMO_ID_PREFIX } }, provider: { not: MANUAL_PROVIDER } },
    select: { institutionName: true },
  });
  if (linked.length) {
    throw new NotADemoDatabaseError(
      `the demo household has a real bank connection (${linked.map((c) => c.institutionName).join(', ')}). ` +
        'Remove it in the app first so Plaid revokes it, then seed again.',
    );
  }
}

/**
 * Replaces the demo household in `db`. Refuses to touch a database holding anything it didn't
 * create, so it can never mix with or delete real bank data. The check runs in the same
 * transaction as the deletes, so nothing can slip in between them.
 */
export async function seedDemo(db: Db, opts: SeedOptions = {}): Promise<SeedSummary> {
  const today = opts.today ?? new Date();
  const rows = buildDemoRows(today);
  const form = opts.blankForm ? null : buildDemoForm(rows, today);
  const plan = buildDemoPlan(rows, today);
  const passwordHash = await hashPassword(DEMO_PASSWORD);
  rows.users = rows.users.map((u, i) => ({ ...u, username: u.id!.slice(DEMO_ID_PREFIX.length), passwordHash, isAdmin: i === 0 }));
  await db.$transaction(
    async (tx) => {
      await assertOnlyDemoData(tx);
      // Everything below a user cascades. Forms and runs aren't tied to a user row, so they go too.
      await tx.user.deleteMany({ where: { id: { startsWith: DEMO_ID_PREFIX } } });
      await tx.simulationRun.deleteMany();
      await tx.simulationForm.deleteMany();
      // The household plan's own rows aren't tied to a user either.
      await tx.householdPlan.deleteMany();
      await tx.planFund.deleteMany();
      await tx.planBonus.deleteMany();

      await tx.user.createMany({ data: rows.users });
      await tx.connection.createMany({ data: rows.connections });
      await tx.account.createMany({ data: rows.accounts });
      await tx.debtProfile.createMany({ data: rows.debtProfiles });
      await tx.manualDebtTerms.createMany({ data: rows.manualTerms });
      await tx.balanceSnapshot.createMany({ data: rows.snapshots });
      await tx.transaction.createMany({ data: rows.transactions });
      await tx.householdPlan.create({ data: plan.plan });
      await tx.planMember.createMany({ data: plan.members });
      await tx.planIncome.createMany({ data: plan.incomes });
      await tx.planFund.createMany({ data: plan.funds });
      await tx.planFundEntry.createMany({ data: plan.entries });
      await tx.planBonus.createMany({ data: plan.bonuses });
      await tx.recurringSeries.createMany({ data: plan.bills });
      await tx.categoryTarget.createMany({ data: plan.targets });
      // The same answers for APP_API_KEY ("household") and each demo member's own form: the demo shares
      // everything, so each member sees the whole household.
      if (form) {
        const formJson = JSON.stringify(form);
        await tx.simulationForm.createMany({ data: [API_KEY_VIEWER, ...rows.users.map((u) => userViewer(u.id!))].map((v) => ({ id: simulationFormId(v), formJson })) });
      }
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
