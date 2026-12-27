import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { Db } from '../db.js';
import {
  matchKey,
  pickRule,
  RULE_FIELDS,
  type RuleField,
  scaleSplit,
  spendingExclusion,
  splitError,
} from '../domain/categorization.js';
import type { Viewer } from '../domain/ownership.js';
import { HttpError } from './connectionService.js';
import type { RecordsService, TransactionView } from './recordsService.js';

/** The app's client, or the client inside an interactive transaction (sync writes through one). */
type DbLike = Db | Prisma.TransactionClient;

const MAX_STORED_CENTS = 2_147_483_647;
const id = z.string().min(1).max(64);
/** Prisma's error code for a unique index violation. */
const isDuplicate = (err: unknown) => (err as { code?: string } | null)?.code === 'P2002';

export const ruleCreateSchema = z.object({
  pattern: z.string().trim().min(1, 'Enter the text to look for').max(80),
  field: z.enum(RULE_FIELDS).default('any'),
  categoryTargetId: id,
});
export type RuleCreateInput = z.input<typeof ruleCreateSchema>;

export const ruleUpdateSchema = z.object({
  pattern: z.string().trim().min(1, 'Enter the text to look for').max(80).optional(),
  field: z.enum(RULE_FIELDS).optional(),
  categoryTargetId: id.optional(),
});
export type RuleUpdateInput = z.infer<typeof ruleUpdateSchema>;

const splitLine = z.object({
  categoryTargetId: id,
  amountCents: z.number().int().min(-MAX_STORED_CENTS).max(MAX_STORED_CENTS),
});

/**
 * Either one category for the whole amount (`categoryTargetId`, or null to clear it), or a split
 * across two or more categories whose amounts add up to the transaction's amount.
 */
export const categorizationSchema = z
  .object({
    categoryTargetId: id.nullable().optional(),
    splits: z.array(splitLine).min(2, 'A split needs at least two categories').max(20).optional(),
  })
  .refine((b) => (b.categoryTargetId === undefined) !== (b.splits === undefined), 'Send either categoryTargetId or splits');
export type CategorizationInput = z.infer<typeof categorizationSchema>;

export interface CategorizationRuleView {
  id: string;
  userId: string;
  field: RuleField;
  pattern: string;
  categoryTargetId: string;
  categoryTargetName: string;
  createdAt: string;
  updatedAt: string;
}

const ruleInclude = { categoryTarget: { select: { name: true } } } as const;
type RuleRow = Prisma.CategorizationRuleGetPayload<{ include: typeof ruleInclude }>;

function toRuleView({ categoryTarget, patternKey: _key, ...r }: RuleRow): CategorizationRuleView {
  return {
    ...r,
    field: r.field as RuleField,
    categoryTargetName: categoryTarget.name,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

const duplicateRule = (pattern: string) => new HttpError(409, `You already have a rule for "${pattern.trim()}"`);

/**
 * Each owner's debt payment matches (`ManualDebtTerms.paymentMatch` on their open debts, private ones
 * included), lower-cased. A purchase whose description contains one is a debt payment.
 */
export async function debtPaymentMatches(db: DbLike, ownerIds: readonly string[]): Promise<Map<string, string[]>> {
  const byOwner = new Map<string, string[]>();
  if (ownerIds.length === 0) return byOwner;
  const ids = [...ownerIds];
  const rows = await db.manualDebtTerms.findMany({
    where: {
      paymentMatch: { not: null },
      account: { isClosed: false, OR: [{ userId: { in: ids } }, { userId: null, connection: { userId: { in: ids } } }] },
    },
    select: { paymentMatch: true, account: { select: { userId: true, connection: { select: { userId: true } } } } },
  });
  for (const r of rows) {
    const m = matchKey(r.paymentMatch ?? '');
    const ownerId = r.account.userId ?? r.account.connection.userId;
    if (m) byOwner.set(ownerId, [...(byOwner.get(ownerId) ?? []), m]);
  }
  return byOwner;
}

/** One of `userId`'s active targets, or a 404 (not theirs / doesn't exist) or 400 (archived). */
export async function ownActiveTarget(db: DbLike, userId: string, targetId: string): Promise<{ id: string; name: string }> {
  const target = await db.categoryTarget.findUnique({ where: { id: targetId }, select: { id: true, userId: true, name: true, isArchived: true } });
  if (!target || target.userId !== userId) throw new HttpError(404, 'Category target not found');
  if (target.isArchived) throw new HttpError(400, 'That category target is archived; restore it first');
  return { id: target.id, name: target.name };
}

export interface AutoCategory {
  ruleId: string;
  categoryTargetId: string;
}

/**
 * Loads `userId`'s rules (those filing into an active target) and returns the function sync uses to
 * file each incoming transaction: the matching rule's category, or null. Transfers and debt payments
 * are never filed. Deterministic text matching only.
 */
export async function loadAutoCategorizer(
  db: DbLike,
  userId: string,
): Promise<(tx: { description: string; merchantName: string | null; category: string | null }) => AutoCategory | null> {
  const rules = await db.categorizationRule.findMany({
    where: { userId, categoryTarget: { isArchived: false } },
    select: { id: true, field: true, patternKey: true, createdAt: true, categoryTargetId: true },
  });
  if (rules.length === 0) return () => null;
  const matches = (await debtPaymentMatches(db, [userId])).get(userId) ?? [];
  return (tx) => {
    if (spendingExclusion(tx, matches) !== null) return null;
    const rule = pickRule(rules, tx);
    return rule ? { ruleId: rule.id, categoryTargetId: rule.categoryTargetId } : null;
  };
}

/**
 * Keeps a split adding up when the bank changes its transaction's amount: every line is scaled in
 * proportion. A split that can't be scaled (see `scaleSplit`) is cleared, and the transaction counts
 * as never categorized, so rules may file it again. Does nothing to a transaction without a split.
 */
export async function changeSplitAmount(tx: Prisma.TransactionClient, transactionId: string, amountCents: number): Promise<void> {
  const lines = await tx.transactionSplit.findMany({
    where: { transactionId },
    orderBy: [{ position: 'asc' }, { id: 'asc' }],
    select: { id: true, amountCents: true },
  });
  if (lines.length === 0) return;
  const scaled = scaleSplit(lines.map((l) => l.amountCents), amountCents);
  if (!scaled) {
    await tx.transactionSplit.deleteMany({ where: { transactionId } });
    await tx.transaction.update({ where: { id: transactionId }, data: { categorySource: null } });
    return;
  }
  for (const [i, line] of lines.entries()) {
    await tx.transactionSplit.update({ where: { id: line.id }, data: { amountCents: scaled[i]! } });
  }
}

/**
 * Categorizing transactions by hand (one category or a split) and each member's saved
 * merchant/description rules. Rules are private to their owner; only the owner of a transaction
 * categorizes it, and only into their own targets.
 */
export class CategorizationService {
  constructor(
    private readonly db: Db,
    private readonly records: RecordsService,
  ) {}

  /** The owner of a rule `viewer` may change, or a 404: rules are never visible to anyone else. */
  private async authorizeRule(viewer: Viewer, ruleId: string, claimedUserId?: string): Promise<string> {
    const rule = await this.db.categorizationRule.findUnique({ where: { id: ruleId }, select: { userId: true } });
    const allowed =
      rule !== null &&
      (viewer.kind === 'apiKey' ? claimedUserId === undefined || claimedUserId === rule.userId : viewer.userId === rule.userId);
    if (!allowed) throw new HttpError(404, 'Rule not found');
    if (viewer.kind === 'user' && claimedUserId !== undefined && claimedUserId !== viewer.userId) {
      throw new HttpError(403, 'You can only change your own records');
    }
    return rule.userId;
  }

  /** The viewer's own rules (APP_API_KEY: everyone's, or `ownerId`'s). Never another member's. */
  async listRules(viewer: Viewer, ownerId?: string): Promise<CategorizationRuleView[]> {
    if (viewer.kind === 'user' && ownerId !== undefined && ownerId !== viewer.userId) {
      throw new HttpError(403, 'Categorization rules are private to their owner');
    }
    const userId = viewer.kind === 'user' ? viewer.userId : ownerId;
    const rows = await this.db.categorizationRule.findMany({
      where: userId === undefined ? {} : { userId },
      include: ruleInclude,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(toRuleView);
  }

  async createRule(userId: string, input: RuleCreateInput): Promise<CategorizationRuleView> {
    const parsed = ruleCreateSchema.parse(input);
    if (!(await this.db.user.findUnique({ where: { id: userId }, select: { id: true } }))) throw new HttpError(404, 'User not found');
    await ownActiveTarget(this.db, userId, parsed.categoryTargetId);
    try {
      const row = await this.db.categorizationRule.create({
        data: { userId, field: parsed.field, pattern: parsed.pattern, patternKey: matchKey(parsed.pattern), categoryTargetId: parsed.categoryTargetId },
        include: ruleInclude,
      });
      return toRuleView(row);
    } catch (err) {
      if (isDuplicate(err)) throw duplicateRule(parsed.pattern);
      throw err;
    }
  }

  async updateRule(viewer: Viewer, ruleId: string, changes: RuleUpdateInput, claimedUserId?: string): Promise<CategorizationRuleView> {
    const ownerId = await this.authorizeRule(viewer, ruleId, claimedUserId);
    if (changes.categoryTargetId !== undefined) await ownActiveTarget(this.db, ownerId, changes.categoryTargetId);
    const { pattern, ...rest } = changes;
    try {
      const row = await this.db.categorizationRule.update({
        where: { id: ruleId },
        data: { ...rest, ...(pattern === undefined ? {} : { pattern, patternKey: matchKey(pattern) }) },
        include: ruleInclude,
      });
      return toRuleView(row);
    } catch (err) {
      if (isDuplicate(err)) throw duplicateRule(pattern ?? '');
      throw err;
    }
  }

  /** Deletes a rule. Transactions it already filed keep their category. */
  async deleteRule(viewer: Viewer, ruleId: string, claimedUserId?: string): Promise<void> {
    await this.authorizeRule(viewer, ruleId, claimedUserId);
    await this.db.categorizationRule.deleteMany({ where: { id: ruleId } });
  }

  /**
   * Files a transaction (synced or manual) under one of its owner's categories, splits it across
   * several, or clears its category. Only the owner may; transfers and debt payments are refused
   * because they never count toward a category. A rule never overrides this choice later.
   */
  async categorize(viewer: Viewer, transactionId: string, input: CategorizationInput, claimedUserId?: string): Promise<TransactionView> {
    const ownerId = await this.records.authorize(viewer, 'transaction', transactionId, 'modify', claimedUserId);
    const tx = await this.db.transaction.findUniqueOrThrow({
      where: { id: transactionId },
      select: { accountId: true, amountCents: true, category: true, description: true, merchantName: true, linkedDebtAccountId: true },
    });
    const matches = (await debtPaymentMatches(this.db, [ownerId])).get(ownerId) ?? [];
    const excluded = spendingExclusion(tx, matches);
    if (excluded === 'transfer') throw new HttpError(400, "Transfers between accounts don't count toward a category");
    if (excluded === 'debtPayment') throw new HttpError(400, "Debt payments don't count toward a category");

    const splits = input.splits ?? [];
    if (input.splits) {
      const error = splitError(tx.amountCents, splits);
      if (error) throw new HttpError(400, error);
      if (new Set(splits.map((s) => s.categoryTargetId)).size !== splits.length) throw new HttpError(400, 'Use each category only once in a split');
      for (const s of splits) await ownActiveTarget(this.db, ownerId, s.categoryTargetId);
    } else if (input.categoryTargetId) {
      await ownActiveTarget(this.db, ownerId, input.categoryTargetId);
    }

    await this.db.$transaction([
      this.db.transactionSplit.deleteMany({ where: { transactionId } }),
      this.db.transaction.update({
        where: { id: transactionId },
        data: { userId: ownerId, categoryTargetId: input.splits ? null : (input.categoryTargetId ?? null), categorySource: 'user', categoryRuleId: null },
      }),
      ...(splits.length > 0
        ? [this.db.transactionSplit.createMany({ data: splits.map((s, position) => ({ transactionId, categoryTargetId: s.categoryTargetId, amountCents: s.amountCents, position })) })]
        : []),
    ]);
    const [view] = await this.records.listTransactions(viewer, { transactionId, limit: 1 });
    if (!view) throw new HttpError(404, 'Transaction not found');
    return view;
  }
}
