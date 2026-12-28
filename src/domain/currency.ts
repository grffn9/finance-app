// Which money goes into US dollar totals. Nothing is converted: an amount in another currency is listed with
// its currency and left out of every total. Pure, with no server imports, so the web app uses the same rule.

const USD = 'USD';

/** Whether a balance or transaction is in US dollars. One with no currency (an older server or row) is. */
export const isUsd = ({ currency }: { currency?: string | null }): boolean => (currency ?? USD) === USD;

/** The same rule as a Prisma filter for accounts and transactions, whose `currency` column is never null. */
export const usdOnly = { currency: USD } as const;
