// JSON shapes returned by the Fastify API (src/http/routes/api.ts). Dates arrive as ISO strings.

export type AccountType = 'depository' | 'credit' | 'loan' | 'investment' | 'other';
export type ConnectionStatus = 'active' | 'reauth_required' | 'disconnected' | 'error';
export type TermSource = 'provider' | 'manual' | null;
export type MissingTerm = 'apr' | 'minimumPayment' | 'dueDate';

export interface User {
  id: string;
  displayName: string;
}

/** Who is signed in. */
export interface SessionUser {
  id: string;
  displayName: string;
  username: string | null;
  isAdmin: boolean;
}

/** A person on the member list, as the admin sees them. */
export interface Member extends SessionUser {
  createdAt: string;
}

export interface NewMember {
  username: string;
  password: string;
  displayName?: string;
  isAdmin?: boolean;
}

export interface AppConfig {
  plaid: { environment: string } | null;
}

export interface Account {
  id: string;
  name: string;
  mask: string | null;
  type: AccountType;
  subtype: string | null;
  isClosed: boolean;
  currentBalanceCents: number | null;
  availableBalanceCents: number | null;
  creditLimitCents: number | null;
  balanceAsOf: string | null;
}

export interface Connection {
  id: string;
  provider: string;
  institutionName: string;
  status: ConnectionStatus;
  statusReason: string | null;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
  accounts: Account[];
}

export interface Debt {
  accountId: string;
  connectionId: string;
  institutionName: string;
  connectionStatus: string;
  name: string;
  mask: string | null;
  type: AccountType;
  balanceOwedCents: number | null;
  creditLimitCents: number | null;
  balanceAsOf: string | null;
  aprBps: number | null;
  aprSource: TermSource;
  minimumPaymentCents: number | null;
  minimumPaymentSource: TermSource;
  nextPaymentDueDate: string | null;
  dueDateSource: TermSource;
  /** The user's recurring due day as entered; `nextPaymentDueDate` may clamp it (31 → 30). */
  manualPaymentDueDay: number | null;
  lastStatementBalanceCents: number | null;
  isOverdue: boolean | null;
  /** Added by hand rather than reported by a bank: its balance is typed in, and it can be deleted. */
  isManual: boolean;
  /** Text in the bank description of payments on this debt; matching transactions aren't counted as spending. */
  paymentMatch: string | null;
  missing: MissingTerm[];
}

export interface DebtsResponse {
  totalOwedCents: number;
  debts: Debt[];
}

/** Manual debt terms. `null` clears a manual value so the bank's value (if any) shows again. */
export interface DebtTermsInput {
  aprBps: number | null;
  minimumPaymentCents: number | null;
  paymentDueDay: number | null;
  /** Optional so existing callers can leave it out; null clears it. */
  paymentMatch?: string | null;
}

/** The largest amount in cents the server stores on an account or its terms (a 32-bit Int: about $21.4M). */
export const MAX_STORED_CENTS = 2_147_483_647;

/** Provider "manual": the one login per user that holds debts added by hand. */
export const MANUAL_PROVIDER = 'manual';

/** A debt no bank reports, added by hand. `subtype` is the kind of debt (credit card, auto, other, …). */
export interface ManualDebtInput extends DebtTermsInput {
  name: string;
  type: 'loan' | 'credit';
  subtype: string;
  balanceCents: number;
  creditLimitCents?: number | null;
}

export interface ManualDebtChanges {
  name?: string;
  balanceCents?: number;
  creditLimitCents?: number | null;
}
