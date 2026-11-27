# Pump.fun Sharpe Sprint — snap-back dip bot

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Liamabukcubung22/pumpfun-sharpe-sprint-bot/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Liamabukcubung22/pumpfun-sharpe-sprint-bot/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A paper-trading bot for the [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) competition on [make.fun](https://make.fun). It trades 10 SOL of paper money on a 6-hour replay of pump.fun bonding-curve activity, following the `pumpfun-replay/v2` protocol. Ranking is by **hourly Sharpe ratio**, not raw PnL; placement needs net PnL > 0 after all fees, ≥ 20 distinct mints with round trips ≥ 0.01 SOL, max 5 open positions, max drawdown 50%.

## Strategy: snap-back after a fast dump

Measured on the dev window (2–3 Nov 2026, 1222 coins) with a **slot-faithful** offline replay:

1. A coin first runs **+50% or more** from its create price.
2. It then dumps **−35% from that peak within 25 slots** (a fast dump, not a slow bleed) — this arms the coin.
3. It stops falling and bounces **+10% off the post-dip low**, with a buy in the current batch (fresh buy flow) — buy the bounce.
4. Exit fast: **TP +6% / SL −12% / trailing 5%** (armed at +5%) / **90 slots** after the entry decision.

One 0.2 SOL ticket per dip cycle (shrunk to 90% of the harness per-mint size cap when the curve is young). Entering disarms the coin; re-entry needs a fresh −35% fall from the peak. No pyramid, no partials, fully deterministic (decisions only from harness state).

## Why not the early sniper (v1)?

The first version of this repo bought coins in their first 5 trades (TP +20% / SL −4% / 30 min). A trade-by-trade simulator promised +1.5 SOL / Sharpe 1.9 — **that simulator was wrong**. The harness only lets the bot decide once per slot (batch), after ALL of that slot's trades, so real entries land ~1 trade later at ~5–37% higher prices. The real grade-local run of the sniper was **net −0.76 SOL, Sharpe −1.3** (433 coins, win rate 18%). The lesson is recorded here so the next builder does not repeat it: validate with a slot-faithful sim AND with `grade-local`, never with a per-trade sim.

## Offline numbers (slot-faithful sim, this parameter set)

| Metric | Value |
|---|---|
| Net PnL | **+0.03 SOL** |
| Hourly Sharpe | **0.02** |
| Max drawdown | 2.9% |
| Distinct coins / round trips | 70 / 73 |
| Win rate | 27% |
| Top-3 coins' share of net | ~11× (see caveat) |

**Honest caveat:** the profit is carried by 1–3 runner coins; without them the bot is negative. This is a lottery-shaped edge, not a smooth Sharpe edge, and the 6-hour final window uses a fresh coin set, so a final PnL above zero is roughly a coin flip. It clears the dev gate (net PnL > 0) by a thin margin only.

## Local dev-window score (the kit's own `grade-local`)

<!-- filled in after the grade-local run; see the build report -->

## How it works

`main.ts` (Node 22, no dependencies) holds the whole strategy; the harness shim is vendored unchanged in `vendor/makefun-bot.ts` as its header instructs. Per batch:

1. Update dip state from every event in the batch, in chain order (peak / low since peak / armed flag per mint; which mints had a buy in this batch).
2. Exits first: for each held position, sell everything at +6% over entry, −12% under entry, 5% under the trailing peak (armed at +5%), or 90 slots after the entry decision. Never send a second sell while one is pending for the mint.
3. Entries: for each `TradeEvent` in the batch, buy a mint whose dip is armed and whose price bounced +10% off the low with a buy in this batch — sized to the smaller of 0.2 SOL and 90% of the harness per-mint cap, skipped below 0.01 SOL. Entering disarms the coin.

Everything is deterministic: every decision comes from harness state (curve reserves, trade counts, slots, event timestamps). No clock, no environment, no randomness.
