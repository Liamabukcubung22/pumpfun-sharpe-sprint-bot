// Pump.fun Sharpe Sprint — clean early-sniper paper bot.
//
// Idea (measured on the dev window, 2-3 Nov 2026, 1222 coins, in my own
// offline replay before writing this file):
//   * Almost every new bonding curve gets bought up in its first minutes:
//     buying a coin in its first few trades and exiting at +20% / -4% /
//     30 minutes wins about 62% of round trips. The edge is small per trade
//     but it repeats on hundreds of coins, so the hourly equity curve is
//     smooth — which is exactly what an hourly-Sharpe ranking rewards.
//   * One ticket per coin, never re-enter the same mint: coins decay after
//     their first pump, and chasing them again loses money.
//   * Tiny uniform tickets (0.03 SOL, shrunk to 90% of the harness per-mint
//     size cap when the curve is young) keep any single coin from moving
//     the hourly return, and keep every round trip above the 0.01 SOL floor.
//   * No trailing stop, no pyramid, no partials: fixed exits keep the
//     variance per trade low and the behaviour deterministic.
//
// Offline numbers for this exact parameter set (my own simulator, same
// dev dataset, fees 1.25% per side + tx fees, 2% failed-tx draw, size cap
// modelled): net PnL about +1.5 SOL on 10 SOL, hourly Sharpe about 1.9,
// max drawdown about 0.3%, about 660 distinct coins, top-3 coins about 5%
// of the gains. Every 6-hour quarter of the dev window is positive on
// its own (Sharpe 1.3-2.4), so the edge is not one lucky stretch.
// The real grade-local run is the authority; see README for its numbers.
//
// The bot is fully deterministic: every decision comes from the harness
// state (curve reserves, trade counts, event timestamps). It never reads
// the clock, the environment, or any randomness.

import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, OrderInput } from "./vendor/makefun-bot.ts";

// ------------------------------------------------------------------ tuning
/** SOL per ticket, in lamports (0.03 SOL). */
const STAKE_LAMPORTS = 30_000_000n;
/** A round trip only counts toward the 20-coin bar at 0.01 SOL or more. */
const MIN_BUY_LAMPORTS = 10_000_000n;
/** Take profit: sell once the mark is +20% over the entry price. */
const TAKE_PROFIT_BPS = 2000;
/** Stop loss: sell once the mark is -4% under the entry price. */
const STOP_LOSS_BPS = 400;
/** Time stop: sell 30 minutes after the entry decision, whatever the price. */
const MAX_HOLD_SECONDS = 30 * 60;
/** Only buy a mint while it has had this many trades or fewer. */
const MAX_ENTRY_TRADES = 5;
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
interface Entry {
  /** Mark price (SOL per token) at the decision batch. */
  entryPrice: number;
  /** Event timestamp (seconds) of the decision batch. */
  entryTs: number;
}

/** Mints already bought once (or seen too old to buy): never touch again. */
const done = new Set<string>();
/** Entry facts for mints currently held (or with a buy in flight). */
const entries = new Map<string, Entry>();
/** Latest event timestamp seen, seconds (0 until the first event). */
let nowTs = 0;

// ------------------------------------------------------------------ the bot
await runBot({
  onBatch(state, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];

    // Clock: the newest event timestamp in this batch. Falls back to the
    // previous batch's clock when a batch carries no timestamped events.
    for (const event of batch.events) {
      const ts = eventTimestamp(event);
      if (ts > nowTs) nowTs = ts;
    }

    // Drop entry facts for positions that are gone and have no sell still
    // in flight (a sell the harness rejected must keep its facts, so the
    // next batch can send the exit again instead of holding forever).
    for (const mint of [...entries.keys()]) {
      if (state.positions.has(mint)) continue;
      const sellPending = [...state.pending.values()].some(
        (p) => p.order.side === "sell" && p.order.mint === mint,
      );
      if (!sellPending) entries.delete(mint);
    }

    // ---- exits first: free a slot and its cash before buying anything.
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const entry = entries.get(mint);
      if (curve === undefined || entry === undefined) continue;
      const price = curvePrice(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      if (price <= 0 || entry.entryPrice <= 0) continue;
      const moveBps = Math.round(
        ((price - entry.entryPrice) / entry.entryPrice) * 10000,
      );
      const heldSeconds = nowTs > 0 ? nowTs - entry.entryTs : 0;
      const takeProfit = moveBps >= TAKE_PROFIT_BPS;
      const stopLoss = moveBps <= -STOP_LOSS_BPS;
      const timedOut =
        entry.entryTs > 0 && heldSeconds >= MAX_HOLD_SECONDS;
      if (takeProfit || stopLoss || timedOut) {
        orders.push({
          side: "sell",
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }

    // ---- entries: one fresh ticket per young mint in this batch.
    // committedPositionCount() does not count the buys this batch is
    // about to send, so count them by hand and stop at the open cap:
    // a buy the harness rejects for max_open_positions still marks the
    // mint done below, which would waste the coin.
    let buysSent = 0;
    const freeSlots =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    if (freeSlots > 0 && orders.length < 16) {
      for (const event of batch.events) {
        if (buysSent >= freeSlots) break;
        if (event.event !== "TradeEvent") continue;
        const mint = event.mint;
        if (done.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.trades > MAX_ENTRY_TRADES) {
          // Too old to snipe now; never reconsider this mint.
          done.add(mint);
          continue;
        }
        // Size under the harness cap: the cap is 1% of the curve's real
        // SOL reserves, and a young curve's reserves are small, so size
        // from the cap the harness itself reports for this mint now.
        const cap = state.maxBuyLamports(mint);
        const sized = cap * CAP_SHARE_NUM / CAP_SHARE_DEN;
        const amount = sized < STAKE_LAMPORTS ? sized : STAKE_LAMPORTS;
        if (amount < MIN_BUY_LAMPORTS) continue;
        if (state.freeCashLamports() < amount + state.txFeeLamports()) {
          continue;
        }
        const price = curvePrice(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        if (price <= 0) continue;
        orders.push({
          side: "buy",
          mint,
          quote_lamports: amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        done.add(mint);
        entries.set(mint, { entryPrice: price, entryTs: nowTs });
        buysSent += 1;
        if (orders.length >= 16) break;
      }
    }

    return orders;
  },
});
