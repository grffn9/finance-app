# Household plan

One plan the whole household shares: what is safe to spend until payday, what to pay when a paycheck lands, and
whether paid-off cards are filling back up. It appears as **Our plan** on the dashboard and first on the phone home.
Types are in `src/domain/householdPlanTypes.ts`.

## Who sees it

- The first person to start the plan becomes an active member. Anyone else asks to join, and an active member approves.
- Everyone else gets only `membership` and `planExists` back, and `403` from every other plan route.
- The plan counts **shared** records of active members only (`isShared`, or through a shared bank), so every member
  sees the same figures. Nothing private is named or counted for anyone else. Each member is told how many of *their
  own* accounts are left out.
- The last active member may leave too. Nobody could then approve a newcomer, so the next person to join starts a new
  plan and the old settings, funds, bonuses and checkmarks are deleted. Nobody can remove another active member.
- Incomes are visible to active members and changed by their owner. Funds, bonuses, checkmarks and settings can be
  changed by any active member.

## Figures

**Paydays.** WEEKLY and BIWEEKLY step 7 or 14 days from the anchor, MONTHLY the anchor's day clamped to short months.
SEMI_MONTHLY pays on the anchor's day and 15 days from it (1st and 16th style), clamped; an anchor on the 15th or a
month's last day means the 15th and the last day. None after `endsOn`. An anchor still ahead is the first payday to
come, so a new job adds nothing before it, and one more than a pay cycle ahead isn't in the monthly income yet. The
current period runs from the latest payday of any income to the day before the next one.

**Safe to spend.** Project shared checking for 35 days, or to the next payday when that is later: add paychecks from
tomorrow on (today's may already be in the balance), subtract unpaid bills and debt minimums on their due dates (already
late or no due date = today), last period's card purchases not yet ticked, fund contributions and extra debt money not
ticked this period (today, then on each payday), and, from the next payday on, everyday targets at their daily rate.
Take the lowest day, then subtract the cushion, fund money that shared savings don't cover, and card purchases made this
period (pending ones too; refunds aren't taken off). Purchases from before the plan started are part of the balance it
starts from, so they are never asked for or taken off. Below 0 shows as 0 with `shortCents`.

- Checking is every shared deposit account whose subtype isn't savings, money market, cd, hsa or ebt, at the lower of its
  current and available balance (available can include an overdraft).
- Ticking an item doesn't raise the figure: its money comes off until every shared checking balance has been read after
  the tick (an account whose balance the bank left out keeps its old reading). A sync isn't a reading: Plaid hands out
  the balance it last read, usually a few times a day. What counts is when Plaid says it last read the bank, or a day
  before the sync when it doesn't say, so the figure can stay too low by that amount for some hours. Money taken out of
  a fund frees nothing until then either. A payment that clears after that reading is the one gap: the figure is too
  high by that amount until the bank shows it.

**Late payments.** A bill counts once for each due date missed since the plan started, and at most once from before it.
Ticking a late one also covers later periods. A debt due on a fixed day of the month moves to its next date by itself, so
the one before stays on the list until it is paid or ticked. A linked payment dated up to 3 days after an unpaid due date
is for that date, not the next one. A payment linked on both sides counts once, on the earlier date. After a part payment, the rest of the minimum is asked for.

**Which month a debt tick is for.** A tick covers every minimum due by the end of the pay period it was made in, because
that is what the list asked for: an early tick counts once the due date passes, a late one doesn't count for the next due
date, and one tick on an item for two months clears both. Only the period's first day is saved, so its end is worked out
from the paydays as they are set up now. After a change of paydays, a minimum ticked earlier can be asked for again, or
the next one can count as ticked.

**Payday list.** Bills and debt minimums due this period, late ones first; "Pay back new card purchases" for the
*previous* period's purchases; fund contributions, tax first; then extra to the target debt. Monthly amounts become
period amounts with `monthly * 12 * days / 365`. Bills and debts the bank data shows as paid are done and can't be
unticked. Ticking a fund item adds a fund entry in the same transaction; unticking removes it.

**Counted once.** A bill whose payments are linked to a shared debt, match its "Payments show in the bank as" text, or are
categorized `LOAN_PAYMENTS` and are about its minimum is that debt's payment, so it's left out of bills. It stays a bill
when the plan doesn't count that debt's minimum (not shared, no minimum entered, or somebody else pays it): otherwise the
payment would be counted nowhere. In the monthly picture, a bill whose latest payment is filed under a shared active
target is left out too.

**Monthly picture.** What was left over is money in, minus debt payments made from bank accounts, minus all spending,
cards included. Averages of actual money use shared deposit accounts and cards, over months the data covers from
their first day. A fund that has reached its target takes nothing more.

**Cosigned debts** (`DebtResponsibility`) that someone else pays are left out of totals, minimums, capacity and payoff
plans, and listed separately.

**Other currencies.** The plan is in US dollars. Shared accounts, debts and transactions in another currency are left out.
Unshared ones aren't counted among the accounts to share, and **Choose what to share** marks them "not in the plan".

**Card watch.** Every shared credit card against its balance snapshot at `startDate` (the last one on or before it,
else the first after), except cards somebody else pays. It warns when a card is more than $25 above that.

**Warnings.** Short this period; a card rising; no tax fund; a fund behind; an income ending within 18 months; debts
missing an APR or minimum; a bank that needs reconnecting; a shared account whose bank never sent a balance, or left it out
of the last sync. Plain sentences, no blame.

**What if.** Before and after for removing debts at a cash cost, ending an income, cutting spending, extra debt money
or a lump sum. `extraDebtMonthlyCents` is on top of the plan's own extra, and spending can't be cut by more than bills and
everyday targets add up to. A removed or paid-off debt's minimum becomes money left over. Nothing is saved. Payoff uses
`simulatePlan` (`src/domain/payoff.ts`), so a card's separate balances are charged their own APRs as on the Debt Payoff page.

The plan never moves money. It lists what to pay, and people pay it themselves.

## Routes

All follow the `userId` rule for `APP_API_KEY` in [api.md](api.md). Adding an income, fund, fund entry or bonus answers
`201`, other changes `200`.

| Route | Body | Result |
|---|---|---|
| `GET /api/household-plan` | | `HouseholdPlanResponse` |
| `POST /api/household-plan/join` | | Starts the plan or asks to join; `HouseholdPlanResponse` |
| `POST /api/household-plan/members/:userId/approve` | | `HouseholdPlanResponse` |
| `DELETE /api/household-plan/members/:userId` | | Leave, take back a request, or refuse a pending one; `204` |
| `PATCH /api/household-plan` | `cushionCents`, `extraDebtMonthlyCents`, `strategyId`, `startDate` | `HouseholdPlanResponse` |
| `POST /api/household-plan/incomes`, `PATCH`/`DELETE .../incomes/:id` | `label`, `netCents`, `payFrequency`, `anchorPayday`, `endsOn` | `HouseholdPlanResponse`; delete `204` |
| `POST /api/household-plan/funds`, `PATCH .../funds/:id` | `name`, `kind`, `targetCents`, `dueDate`, `monthlyCents`, `isArchived` | `HouseholdPlanResponse` |
| `POST /api/household-plan/funds/:id/entries` | `amountCents` (below 0 = taken out), `date`, `note` | `HouseholdPlanResponse` |
| `POST /api/household-plan/bonuses`, `PATCH`/`DELETE .../bonuses/:id` | `label`, `expectedNetCents`, `expectedOn`, `allocations` (sum at most the bonus) | `HouseholdPlanResponse`; delete `204` |
| `PUT /api/household-plan/payday-checks` | `periodStart`, `itemKey`, `done` | `HouseholdPlanResponse`; `409` for another period, or unticking what the bank shows as paid |
| `POST /api/household-plan/what-if` | `WhatIfInput` | `WhatIfResult` |
| `PUT /api/accounts/:id/responsibility` | `paidBy` (null = the owner pays) | the debt |
