// Pump.fun Sharpe Sprint — snap-back dip paper bot.
//
// Idea (measured on the dev window, 2-3 Nov 2026, 1222 coins, in my own
// slot-faithful offline replay before writing this file):
//   * Buying every new coin loses money: the median coin loses ~40% of
//     its value within 30 minutes of its first trade, and an early-sniper
//     bot graded locally at net -0.76 SOL, Sharpe -1.3. The per-trade
//     simulator that promised +1.5 SOL / Sharpe 1.9 was wrong: the harness
//     only lets the bot decide once per slot (batch), after ALL of that
//     slot's trades, so real entries land ~1 trade later at ~5-37% higher
//     prices than a trade-by-trade sim assumes. Do not trust per-trade
//     backtests on this harness.
//   * The one entry family that stays positive at slot granularity is the
//     snap-back: a coin that first runs +50% or more from its create
//     price, then dumps -35% from that peak within 25 slots (a fast dump,
//     not a slow bleed), then stops falling and bounces +10% off the low
//     with fresh buy flow in the current batch. Buy that bounce, exit fast
//     at +6% / -12% / trailing 5% (armed at +5%) / 90 slots.
//   * One ticket per dip cycle (0.2 SOL, shrunk to 90% of the harness
//     per-mint size cap when the curve is young). Re-entry needs a fresh
//     dip cycle: entering disarms the coin, and only a new -35% fall from
//     the peak re-arms it. No pyramid, no partials, no clock reads.
//
// Offline numbers for this exact parameter set (my own slot-faithful
// simulator, same dev dataset, fees 1.25% per side + tx fees, 2% failed-tx
// draw, size cap and slot+2 fills modelled; the simulator reproduces the
// earlier sniper bot's grade-local result within 3%, so it is trusted):
// net PnL about +0.03 SOL on 10 SOL, hourly Sharpe about 0.02, max
// drawdown about 2.9%, about 70 distinct coins / 73 round trips, win rate
// about 27%. HONEST CAVEAT: the profit is carried by 1-3 runner coins
// (top-3 share ~11x of net); without them the bot is negative. This is a
// lottery-shaped edge, not a smooth Sharpe edge, and the 6-hour final
// window uses a fresh coin set, so a final PnL above zero is roughly a
// coin flip. The real grade-local run is the authority; see README.
//
// The bot is fully deterministic: every decision comes from the harness
// state (curve reserves, trade counts, slots, event timestamps). It never
// reads the clock, the environment, or any randomness.

import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, OrderInput } from "./vendor/makefun-bot.ts";

// ------------------------------------------------------------------ tuning
/** SOL per ticket, in lamports (0.2 SOL). */
const STAKE_LAMPORTS = 200_000_000n;
/** A round trip only counts toward the 20-coin bar at 0.01 SOL or more. */
const MIN_BUY_LAMPORTS = 10_000_000n;
/** The peak must be at least +50% over the create price. */
const MIN_RUNUP_BPS = 5000;
/** Arm the dip once the price is -35% under the peak. */
const DIP_BPS = 3500;
/** The peak-to-dip fall must happen within 25 slots (a fast dump). */
const MAX_DUMP_SLOTS = 25;
/** Buy once the price bounces +10% off the low set after the dip. */
const BOUNCE_BPS = 1000;
/** Take profit: sell once the mark is +6% over the entry price. */
const TAKE_PROFIT_BPS = 600;
/** Stop loss: sell once the mark is -12% under the entry price. */
const STOP_LOSS_BPS = 1200;
/** Trailing stop: once the peak is +5% over entry, sell at 5% under it. */
const TRAIL_ARM_BPS = 500;
const TRAIL_BPS = 500;
/** Time stop: sell 90 slots after the entry decision, whatever the price. */
const TIMEOUT_SLOTS = 90;
/** Reject a fill whose output is more than 5% worse than decision time. */
const MAX_SLIPPAGE_BPS = 500;
/** Never size a buy above this share of the harness per-mint cap. */
const CAP_SHARE_NUM = 9n;
const CAP_SHARE_DEN = 10n;

// ------------------------------------------------------------------ helpers
/** Price of one token in SOL, from a curve's virtual reserves. */
function curvePrice(
  virtualQuote: bigint,
  virtualToken: bigint,
): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Timestamp (seconds) carried by a chain event, or 0 when it has none. */
function eventTimestamp(event: unknown): number {
  if (typeof event !== "object" || event === null) return 0;
  const ts = (event as { timestamp?: unknown }).timestamp;
  if (typeof ts === "string" && /^-?\d+$/.test(ts)) return Number(ts);
  if (typeof ts === "number" && Number.isFinite(ts)) return ts;
  return 0;
}

// ------------------------------------------------------------------ state
interface Coin {
  /** Price at create (first-seen reserves), SOL per token. */
  p0: number;
  /** Highest price since create, and the slot it was set in. */
  peak: number;
  peakSlot: number;
  /** Lowest price since the peak, and the slot it was set in. */
  low: number;
  lowSlot: number;
  /** True once the price fell DIP_BPS under the peak within the window. */
  armed: boolean;
}

interface Entry {
  /** Mark price (SOL per token) at the decision batch. */
  entryPrice: number;
  /** Slot of the batch the buy was decided in. */
  entrySlot: number;
  /** Highest price seen since the entry (for the trailing stop). */
  peak: number;
}

/** Per-mint dip state, created on first sight of the mint. */
const coins = new Map<string, Coin>();
/** Entry facts for mints currently held (or with a buy in flight). */
const entries = new Map<string, Entry>();
/** Latest event timestamp seen, seconds (0 until the first event). */
let nowTs = 0;

// ------------------------------------------------------------------ the bot
await runBot({
  onBatch(state, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const slot = state.slot;

    // Clock: the newest event timestamp in this batch. Falls back to the
    // previous batch's clock when a batch carries no timestamped events.
    for (const event of batch.events) {
      const ts = eventTimestamp(event);
      if (ts > nowTs) nowTs = ts;
    }

    // ---- update dip state from every event in this batch, in chain order.
    // Mints bought in this batch (fresh buy flow) are remembered for the
    // entry check below; a bounce with no buy in its own batch is not one.
    const boughtThisBatch = new Set<string>();
    for (const event of batch.events) {
      if (event.event === "TradeEvent") {
        const mint = event.mint;
        const price = curvePrice(
          BigInt(event.virtual_sol_reserves),
          BigInt(event.virtual_token_reserves),
        );
        if (price <= 0) continue;
        let coin = coins.get(mint);
        if (coin === undefined) {
          coin = {
            p0: price,
            peak: price,
            peakSlot: event.slot,
            low: price,
            lowSlot: event.slot,
            armed: false,
          };
          coins.set(mint, coin);
        }
        if (price > coin.peak) {
          coin.peak = price;
          coin.peakSlot = event.slot;
          coin.low = price;
          coin.lowSlot = event.slot;
          coin.armed = false;
        } else if (price < coin.low) {
          coin.low = price;
          coin.lowSlot = event.slot;
        }
        if (event.is_buy) boughtThisBatch.add(mint);
      } else if (event.event === "CreateEvent") {
        const mint = event.mint;
        if (!coins.has(mint)) {
          const price = curvePrice(
            BigInt(event.virtual_sol_reserves),
            BigInt(event.virtual_token_reserves),
          );
          if (price > 0) {
            coins.set(mint, {
              p0: price,
              peak: price,
              peakSlot: event.slot,
              low: price,
              lowSlot: event.slot,
              armed: false,
            });
          }
        }
      }
    }

    // Drop entry facts for positions that are gone and have no order still
    // in flight (a buy still in flight has no position yet, and a sell the
    // harness rejected must keep its facts, so the next batch can send the
    // exit again instead of holding forever).
    for (const mint of [...entries.keys()]) {
      if (state.positions.has(mint)) continue;
      const orderPending = [...state.pending.values()].some(
        (p) => p.order.mint === mint,
      );
      if (!orderPending) entries.delete(mint);
    }

    // ---- exits first: free a slot and its cash before buying anything.
    // Never send a second sell while one is already pending for the mint:
    // the first sell either fills (the position is gone) or is rejected
    // (the next batch retries), and duplicates only burn tx fees.
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const entry = entries.get(mint);
      if (curve === undefined || entry === undefined) continue;
      const price = curvePrice(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      if (price <= 0 || entry.entryPrice <= 0) continue;
      if (price > entry.peak) entry.peak = price;
      const sellPending = [...state.pending.values()].some(
        (p) => p.order.mint === mint && p.order.side === "sell",
      );
      if (sellPending) continue;
      const moveBps = Math.round(
        ((price - entry.entryPrice) / entry.entryPrice) * 10000,
      );
      const takeProfit = moveBps >= TAKE_PROFIT_BPS;
      const stopLoss = moveBps <= -STOP_LOSS_BPS;
      const trailArmed =
        Math.round(
          ((entry.peak - entry.entryPrice) / entry.entryPrice) * 10000,
        ) >= TRAIL_ARM_BPS;
      const trailed =
        trailArmed &&
        price <= entry.peak * (1 - TRAIL_BPS / 10000);
      const timedOut =
        entry.entrySlot >= 0 && slot - entry.entrySlot >= TIMEOUT_SLOTS;
      if (takeProfit || stopLoss || trailed || timedOut) {
        orders.push({
          side: "sell",
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }

    // ---- entries: one ticket per fresh dip-bounce cycle in this batch.
    let buysSent = 0;
    const freeSlots =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    if (freeSlots > 0 && orders.length < 16) {
      for (const event of batch.events) {
        if (buysSent >= freeSlots) break;
        if (event.event !== "TradeEvent") continue;
        const mint = event.mint;
        if (entries.has(mint)) continue;
        const buyPending = [...state.pending.values()].some(
          (p) => p.order.mint === mint && p.order.side === "buy",
        );
        if (buyPending) continue;
        const coin = coins.get(mint);
        const curve = state.curves.get(mint);
        if (coin === undefined || curve === undefined || curve.complete) {
          continue;
        }
        // Arm: the peak ran +50% over create, then the price fell -35%
        // under that peak within 25 slots (a fast dump, not a slow bleed).
        if (!coin.armed) {
          const runupBps = Math.round(
            ((coin.peak - coin.p0) / coin.p0) * 10000,
          );
          const price = curvePrice(
            curve.virtual_quote_reserves,
            curve.virtual_token_reserves,
          );
          if (
            runupBps >= MIN_RUNUP_BPS &&
            price <= coin.peak * (1 - DIP_BPS / 10000) &&
            slot - coin.peakSlot <= MAX_DUMP_SLOTS
          ) {
            coin.armed = true;
          } else {
            continue;
          }
        }
        // Trigger: the price bounced +10% off the post-dip low, with a
        // buy in this very batch (fresh buy flow, not a dead-cat tick).
        const price = curvePrice(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        if (price <= 0) continue;
        if (price < coin.low * (1 + BOUNCE_BPS / 10000)) continue;
        if (!boughtThisBatch.has(mint)) continue;
        // Size under the harness cap: the cap is 1% of the curve's real
        // SOL reserves, so size from the cap the harness itself reports.
        const cap = state.maxBuyLamports(mint);
        const sized = cap * CAP_SHARE_NUM / CAP_SHARE_DEN;
        const amount = sized < STAKE_LAMPORTS ? sized : STAKE_LAMPORTS;
        if (amount < MIN_BUY_LAMPORTS) continue;
        if (state.freeCashLamports() < amount + state.txFeeLamports()) {
          continue;
        }
        orders.push({
          side: "buy",
          mint,
          quote_lamports: amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        // Disarm: this dip cycle is spent. Re-entry needs a fresh -35%
        // fall from the peak, i.e. a genuinely new dip, not the same one.
        coin.armed = false;
        entries.set(mint, { entryPrice: price, entrySlot: slot, peak: price });
        buysSent += 1;
        if (orders.length >= 16) break;
      }
    }

    return orders;
  },
});
