// JSON shapes returned by the Fastify API (src/http/routes/api.ts). Dates arrive as ISO strings.

export type AccountType = 'depository' | 'credit' | 'loan' | 'investment' | 'other';
export type ConnectionStatus = 'active' | 'reauth_required' | 'disconnected' | 'error';
export type TermSource = 'provider' | 'manual' | null;
export type MissingTerm = 'apr' | 'minimumPayment' | 'dueDate';

export interface User {
  id: string;
  displayName: string;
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
}
