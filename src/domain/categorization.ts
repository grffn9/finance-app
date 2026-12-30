// Deterministic transaction categorization: which purchases count toward category spending, and
// which saved merchant/description rule files a synced purchase. Plain text matching only (no AI).

import { targetNameKey } from './spending.js';

/** Provider categories for money moving between the household's own accounts. */
export const TRANSFER_CATEGORIES: ReadonlySet<string> = new Set(['TRANSFER_IN', 'TRANSFER_OUT']);
/** Provider category for payments on a loan or card. */
export const DEBT_PAYMENT_CATEGORY = 'LOAN_PAYMENTS';

/** Why a transaction never counts toward a category's spending, or null when it can. */
export type SpendingExclusion = 'transfer' | 'debtPayment' | null;

/** Where a rule looks for its text: the merchant name, the bank description, or either. */
export const RULE_FIELDS = ['any', 'merchant', 'description'] as const;
export type RuleField = (typeof RULE_FIELDS)[number];

/** Who decided a transaction's category: the user by hand, or a saved rule during sync. */
export type CategorySource = 'user' | 'rule';

/** Provider categories a purchase is never matched to a target by name for (transfers and debt payments never count at all). */
const NEVER_MATCHED_BY_NAME: ReadonlySet<string> = new Set([...TRANSFER_CATEGORIES, DEBT_PAYMENT_CATEGORY, 'INCOME']);

/**
 * True when a purchase nobody has categorized counts toward its owner's target named `targetName`
 * because the bank's category has that name. A category cleared by hand stays cleared. Of several
 * targets with the name, only one counts it: the active one, else the oldest archived one.
 */
export const matchesTargetName = (
  tx: { category: string | null; categoryTargetId: string | null; categorySource: string | null },
  targetName: string,
): boolean =>
  tx.categoryTargetId === null && tx.categorySource === null && tx.category !== null && !NEVER_MATCHED_BY_NAME.has(tx.category) &&
  targetNameKey(tx.category) === targetNameKey(targetName);

interface TextFields {
  description: string;
  merchantName: string | null;
}

/** Case- and surrounding-whitespace-insensitive key for rule text and debt payment matches. */
export function matchKey(text: string): string {
  return text.trim().toLowerCase();
}

/**
 * True when `tx` is money out on `debtAccountId` itself: a purchase, fee or draw that raises what is
 * owed there, so never a payment toward it (it may still pay another debt, like a balance transfer).
 */
export const isOwnCharge = (tx: { amountCents: number; accountId: string | null }, debtAccountId: string): boolean =>
  tx.amountCents > 0 && tx.accountId === debtAccountId;

/** A stored debt link, with what decides whether it counts. */
export interface StoredDebtLink {
  linkedDebtAccountId: string | null;
  accountId: string | null;
  amountCents: number;
}

/**
 * The debt a stored link pays, or null. Read links through this: databases written before charges were
 * refused may link one to the card it is on, and that link counts for nothing (sync also clears it).
 */
export const paidDebtId = (tx: StoredDebtLink): string | null =>
  tx.linkedDebtAccountId !== null && !isOwnCharge(tx, tx.linkedDebtAccountId) ? tx.linkedDebtAccountId : null;

/**
 * Transfers (TRANSFER_IN / TRANSFER_OUT) and debt payments (linked to one of the owner's debts, or
 * LOAN_PAYMENTS, or a bank description that contains one of the owner's debt payment matches,
 * `ManualDebtTerms.paymentMatch`, lower-cased) move money rather than spend it, so they never count
 * toward a category.
 */
export function spendingExclusion(
  tx: TextFields & { category: string | null } & (StoredDebtLink | { linkedDebtAccountId?: null }),
  paymentMatches: readonly string[] = [],
): SpendingExclusion {
  if (tx.linkedDebtAccountId && paidDebtId(tx) !== null) return 'debtPayment';
  if (tx.category !== null && TRANSFER_CATEGORIES.has(tx.category)) return 'transfer';
  if (tx.category === DEBT_PAYMENT_CATEGORY) return 'debtPayment';
  const text = [tx.description, tx.merchantName ?? ''].map((s) => s.toLowerCase());
  if (paymentMatches.some((m) => m && text.some((s) => s.includes(m)))) return 'debtPayment';
  return null;
}

export interface RuleLike {
  id: string;
  field: string;
  patternKey: string;
  createdAt: Date | string;
}

/** True when `rule`'s text appears (case-insensitively) where the rule looks. */
export function ruleMatches(rule: Pick<RuleLike, 'field' | 'patternKey'>, tx: TextFields): boolean {
  if (!rule.patternKey) return false;
  const merchant = (tx.merchantName ?? '').toLowerCase();
  const description = tx.description.toLowerCase();
  if (rule.field === 'merchant') return merchant.includes(rule.patternKey);
  if (rule.field === 'description') return description.includes(rule.patternKey);
  return merchant.includes(rule.patternKey) || description.includes(rule.patternKey);
}

const createdMs = (r: RuleLike) => (typeof r.createdAt === 'string' ? Date.parse(r.createdAt) : r.createdAt.getTime());

/**
 * The rule that files `tx`, or null. Always the same answer for the same rules: the longest matching
 * text wins (it is the most specific), then the oldest rule, then the smallest id.
 */
export function pickRule<R extends RuleLike>(rules: readonly R[], tx: TextFields): R | null {
  let best: R | null = null;
  for (const rule of rules) {
    if (!ruleMatches(rule, tx)) continue;
    if (
      best === null ||
      rule.patternKey.length > best.patternKey.length ||
      (rule.patternKey.length === best.patternKey.length &&
        (createdMs(rule) < createdMs(best) || (createdMs(rule) === createdMs(best) && rule.id < best.id)))
    ) {
      best = rule;
    }
  }
  return best;
}

/**
 * A `*` with no merchant after it, and the rest of the line: the next word has a digit in it (a
 * reference code, "AMZN Mktp US*2K4AB1CD3") or there is none. A short number before another word is
 * read as a name ("TST* 5 GUYS").
 */
const STAR_CODE = /\s*\*[\s*]*(?:$|(?![\s*]|\d[^\s*]{0,2}\s+[a-z])[^\s*]*\d.*$)/i;

/**
 * A starting point for a rule's text from a bank description: drops store numbers and reference codes
 * at the end ("TRADER JOES #123" → "TRADER JOES") and keeps a merchant billed through a payment service
 * ("PAYPAL *NETFLIX"). What is left is still text from the description, so a rule or bill made from it
 * matches. The user can always change it.
 */
export function suggestRulePattern(tx: TextFields): string {
  if (tx.merchantName?.trim()) return tx.merchantName.trim();
  const cut = tx.description.replace(/\s*#.*$/, '').replace(STAR_CODE, '').replace(/(\s+[\w-]*\d[\w-]*)+$/, '').trim();
  return cut || tx.description.trim();
}

/** Checks the lines of a split against the transaction amount; returns an error message or null. */
export function splitError(transactionCents: number, lines: ReadonlyArray<{ amountCents: number }>): string | null {
  if (lines.length < 2) return 'A split needs at least two categories';
  if (transactionCents === 0) return "A $0.00 transaction can't be split";
  const sign = Math.sign(transactionCents);
  if (lines.some((l) => !Number.isInteger(l.amountCents) || l.amountCents === 0 || Math.sign(l.amountCents) !== sign)) {
    return 'Every split amount must be more than $0.00';
  }
  const total = lines.reduce((s, l) => s + l.amountCents, 0);
  if (total !== transactionCents) return 'The split amounts must add up to the transaction amount';
  return null;
}

/**
 * Split amounts scaled in proportion to a new total, adding up to it exactly (each is within a cent of
 * its share). Null when the split can't be kept: the total changed sign or is 0, or a line would be left with $0.00.
 */
export function scaleSplit(amounts: readonly number[], newTotalCents: number): number[] | null {
  const total = amounts.reduce((s, a) => s + a, 0);
  if (total === 0 || Math.sign(total) !== Math.sign(newTotalCents)) return null;
  // Rounding the running total, not each line, is what makes the lines add up.
  let before = 0;
  let running = 0;
  const scaled = amounts.map((a) => {
    running += a;
    const upTo = Math.round((running * newTotalCents) / total);
    const line = upTo - before;
    before = upTo;
    return line;
  });
  return scaled.some((a) => a === 0) ? null : scaled;
}
