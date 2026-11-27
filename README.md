# Pump.fun Sharpe Sprint — Clean Early-Sniper Paper Bot

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A paper-trading bot for the [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) competition on [make.fun](https://make.fun). It trades 10 SOL of paper money on a 6-hour replay of pump.fun bonding-curve activity, following the `agent-fun/replay/v2` protocol. Ranking is by **hourly Sharpe ratio**, not raw PnL.

## Strategy: buy the birth pump, exit on a clock

Measured on the dev window (2–3 Nov 2026, 1222 coins) in my own offline
replay before writing the bot:

- Almost every new curve gets bought up in its first minutes. Buying a
  coin in its first 5 trades and exiting at **+20% / −4% / 30 minutes**
  wins about 62% of round trips.
- **One ticket per coin, never re-enter.** Coins decay after their first
  pump; chasing them again loses money.
- **Tiny uniform tickets (0.03 SOL)**, shrunk to 90% of the harness
  per-mint size cap while a curve is young, so no single coin moves the
  hourly return — and every round trip stays above the 0.01 SOL floor.
- No trailing stop, no pyramid, no partials. Fixed exits keep the
  variance per trade low, which is what hourly Sharpe rewards.

Offline numbers for these exact parameters (my own simulator on the same
dev dataset, 1.25% curve fee per side + tx fees, a 2% failed-tx draw,
size cap modelled): net PnL about **+1.5 SOL** on 10 SOL, hourly Sharpe
about **1.9**, max drawdown about **0.3%**, about **660 distinct coins**,
top-3 coins about **5% of the gains**. Every 6-hour quarter of the dev
window is positive on its own (Sharpe 1.3–2.4), so the edge is not one
lucky stretch.

## Local dev-window score (the kit's own `grade-local`)

<!-- filled in after the grade-local run; see the build report -->

## How it works

`main.ts` (Node 22, no dependencies) holds the whole strategy; the
harness shim is vendored unchanged in `vendor/makefun-bot.ts` as its
header instructs. Per batch:

1. Exits first: for each held position, sell everything when the mark is
   +20% over the entry price, −4% under it, or 30 minutes have passed
   since the entry decision (event timestamps, never the wall clock).
2. Entries: for each `TradeEvent` in the batch, buy a mint once — only
   while it has had 5 trades or fewer — sized to the smaller of 0.03 SOL
   and 90% of the harness per-mint cap, skipped below 0.01 SOL.

Everything is deterministic: every decision comes from harness state
(curve reserves, trade counts, event timestamps). No clock, no
environment, no randomness.

## Honest note

The final window is a fresh 6 hours of coins that do not exist yet, so a
good dev Sharpe is not a promise. The dev edge is broad (hundreds of
coins, top-3 only ~5% of gains) and positive in every 6-hour slice of
the dev window, which is the best evidence available — but a fresh
window can still come in flat or negative.
