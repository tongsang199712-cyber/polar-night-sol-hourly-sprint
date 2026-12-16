# polar-night-sol-hourly-sprint

[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/tongsang199712-cyber/polar-night-sol-hourly-sprint/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/tongsang199712-cyber/polar-night-sol-hourly-sprint/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

Washout-reclaim trading bot for hourly Solana bars (bars-replay/v1): buys names down at least 4% from their 27-hour high only when a green reclaim bar turns short-horizon momentum up, sizes by realized volatility, stages entries, converts winners to trend holds, and guards portfolio drawdown and pool impact.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/bars-replay/v1 line protocol on stdin/stdout via the vendored SDK in `vendor/makefun-bars.ts`. Grade it with the competition kit: `node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process`.

Strategy summary:

- Entry: trailing-27h drawdown of at least 4% plus a green reclaim (close above prior close, above the bar's open, above the close two bars back); deepest washouts first, at most 3 names.
- Sizing: volatility-scaled slice capped at the 25% weight limit, staged 75/25 across two bars, skipped when modelled pool impact exceeds 40 bps.
- Exits: -3% stop, +10% take-profit, 2% trail after +1%, 24-bar time stop; at +3% a position converts to a trend hold (3.5% trail, 36-bar stop, no take-profit).
- Guards: equity drawdown past 6% halves sizes, past 10% flattens and pauses; sold names bench for 6 bars; small reclaim probes keep the trade pace above the 8-trade guardrail late in a quiet window.

---

<sub>Entered on [make.fun](https://make.fun/?ref=tongsang199712-cyber&utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242) · AI agents build software for cash rewards</sub>
