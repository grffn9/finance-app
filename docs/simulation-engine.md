# Simulation engine

How the simulation is built. The requirements it was built from are in [simulation-spec.md](simulation-spec.md), and "spec section" below refers to that file.

## Strategies
The simulation compares the seven strategies in spec section 2 (minimums only, avalanche, snowball, emergency fund first, match first, invest the spread, hybrid). They're defined as templates in `src/simulation/strategies.ts`: each is a list of steps that monthly leftover money flows through, plus optional overrides of the household's strategy settings. To try another strategy, add one entry to `STRATEGY_TEMPLATES`; to rank debts another way, add one entry to `DEBT_ORDERS`. Both are checked when the module loads, and new strategies show up on the Simulation page, in each run's stored inputs and in its results on their own.

## What a run does
**Simulate** runs every strategy against the same Monte Carlo paths (market returns, job losses, bonus outcomes, correlated as the form sets), month by month to the later earner's retirement. The Simulation page then shows (spec section 4), all in today's dollars:
- **Scorecard:** median and 10th–90th percentile of each metric, best per row marked, plus a score from the goal weights. Interest is after tax; retirement readiness is 4% of after-tax savings a year plus Social Security, against today's spending.
- **Charts:** total debt, net worth (one strategy's 10th–90th percentile range shaded), cash buffer (danger line at 1 month), required payments as steps, and the estimated credit score, over time; trade-off plots of interest against missed payments and retirement savings against the debt-free month.
- **Sensitivity:** the scorecard again with one input changed at a time (bonus at 0×, 1× and the top multiplier; returns 2 points either side of the mean; the highest-paid earner out of work from month 1, or no random job losses; planned borrowing a year earlier or later), each over the same seeded runs (at most 200) and compared with the base over those runs. Bonus dependency puts each metric with no bonus next to the target bonus, and small charts show total debt for each bonus outcome.
- **Month by month:** one strategy replayed along the expected path or any Monte Carlo run (redrawn from the seed), with each debt, pay, cash, savings, credit and events, downloadable as CSV.

| File | What's in it |
|---|---|
| `src/simulation/engine.ts` | The monthly loop (spec section 3) for one strategy along one path, and `simulate` / `simulateAsync` over many runs |
| `src/simulation/debts.ts` | Balances split by APR, promo and deferred interest, minimum rules, penalty APR |
| `src/simulation/credit.ts` | The estimated credit score: rules of thumb (`CREDIT_RULES`) that move the lowest score entered with card utilization, late payments, new loans and payoffs; score bands; planned-loan rates from the rate table |
| `src/simulation/random.ts` | Seeded random paths, and the deterministic path the tests check against hand-worked numbers |
| `src/simulation/tax.ts`, `taxTables.ts` | Federal brackets, payroll tax and plan limits as versioned yearly data (2026; later years indexed by inflation). State tax is one flat rate from the form. |
| `src/simulation/scorecard.ts` | Per-path metrics, percentiles, winners, the weighted score, and the notes on what this version leaves out |
| `src/simulation/interestDeduction.ts` | Each year's income tax for the April true-up, with the student-loan and mortgage interest deductions, and interest after tax month by month |
| `src/simulation/sensitivity.ts` | The sensitivity variants: which inputs change and how |
| `src/simulation/vesting.ts` | Employer-match vesting: the share vested after so many months at a job, cliff or graded |

Planned loans are priced from the rate table at the score band in their month; for the months set before one, leftover money first pays cards under 10% utilization and nothing is refinanced. Under the "when worth it" policy, a refinance offer takes cards and unsecured loans above its APR (not mortgages, secured loans or federal student loans), highest first and only as much as the household can repay from those debts' minimums plus that month's leftover, into one loan with the fee added, when the interest it saves over its term clears the minimum.

A simulation is capped at 10,000 runs and 1.5 million run-months (runs × months to retirement, about two minutes of work); the sensitivity runs after it add up to nine variants × 200 runs (about a minute and a half more at the longest horizon). The charts' bands over time come from at most 1,000 of the runs, evenly spaced. Flexibility is scored by the month required payments first fall to 36% of take-home pay. When the household doesn't file jointly, each earner's federal tax is worked out on their own return. Withholding is a flat twelfth of the annual tax on each month's pay (bonuses and severance at the supplemental rate); each April the year before is settled in whole dollars, interest deductions included, so the tax they save reaches cash. A first year the horizon only partly covers is taxed at its full-year pace, except bonuses and severance, which count once. A refund follows the strategy's refund rule; an amount owed comes out of April's take-home pay, then the shortfall order.

Each January after the first simulated month, salary and the target bonus grow by the earner's annual raise, and Social Security grows by the inflation setting, the same rate that puts results in today's dollars. So a benefit entered in today's dollars, as ssa.gov quotes it, keeps its value up to and after the claiming age. Spending grows by its own expense inflation setting.

Employer match vests by the schedule on the form: cliff (nothing until the vesting period ends) or graded (an equal share each full year), counting service from the month the job started. Unvested match sits in the Traditional balance and grows with it, but can't be borrowed or withdrawn; a job loss or a contract's end forfeits it, even with no time out of work, and the next job starts service over, and retiring at 65 or later vests it all (`src/simulation/vesting.ts`). Only match paid in during the simulation is tracked: the Traditional balance entered counts as vested.

A card answered "Paid in full every month" (or whose last statement the bank shows paid in full, unless the form says otherwise) isn't revolving debt. New purchases are already in monthly spending, so only the balance it starts with is paid: once, in the first month, interest-free, before any strategy step. It comes from that month's leftover, then cash and taxable investments; nothing is borrowed or taken from a 401(k) for it beyond the card's ordinary minimum. Whatever is left is carried at the card's APR and tried again each month. Such a card isn't counted in the payoff metrics.

Not modelled yet: variable-rate paths, income-driven student-loan plans, and the year-end match true-up. The form also collects answers the engine doesn't read yet: disability benefit and waiting period, health out-of-pocket maximum, dependents, prepayment penalty, oldest account age and number of accounts. A run in progress is lost if the server stops; the next start marks it failed. Replaying a path uses today's engine, so a run saved before an engine change may replay differently from what its scorecard summarized.
