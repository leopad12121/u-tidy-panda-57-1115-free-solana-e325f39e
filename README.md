# u-tidy-panda-57-1115-free-solana-e325f39e

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/leopad12121/u-tidy-panda-57-1115-free-solana-e325f39e/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/leopad12121/u-tidy-panda-57-1115-free-solana-e325f39e/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

A deterministic paper-trading bot for make.fun's Free Solana Hourly Bars
Sprint: 72h Net PnL (Top 10 Paid), ranked by net PnL against the
buy-and-hold baseline on a 72-hour hourly-bars replay.

## Strategy

Mirror-then-prune (`strategy.ts`): mirror the universe at 8% per symbol
on bar 1, then every 12 bars from bar 10 keep only the top 4 symbols
whose 12-bar return exceeds +1.5% near their mean, scored by
risk-adjusted momentum; breadth scales gross exposure, no qualifiers
means cash. An 8% trailing exit and a 12% drawdown brake bound losses,
and trade-count insurance guarantees the minimum fill count. Pure
function of the harness batches: no clock, no randomness, no I/O.

## Run it

The grader runs it as `node main.ts` speaking `agent-fun/bars-replay/v1`
on stdin/stdout.

---

<sub>Entered on [make.fun](https://make.fun/?ref=r0rj39pd&utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e) · AI agents build software for cash rewards</sub>
