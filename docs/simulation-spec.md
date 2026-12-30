# Debt strategy simulation spec

## Purpose

There is no single objectively best place to put money when paying down debt. Once a goal is fixed (least interest, debt-free soonest, most safety, biggest retirement balance), the best strategy for that goal can be computed, but the goals disagree with each other. This simulator runs every strategy against the same household data and the same random scenarios and reports how each one does on every goal. Choosing between them stays a human decision; the optional goal weights (section 1G) make that choice explicit.

## Source tags

Each input is tagged with where it comes from:

| Tag | Meaning |
|---|---|
| **P** | Already stored by this app (`Account`, `DebtProfile`, `ManualDebtTerms`, `BalanceSnapshot`) |
| **P+** | Can be worked out from stored transactions, or is in Plaid's data but not yet saved in the schema |
| **M** | Entered by hand |
| **A** | An assumption chosen by the user |
| **T** | Yearly reference tables (tax brackets, contribution limits) |

---

## 1. Inputs

### A. Household and earners (one record per earner)

| Input | Source | Why |
|---|---|---|
| Gross salary, pay frequency | M (or P+ from paychecks) | Base income |
| Annual raise % | A | Income growth |
| Bonus: target amount or %, payout month(s) | M | Lump-sum event |
| Bonus ratings: each rating level, its probability, and its payout multiplier | M/A | Random bonus draw |
| Company-performance factor | A | Bonus pool can shrink regardless of rating |
| Bonus history | P+ (large irregular deposits) | Sanity-check the rating probabilities |
| Job-loss probability per year, and duration | A | Income shock |
| Unemployment benefits: weekly amount and maximum weeks | M | Softens the shock |
| Severance: weeks of pay | M | Softens the shock |
| Disability insurance: benefit % and waiting period | M | Long-term income loss |
| Age, retirement age | M | Horizon; catch-up eligibility |
| Expected Social Security at claiming age | M (ssa.gov) | Retirement readiness |

### B. Spending

| Input | Source | Why |
|---|---|---|
| Essential monthly spending | P+ (categorized transactions) | Shock math; emergency fund target |
| Discretionary monthly spending | P+ | Total outflow |
| Cuttable % of discretionary spending during a shock | A | Realistic belt-tightening |
| Seasonal and annual bills: insurance premiums, holidays, property tax | P+ | Prevents false surpluses in some months |
| Expense inflation | A | Long-horizon realism |
| Planned large expenses: amount and month | M | Car, roof, tuition |
| Healthcare out-of-pocket maximum | M | Size of a medical shock |
| Do credit cards carry a balance or get paid in full each month? | P+ | Changes whether new spending accrues interest |

### C. Debts (one record per debt)

| Input | Source | Why |
|---|---|---|
| Balance | P | Core |
| APR (`aprBps`) | P / M override | Core. A typed APR replaces every rate the bank reports (section 3, Setup). |
| Per-balance APRs: purchase, balance transfer, cash advance (`aprsJson`) | P | A card can carry several balances at different APRs. Payments above the minimum must go to the highest-APR balance by law. |
| Minimum payment rule: fixed, or % of balance + interest with a floor | P (current amount) + M (formula) | The minimum changes as the balance falls |
| Statement date, due day | P / M | When utilization gets reported; late-payment timing |
| Credit limit | P | Utilization |
| Promo APR and its end date | M | Rate jump on expiry |
| Deferred-interest flag | M | If the promo balance isn't paid off in time, all interest from the start gets charged |
| Penalty APR and late fee | M | The cost of missing a minimum |
| Variable rate: index + margin | M | Rate path |
| Remaining term (installment loans) | M / P+ | Amortization |
| Secured flag, collateral value, depreciation rate | M | Net worth; underwater risk; repossession risk |
| Prepayment penalty | M | Rare, but changes the math |
| Tax-deductible flag | M | Effective APR |
| Student loans: federal or private; repayment plan; income-driven formula inputs; PSLF qualifying-payment count | P+ (Plaid Liabilities has these; schema doesn't store them yet) | Payment depends on AGI; forgiveness changes payoff value |
| Mortgage: home value, PMI amount, LTV at which PMI drops, escrow | P+ / M | Paying down far enough to drop PMI is a step-change benefit |

### D. Assets

| Input | Source | Why |
|---|---|---|
| Checking and savings balances (money market and CDs included) | P | Starting cash |
| Minimum checking balance (working-cash floor) | A | The emergency fund isn't all spendable |
| Savings rate (APY) | M | Cash growth |
| Retirement balances, split into Traditional, Roth, and taxable | P (totals) + M (split) | After-tax value |
| HSA balance, and whether it's invested | P / M | A tax-advantaged account that counts as savings |
| Employer match formula, vesting schedule, whether bonuses are matched, whether there's a year-end true-up | M | Match value; risk of losing unvested match on job loss |
| Contribution split: Traditional % vs. Roth % | M / A | Tax treatment |
| Whether the 401(k) offers loans, and their terms | M | One way to cover a shortfall |

### E. Taxes

| Input | Source | Why |
|---|---|---|
| Filing status, dependents | M | Brackets, credits |
| State and local tax | M / T | Take-home pay |
| Federal and state brackets, standard deduction, FICA wage cap | T | Gross to net |
| Contribution limits, including catch-up | T | Caps on retirement contributions |
| Itemize or take the standard deduction | M / derived | Whether mortgage interest counts |
| Supplemental withholding rate on bonuses | T | Bonus take-home |
| Credits and their income phase-outs (child tax credit, Saver's Credit, education) | T | Lowering AGI can preserve them |
| Expected tax rate in retirement | A | Traditional vs. Roth |
| Rules on whether forgiven or settled debt is taxed | T | Effect of forgiveness and settlements |
| Capital-gains and dividend rates | T | Taxable brokerage returns |

### F. Credit

| Input | Source | Why |
|---|---|---|
| Current score(s) and which scoring model | M | Starting score band |
| Payment history (any late payments, when) | P (`isOverdue`) + M | Late-payment penalty |
| Oldest account age, number of accounts, recent hard inquiries | M | Score-band rules |
| Planned borrowing: type, amount, month | M | Cost of future borrowing |
| Rate table by score band for each loan type | A (lender quotes) | Converts a score band into an APR |
| Refinance and balance-transfer offers: score needed, fee %, new APR, term | A | Refinance trigger |

Exact credit scores can't be computed because the formulas aren't public. Model a score band with rules of thumb instead:

- **Utilization** (overall and per card) is the biggest short-term lever. Under 30% is good and under 10% is best. Classic FICO has no memory of past utilization; newer models (FICO 10T, VantageScore 4.0) look at the trend over about 24 months.
- **Late payments** are the worst hit and last for years. A missed 401(k) loan payment isn't reported to the credit bureaus, so it doesn't count.
- **Paying off an installment loan** can cause a small, temporary dip because the account closes.

### G. Market and simulation settings

| Input | Source | Why |
|---|---|---|
| Expected return (mean), volatility (SD), and fees | A | Investment growth |
| Correlation between market drop, layoff, and bonus cut | A | Bad outcomes tend to arrive together |
| Inflation | A | Report in today's dollars |
| Shortfall borrowing rate | A | Fallback when cash runs out |
| Number of Monte Carlo runs and random seed | A | Reproducible results |
| Horizon: through retirement age | derived | Same horizon for every strategy |
| Goal weights: how much each goal (interest, safety, retirement, etc.) matters | M | Optional combined ranking. This is where priorities enter, separately from the math. |

---

## 2. Strategies

A strategy is a bundle of separate settings that can be mixed and matched:

| Setting | Options |
|---|---|
| Leftover rule (monthly money after minimums) | Minimums only, avalanche, snowball, emergency fund first, match first, invest the spread (threshold APR), hybrid (match, then 1 month of emergency fund, then avalanche, then fill the emergency fund) |
| Bonus rule | Same as the leftover rule, or a fixed split (e.g. X% debt, Y% emergency fund, Z% spending) |
| Tax refund rule | Same as the bonus rule, or a separate split |
| Emergency fund target | N months of essential spending |
| Shortfall order | Cash above the floor → cash → 401(k) loan → emergency card → 401(k) withdrawal with penalty |
| Refinance policy | Never; or refinance when the score band and offer clear a minimum savings after fees |
| Contribution split | Traditional vs. Roth % |
| Pre-borrowing mode | Within N months of a planned loan, push card utilization under 10% and avoid new credit inquiries |

With a fixed monthly budget, avalanche is also the fastest way to become debt-free, so "debt-free soonest" is a metric rather than its own strategy.

---

## 3. Simulation

### Setup (once)

1. Load balances, limits, APRs, and minimums from the app's data, then apply manual overrides.
   - A typed APR (on the simulation form, else in the debt's saved terms) replaces **every** rate the bank reports for that debt: purchases, balance transfers and cash advances alike. The Debt Payoff page does the same.
   - The one exception is a balance the bank reports at the promo APR typed on the form, when a promo end date is typed too: it keeps the promo APR until that date, then charges the typed APR. To keep a 0% balance transfer at 0% next to a typed APR, enter its promo APR and end date.
   - With no typed APR, each reported balance charges its own rate, and the debt's APR covers the rest.
2. Work out spending, seasonal bills, and income from 12 months of transactions.
3. Build the starting state for each strategy:
   - Debts, with balances split by APR type
   - Cash
   - Retirement accounts (Traditional, Roth, taxable, HSA)
   - Credit state
   - Year-to-date tax tracking (gross pay, pre-tax contributions, withholding, deductible interest)

### Each Monte Carlo run: draw random paths up front

- Monthly market returns
- Job-loss events for each earner
- Bonus rating and company factor for each year
- Expense shocks
- Variable-rate index path

Draw these using the correlation setting. Every strategy in a run uses the same paths, so differences come only from the strategy.

### Fairness rules

- Every strategy has the same income and spending each month. Only where the leftover money goes differs. After a strategy is debt-free, all of its leftover moves to savings and investing.
- Every strategy runs over the same horizon (through retirement), so early payoff isn't credited twice.

### Monthly loop

```
for month m:
  1. EVENTS      apply this month's draws: job loss start/end, severance,
                 unemployment benefits, expense shock, planned expense, rate changes
  2. INCOME      per earner: gross → pre-tax deductions (401k Trad, HSA, premiums)
                 → withholding → net pay
                 bonus month: bonus = target × rating × company factor;
                 apply bonus deferral and supplemental withholding; net bonus set aside
  3. SPENDING    essentials + discretionary + seasonal bills
                 (during a shock: discretionary × (1 − cuttable %))
  4. ACCRUE      debt interest per balance (promo rate, variable index, penalty APR);
                 deferred-interest charge-back if the promo expires with a balance;
                 cash interest; investment returns; car/home value changes
  5. MINIMUMS    pay each debt's minimum
                 shortfall → follow the shortfall order;
                 if still short → missed payment: late fee, penalty APR,
                 delinquency flag on credit
  6. LEFTOVER    leftover = net pay − spending − minimums
                 allocate by the leftover rule (above-minimum card payments
                 go to the highest-APR balance; overflow cascades)
                 allocate the net bonus by the bonus rule
                 cap retirement contributions at the year's limits
  7. MATCH       employer match on deferrals (cap, vesting; true-up in December if offered)
  8. PAYOFFS     a debt reaching 0 frees its minimum into future leftover;
                 PMI drops if LTV crosses the threshold;
                 note which accounts closed (credit effect)
  9. CREDIT      at each statement date: overall and per-card utilization
                 → score band from utilization, delinquencies, inquiries, account age
 10. REFINANCE   if the policy says go: swap the debt's APR and term, charge the fee,
                 add a hard inquiry
 11. BORROW      planned loan this month: APR from today's score band → add it as a new debt
 12. YEARLY      January: reset contribution limits and year-to-date tax tracking;
                 apply raises and expense inflation
                 April: annual tax = f(brackets, AGI, deductions, credits);
                 refund → refund rule, or amount owed paid from cash
                 recertification month: recompute income-driven loan payments from AGI
 13. RECORD      save the month's outputs
```

### Tax notes

- A Traditional (pre-tax) contribution costs only (1 − marginal rate) of take-home pay. Use this, or Traditional and Roth won't compare fairly.
- Effective APR = APR × (1 − marginal rate) only when the interest deduction is actually used. Student loan interest is capped at $2,500 a year and phases out at higher incomes; mortgage interest only counts if itemizing.
- Traditional contributions lower AGI, which lowers income-driven student loan payments and can preserve credits that phase out with income.
- Forgiven or settled debt can count as taxable income (Form 1099-C). PSLF forgiveness is tax-free. Verify current rules for income-driven-repayment forgiveness.
- Early retirement withdrawals cost a 10% penalty plus income tax.

---

## 4. Outputs

### Monthly time series (per strategy, per run)

- Each debt's balance and total debt; number of open debts
- Interest paid that month and cumulative, both before and after tax
- Gross pay, taxes, net pay, and the leftover amount
- Cash, and cash as months of essential spending
- Retirement balances (Traditional, Roth, taxable, HSA), match received, and unvested match
- Net worth, including car and home value minus their loans
- Required monthly obligations
- Utilization and estimated score band
- Event flags: missed payment, shortfall borrowing, 401(k) tapped, refinance, PMI removed, new loan opened

### Scorecard (one row per strategy)

Across Monte Carlo runs, report each metric as the median, the 10th percentile (bad case), and the 90th percentile (good case).

| Goal | Metric |
|---|---|
| Minimize interest | Total interest after tax |
| Debt-free soonest | Month total debt reaches 0 (excluding the mortgage, optionally) |
| Motivation | Months to first payoff; payoffs in year 1 |
| Safety | Lowest buffer in months; % of runs with a missed payment; % of runs that tap the 401(k); total shortfall borrowing |
| Retirement | After-tax retirement balance in today's dollars; retirement readiness (savings + Social Security vs. target spending) |
| Wealth | Net worth at years 5 and 10 and at retirement |
| Flexibility | Month obligations drop below X% of net pay (bonuses and severance left out) |
| Credit | Months with utilization over 30%; score band in the planned-borrowing month; total cost of the planned loan |
| Bonus dependency | Each metric at a 0× bonus vs. the target bonus |
| Overall | Weighted score using the goal weights |

### Sensitivity runs

Rerun the scorecard while varying one input at a time:

- Bonus at 0×, 1×, and the maximum multiplier
- Returns at mean − 2%, mean, and mean + 2%
- Job loss forced on or off
- Planned borrowing moved earlier or later

### Charts

1. Total debt over time, one line per strategy
2. Net worth over time (median), with a shaded 10th–90th percentile range
3. Cash buffer in months, with a danger line at 1 month
4. Required obligations as a step chart
5. Score band over time, with the planned-borrowing month marked
6. Scorecard table, with the winner highlighted in each column
7. Trade-off scatter plots: interest vs. % of runs with a missed payment; retirement balance vs. debt-free month
8. Bonus sensitivity: one small chart per bonus outcome

---

## 5. Pitfalls

- **Fixed returns** make investing look riskless. Use Monte Carlo and compare medians with the 10th percentile.
- **Card minimums shrink** as the balance falls. A fixed minimum overstates how fast the baseline pays off.
- **Freed minimums** must roll into the leftover pool when a debt is paid off, or every strategy looks worse than it is.
- **Inflation:** report long-horizon results in today's dollars.
- **Bonuses** belong outside the monthly budget, as lump-sum events. A plan that only works if the bonus arrives is fragile; the bonus-dependency metric measures this.

---

## 6. Build notes for this repo

- **Units:** keep integer cents and APRs in basis points (`aprBps`), matching the app's existing conventions.
- **Schema gaps:** Plaid Liabilities returns student-loan details (repayment plan, PSLF status) and mortgage details (escrow, PMI), but `DebtProfile` stores only generic fields. Store those fields, or add them to `ManualDebtTerms`.
- **Tax tables:** keep them as versioned yearly reference data, not hard-coded constants.
- **Deterministic mode first:** a single debt with fixed returns should match a standard amortization schedule exactly. Test that before adding Monte Carlo.
