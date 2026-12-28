import { formatCents } from '../format';

/** What a debt's status badges need (a Debt or a payoff plan row fits). */
interface PaymentStatusOf {
  paidOff: boolean;
  paidThisCycle: boolean;
  paidThisCycleCents: number;
  minimumPaymentCents: number | null;
  currency?: string | null;
  cycleStart?: string | null;
  cycleEnd?: string | null;
}

/**
 * A debt's paid-off and paid-this-cycle badges, from the payments linked to it: "Paid off" once its
 * balance reached 0, "✓ Paid this cycle" once the payments in the current cycle reach the minimum, or
 * how much has been paid so far.
 */
export function DebtPaymentStatus({ debt }: { debt: PaymentStatusOf }) {
  const cycle = debt.cycleStart && debt.cycleEnd ? `Payment cycle ${debt.cycleStart} to ${debt.cycleEnd}` : undefined;
  return (
    <>
      {debt.paidOff && <span className="pill pill-ok">Paid off</span>}
      {debt.paidThisCycle ? (
        <span className="pill pill-ok" title={cycle}>✓ Paid this cycle</span>
      ) : (
        debt.paidThisCycleCents > 0 && (
          <span className="pill" title={cycle}>
            Paid {formatCents(debt.paidThisCycleCents, debt.currency)}
            {debt.minimumPaymentCents ? ` of ${formatCents(debt.minimumPaymentCents, debt.currency)}` : ''} this cycle
          </span>
        )
      )}
    </>
  );
}
