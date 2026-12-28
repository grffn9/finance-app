import type { Db } from '../db.js';
import { type Scope, userViewer } from '../domain/ownership.js';
import { buildPayoffPlan, isPayoffStrategyId, type PayoffPlanView, type PayoffStrategyId } from '../domain/payoff.js';
import { localIsoDay } from '../domain/spending.js';
import { HttpError } from './connectionService.js';
import { type DebtService, countsInTotals } from './debtService.js';
import type { SpendingService } from './spendingService.js';

export interface PayoffSettings {
  userId: string;
  /** Null until the user activates a strategy. */
  activeStrategyId: PayoffStrategyId | null;
  extraOverrideCents: number | null;
}

/**
 * The Debt Payoff page. Each member's active strategy and extra override are theirs alone
 * (PayoffPlan); the plan is rebuilt from current balances, profile income, category targets and
 * minimums on every read, so a sync or a balance edit changes it without anyone re-entering anything.
 */
export class PayoffService {
  constructor(
    private readonly db: Db,
    private readonly debts: DebtService,
    private readonly spending: SpendingService,
  ) {}

  /**
   * `userId`'s plan over the debts they may see: their own (personal), or their own plus what other
   * members shared (household). Other members' private debts never appear, nor do cosigned debts
   * somebody else pays or debts in another currency.
   */
  async getPlan(userId: string, scope: Scope, today: Date = new Date()): Promise<PayoffPlanView> {
    await this.requireUser(userId);
    const [settings, debts, sources] = await Promise.all([
      this.db.payoffPlan.findUnique({ where: { userId } }),
      this.debts.listVisibleDebts(userViewer(userId), scope, today),
      this.spending.debtCapacity(userId, today),
    ]);
    return buildPayoffPlan({
      userId,
      scope,
      asOf: localIsoDay(today),
      debts: debts.filter(countsInTotals),
      sources,
      strategyId: settings?.activeStrategyId ?? null,
      overrideCents: settings?.extraOverrideCents ?? null,
    });
  }

  async getSettings(userId: string): Promise<PayoffSettings> {
    const row = await this.db.payoffPlan.findUnique({ where: { userId } });
    return toSettings(userId, row);
  }

  async activateStrategy(userId: string, strategyId: string): Promise<PayoffSettings> {
    if (!isPayoffStrategyId(strategyId)) throw new HttpError(400, `Unknown payoff strategy "${strategyId}"`);
    await this.requireUser(userId);
    const row = await this.db.payoffPlan.upsert({
      where: { userId },
      create: { userId, activeStrategyId: strategyId },
      update: { activeStrategyId: strategyId },
    });
    return toSettings(userId, row);
  }

  /** Sets the extra override in cents, or clears it (null) so the derived amount is used again. */
  async setExtraOverride(userId: string, extraOverrideCents: number | null): Promise<PayoffSettings> {
    await this.requireUser(userId);
    const row = await this.db.payoffPlan.upsert({
      where: { userId },
      create: { userId, extraOverrideCents },
      update: { extraOverrideCents },
    });
    return toSettings(userId, row);
  }

  private async requireUser(userId: string) {
    if (!(await this.db.user.findUnique({ where: { id: userId }, select: { id: true } }))) throw new HttpError(404, 'User not found');
  }
}

function toSettings(userId: string, row: { activeStrategyId: string | null; extraOverrideCents: number | null } | null): PayoffSettings {
  const id = row?.activeStrategyId ?? null;
  return { userId, activeStrategyId: id !== null && isPayoffStrategyId(id) ? id : null, extraOverrideCents: row?.extraOverrideCents ?? null };
}
