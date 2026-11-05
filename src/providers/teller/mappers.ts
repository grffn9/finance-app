import type { AccountType, NormalizedAccount, NormalizedTransaction } from '../../domain/types.js';
import { toCents, toCentsOrNull } from '../../lib/money.js';
import type { TellerAccount, TellerBalances, TellerTransaction } from './client.js';

/**
 * ⚠ SIGN CONVENTIONS — verify against a real Capital One card in Teller `development`.
 *
 * Teller's docs only say amounts are "signed". We assume bank-statement convention:
 * negative = money leaving the account holder (purchase / withdrawal), positive = money
 * in (deposit / card payment). Our canonical convention is the opposite (positive =
 * outflow, like Plaid), so we negate. For credit cards we assume `ledger` is the amount
 * owed as a positive number.
 *
 * If a sandbox/dev pull shows purchases as negative after normalization, flip
 * TELLER_AMOUNT_SIGN[type]. Tests in test/teller.mappers.test.ts pin the current choice.
 */
export const TELLER_AMOUNT_SIGN: Record<TellerAccount['type'], 1 | -1> = {
  depository: -1,
  credit: -1,
};

export function mapTellerAccountType(type: TellerAccount['type']): AccountType {
  return type === 'credit' ? 'credit' : 'depository';
}

export function mapTellerAccount(a: TellerAccount, balances: TellerBalances | null): NormalizedAccount {
  const type = mapTellerAccountType(a.type);
  return {
    externalId: a.id,
    name: a.name,
    officialName: null,
    mask: a.last_four,
    type,
    subtype: a.subtype ?? null,
    currency: a.currency || 'USD',
    isClosed: a.status === 'closed',
    currentBalanceCents: toCentsOrNull(balances?.ledger),
    availableBalanceCents: toCentsOrNull(balances?.available),
    // Teller doesn't expose a credit limit directly. For cards, ledger + available
    // approximates it, but we'd rather show nothing than a wrong number.
    creditLimitCents: null,
    supportsTransactions: a.links.transactions != null,
  };
}

export function mapTellerTransaction(t: TellerTransaction, accountType: TellerAccount['type']): NormalizedTransaction {
  return {
    externalId: t.id,
    accountExternalId: t.account_id,
    amountCents: TELLER_AMOUNT_SIGN[accountType] * toCents(t.amount) || 0,
    currency: 'USD',
    date: t.date,
    description: t.description,
    merchantName: t.details?.counterparty?.name ?? null,
    category: t.details?.category ?? null,
    pending: t.status === 'pending',
  };
}
