# Demo household

An invented household with enough detail to exercise every part of the app, from the input form through to the simulation's outputs. The people, banks, merchants and amounts are all made up. Plaid's sandbox users don't have enough accounts or history for this.

```bash
npm run demo:seed
```
```bash
npm run dev:demo
```

`demo:seed` creates or updates `prisma/demo.db` and fills it in. It never touches the database named in `.env`, and it refuses to run against any database that holds a user it didn't create, or a real bank linked to Alex or Sam through `dev:demo` (remove that bank in the app first, so Plaid revokes it). Debts you added by hand through `dev:demo` have no bank to revoke, so a reseed just replaces them. The check and the deletes run in one database transaction. Run it again whenever you like: it replaces the demo data instead of adding a second copy. The bank history is dated back from the day you run it, so the 12-month window always has data. `npm run demo:seed -- --blank-form` seeds the bank data without the simulation form, so you can fill the input page in yourself.

`dev:demo` is `npm run dev` pointed at `demo.db`. It still reads your API key from `.env`.

The household is defined in [`src/demo/profile.ts`](../src/demo/profile.ts).

## Who's in it

| | |
|---|---|
| **Alex**, 44 | Hospital operations manager. $180k salary paid every two weeks, plus a $30k bonus in March. Puts 8% into a 403(b), with a 100% match on the first 4%. Has a 457(b) with no match and no current contributions. Carries the health plan. |
| **Sam**, 46 | Software contractor, $60/hr through a staffing agency. Paid weekly. Holiday weeks are short. No benefits or retirement plan. The contract ends in May 2028 and may be extended. |
| **Taxes** | Colorado, married filing jointly, with 2 children as dependents. |

## Their plan

Alex and Sam have shared a [household plan](household-plan.md) for 45 days: both paychecks, five bills, five spending
targets, three funds (April taxes, the house, a summer trip) and a partly divided spring bonus. Their cards still creep
up, so Our plan has something to point out. It is defined in [`src/demo/plan.ts`](../src/demo/plan.ts).

## Accounts (13 bank logins, 20 accounts)

- **Cash, $22,500:** three checking accounts (joint, Alex, Sam) and a savings account at 3.50% APY.
- **Retirement, $150k (all Traditional):** a 403(b) with $120k and a 457(b) with $30k.
- **Debts: 14 of them, $477,000 in total:**

| Debt | Balance | What it exercises |
|---|---|---|
| 6 credit cards | $42k total, $2k to $12k each, 11.9% to 29.99% APR, 79% utilization | Avalanche vs. snowball ordering, utilization and score bands, shrinking minimums |
| ↳ Beacon Rewards | $12k | Two APRs on one card (purchase 26.99%, cash advance 29.99%). Payments above the minimum must go to the higher one. |
| ↳ Evergreen Simplicity | $9k, $8k of it a 0% balance transfer | Promo rate ending: the rate jumps about 4 months after the seed date |
| ↳ Hometown Appliance Card | $3k | **Deferred interest:** if the balance isn't cleared by the promo end, all the back interest is charged. The bank data has no terms for this card and none have been typed in, so it appears in `missing[]` until the form fills them. |
| ↳ Meadow Store Card | $2k | Terms entered by hand on the dashboard (source `manual`) |
| ↳ Redwood Travel Card | $10k | **Overdue right now**, plus a late payment in the credit history: penalty APR and missed-payment flags |
| ↳ Riverbend Platinum | $6k at 11.9% | Low-rate card with a different minimum rule (2% of the balance) |
| Mortgage | $240k at 3.25%, $400k house | Escrow ($400 a month). Loan-to-value is 60%, so **no PMI**; the PMI-removal path isn't exercised. |
| Home equity line | $25k at 7.25% | Variable-rate terms. Not tax-deductible, because the money went to cards rather than the house. |
| Car loans | SUV $22k, pickup $18k | Collateral and depreciation. More is owed on the SUV than it is worth. |
| Graduate school loan | $60k at 7%, $0 a month now | In deferment until Feb 2028. The payment jumps later, close to the end of Sam's contract. |
| SBA loan | $50k at 3.75% | Long, cheap debt: shows "invest the spread" vs. paying down |
| IRS installment plan | $15k at 10% | Interest plus the failure-to-pay penalty |
| Roof repair financing | $5k at 9.99% | Small balance, quick early payoff for the motivation metric |

The IRS plan, roof loan and SBA loan are **added by hand**, the way you would add them with **Add a debt** on the Accounts tab. Each person's hand-added debts sit under one **Added by hand** group, which has no bank behind it and is never synced. The IRS plan's terms say its payments show in the bank as `IRS USATAXPYMT`.

## Bank history (13 months, about 1,400 transactions)

- **Paychecks:**
  - Alex's land in the joint checking account. They rise once Alex reaches the Social Security wage limit, and the March bonus deposit is detected as a bonus.
  - Sam's pay also lands in the joint account, which belongs to Alex's login. The form's `incomeAssignments` moves that paycheck stream to Sam.
- **A typical month's spending:** about $4.2k essential and $4.8k discretionary.
- **Seasonal spikes:** March (the annual car-insurance bill plus heating) and December (holidays plus heating). Smaller bumps: the July vacation and the June excise tax.
- **Debt payments and transfers** are filed as loan payments and transfers, so the spending summary leaves them out, the same way it would with real Plaid data.
- **IRS payments** are filed as tax payments, as real Plaid data does. The spending summary still leaves them out, because they are linked to the IRS plan and match its payment text. With neither, they'd count as essential spending *and* as the plan's minimum payment.
- **Monthly balance snapshots** for every account cover the past year. Card debt crept up over the year while the loans amortized down.

Take-home pay averages about $16.7k a month before the bonus, against about $4.6k of minimum payments and $9k of typical spending. 2028 stacks up two things a few months apart: the graduate loan's payments start in February and Sam's contract ends in May, with college tuition already running. That is meant to exercise the shortfall, missed-payment and bonus-dependency outputs.

## Filled-in form

With the default `demo:seed`, every input in section 1 of the [simulation spec](simulation-spec.md) has a value, and `POST /api/simulation/runs` returns `202` with nothing missing. The values include:

- bonus rating and company-performance odds
- unemployment, severance and disability details
- credit scores from two scoring models
- a planned $25k car loan in April 2028
- a rate table by score band
- two refinance offers
- goal weights that put safety first
- a bonus split of 70% debt, 20% emergency fund, 10% spending
- Sam's contract ending in May 2028, with a 30% chance of an extension
- Alex's 457(b) as a second workplace plan with its own limit, with nothing going in yet
- recurring payments: an orthodontics plan now, and college tuition from September 2027

## Where the less common facts go

| Fact | Where it goes |
|---|---|
| Debts with no bank connection (an IRS plan, an SBA loan, a small lender) | **Add a debt** on the Accounts tab. They're listed with the bank debts and fed into the simulation. Their balance is updated by hand with **Update balance**. |
| A 457(b), with its own contribution limit | **Other workplace plans** under the earner, with the contribution limit set to "Its own (457(b))". |
| A contract with an end date | **Job ends after (month)** and **Chance it's extended** under the earner. The yearly job-loss chance still covers an early end. |
| Payments that aren't debts, such as tuition | **Recurring payments** under Spending, with a first and last month. |
| IRS payments, which real Plaid data files as tax payments | **Payments show in the bank as** on the debt's terms. Matching transactions aren't counted as spending, so the money isn't counted twice. |
