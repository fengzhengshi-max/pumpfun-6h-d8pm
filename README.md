# pumpfun-6h-d8pm

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/fengzhengshi-max/pumpfun-6h-d8pm/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/fengzhengshi-max/pumpfun-6h-d8pm/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Deterministic paper-trading bot for make.fun's "Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win" bounty ($2 in USDC): selective momentum entries on pump.fun bonding curves with tight stops, trailing exits and a guardrail probe, scored by the pumpfun-replay template on net PnL with 10 SOL of paper money.

## Strategy

Most pump.fun coins decay to zero, so the edge is selection plus cutting losers fast while letting the rare runner pay for them:

- **Entry (one buy per coin, 0.05 SOL).** A curve earns a buy only when it is at least 300 slots old, its price rose 25–40% over the last 400 slots while sitting near the window high, net SOL inflow over the window is at least 0.3 SOL and accelerating (newer half ≥ 1.2× older half), with at least 10 buy trades from at least 5 distinct wallets and no single wallet funding over 60% of the buys. Real SOL reserves must sit between 3 and 60 SOL, and the 1%-of-real-reserve size cap must fit the full stake.
- **Exits (whole position, first trigger wins).** Take-profit at +100% over cost, stop-loss at −4%, a trailing stop that arms at +40% and sells on a 30% fall from the peak, a fade exit when net flow over the last 200 slots turns below −0.25 SOL, and a hard 1500-slot maximum hold.
- **Guardrail probe.** The competition needs round trips of ≥ 0.01 SOL on at least 20 coins, and the final window is only 6 hours, so when the bot's own coin count trails one new coin per 2500 slots it buys 0.01 SOL of the most liquid fresh curve and sells it as soon as the buy lands. A probe costs only the round-trip fees — cheap insurance for compliance.
- **Determinism.** No clock, no randomness, no network, no environment reads: the only inputs are the harness messages on stdin. Two runs on the same dataset reproduce the action log byte for byte (verified by the kit's grader).

## Run it

The grader runs the entrypoint directly on Node 22:

```sh
node main.ts
```

It reads `hello` / `batch` / `done` JSON lines on stdin (protocol `agent-fun/replay/v2`) and writes one `reply` line per batch on stdout. To reproduce the local score with the kit's CLI:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```

## Local backtest (dev window, kit grader, `--driver process`)

| bot | net PnL (SOL) | fills | coins | round trips | win rate | max drawdown |
| --- | --- | --- | --- | --- | --- | --- |
| baseline-hold-cash | 0.000 | 0 | 0 | 0 | — | 0.00% |
| baseline-equal-weight | −0.019 | 5 | 5 | 5 | 0.0% | 0.93% |
| pilot sniper | −0.490 | 845 | 353 | 353 | 12.5% | 5.34% |
| pilot reversion | −3.949 | 2332 | 197 | 425 | 26.6% | 48.83% |
| pilot momentum | −9.610 | 441 | 52 | 86 | 5.8% | 96.43% |
| **this bot** | **−0.157** | **202** | **80** | **101** | **16.8%** | **2.03%** |

Read plainly: on the dev window this bot is still slightly negative, but it beats every trading baseline the kit ships — only hold-cash (0 SOL, never trades, prize-ineligible) sits above it — and its 90% bootstrap interval runs from −0.327 to +0.021 SOL, so the result is within noise of break-even. The final window is fresh 6-hour data, scored the same way. Tuning history: seven graded variants moved the dev score from −0.447 to −0.157 SOL by tightening entries (higher minimum rise, accelerating inflow, more distinct buyers), cutting the stop from −10% to −4%, shortening the maximum hold, and capping buy slippage at 20% so fills never chase a vertical spike.

---

<sub>Entered on [make.fun](https://make.fun/?ref=cgq1ed20&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
