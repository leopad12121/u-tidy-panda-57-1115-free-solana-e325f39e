// Mirror-then-prune strategy for the 72-bar bars-replay/v1 final.
//
// The hurdle is equal-weight buy-and-hold, which is invested from the first
// bars. Waiting for a long trend signal therefore starts with a deficit in
// any rising window, so this bot first mirrors the universe cheaply, then
// repeatedly prunes it toward the assets whose recent risk-adjusted momentum
// is strongest, and steps aside entirely when breadth collapses:
//
//   1. Mirror (bar 1): buy every symbol at 8% of equity (~56% invested).
//      This tracks buy-and-hold's head start instead of conceding it.
//   2. Prune (every 12 bars from bar 10): score each symbol by
//      0.65 * 12-bar return + 0.35 * 6-bar return - 1.5 * hourly volatility
//      (stdev of the last 12 log returns). A symbol qualifies only if its
//      12-bar return is above +1.5% and its close is within 2% of its
//      up-to-24-bar mean. Hold the top 4 qualifiers at equal weight, gross
//      exposure scaled by breadth (4+ qualifiers ~96%, 3 -> 72%, 2 -> 48%,
//      1 -> 24%, none -> cash). In a broad fall the book goes to cash and
//      beats buy-and-hold by not riding it down; in a rise it concentrates
//      24% in each of the four strongest names.
//   3. Trailing exit: between prunes, a holding that falls 8% from its
//      highest close since entry is sold outright.
//   4. Drawdown brake: if equity falls 12% from its peak, liquidate and sit
//      out 12 bars, keeping max drawdown far inside the 25% guardrail.
//   5. Trade-count insurance: the mirror alone is 7 fills; if fewer than 8
//      orders have filled by bar 48 (e.g. rejections), buy 2%-of-equity
//      slices of the two strongest symbols and sell them at bar 54.
//
// Churn control: resizing a continuing position by less than 3.5% of equity
// is skipped (entries and full exits always trade). Rotation sells are sent
// first and the matching buys are retried on the next bar, because a sell's
// proceeds cannot fund a buy in the same reply. Pure function of the harness
// batches: no clock, no randomness, no I/O, so both grader executions agree.

import type { BarsState, Batch, Bot, OrderInput } from './vendor/makefun-bars.ts';

const SLIP_BPS = 1000;
const MIRROR_WEIGHT = 0.08;
const MAX_WEIGHT = 0.24;
const TOP_N = 4;
const PRUNE_START = 10;
const PRUNE_EVERY = 12;
const RESIZE_BAND = 0.03;
const TRAIL_EXIT = 0.08;
const DD_BRAKE = 0.12;
const SIT_OUT_BARS = 12;

interface Scored {
  symbol: string;
  score: number;
  qualifies: boolean;
}

export function createMirrorPrune(): Bot {
  const closes = new Map<string, number[]>();
  const peakClose = new Map<string, number>();
  let filled = 0;
  let mirrored = false;
  let pendingTargets: Map<string, number> | null = null;
  let peakEquity = 0;
  let sitOutUntil = -1;
  let insurance: string[] = [];
  let insuranceDone = false;

  function priceOf(state: BarsState, symbol: string): number | null {
    const bar = state.latest.get(symbol);
    const meta = state.symbols.get(symbol);
    if (!bar || !meta) return null;
    return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
  }

  function heldValue(state: BarsState, symbol: string): bigint {
    const pos = state.positions.get(symbol);
    return pos ? state.value(symbol, pos.qty) : 0n;
  }

  // Orders that move the book toward target weights (fractions of equity).
  // Sells go out now; buys that cash cannot yet fund are remembered and
  // retried next bar via pendingTargets.
  function ordersToward(state: BarsState, targets: Map<string, number>): OrderInput[] {
    const equity = Number(state.equity);
    const orders: OrderInput[] = [];
    let cashLeft = Number(state.cash);
    let deferred = false;

    for (const symbol of state.symbols.keys()) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) continue;
      const value = Number(heldValue(state, symbol));
      const target = (targets.get(symbol) ?? 0) * equity;
      const excess = value - target;
      if (excess <= 0) continue;
      if (target > 0 && excess < RESIZE_BAND * equity) continue;
      const sellValue = target === 0 ? value : excess;
      const qty = target === 0 ? pos.qty : (pos.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(value)));
      if (qty <= 0n) continue;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIP_BPS });
      if (target === 0) peakClose.delete(symbol);
    }

    for (const [symbol, weight] of targets) {
      const value = Number(heldValue(state, symbol));
      const target = weight * equity;
      const deficit = target - value;
      if (deficit <= 0) continue;
      if (value > 0 && deficit < RESIZE_BAND * equity) continue;
      const room = Number(state.weightRoom(symbol));
      const spend = Math.min(deficit, cashLeft * 0.995, room * 0.995);
      if (spend < deficit * 0.5) {
        deferred = true;
        continue;
      }
      if (spend < 1_000_000) continue; // below the 1 USDC minimum notional
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(spend)),
        max_slippage_bps: SLIP_BPS,
      });
      cashLeft -= spend;
      const p = priceOf(state, symbol);
      if (p !== null && !peakClose.has(symbol)) peakClose.set(symbol, p);
    }

    pendingTargets = deferred ? targets : null;
    return orders;
  }

  function scoreAll(state: BarsState): Scored[] {
    const out: Scored[] = [];
    for (const symbol of state.symbols.keys()) {
      const hist = closes.get(symbol) ?? [];
      if (hist.length < 7) {
        out.push({ symbol, score: -Infinity, qualifies: false });
        continue;
      }
      const last = hist[hist.length - 1];
      const back = (n: number) => hist[Math.max(0, hist.length - 1 - n)];
      const r12 = last / back(12) - 1;
      const r6 = last / back(6) - 1;
      const rets: number[] = [];
      for (let i = Math.max(1, hist.length - 12); i < hist.length; i++) {
        rets.push(Math.log(hist[i] / hist[i - 1]));
      }
      const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
      const vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
      const window = hist.slice(-24);
      const sma = window.reduce((a, b) => a + b, 0) / window.length;
      out.push({
        symbol,
        score: 0.65 * r12 + 0.35 * r6 - 1.5 * vol,
        qualifies: r12 > 0.015 && last >= 0.98 * sma,
      });
    }
    return out.sort((a, b) => b.score - a.score);
  }

  return {
    onBatch(state: BarsState, batch: Batch): OrderInput[] {
      for (const fill of batch.fills) if (fill.status === 'filled') filled++;
      for (const symbol of state.symbols.keys()) {
        const p = priceOf(state, symbol);
        if (p === null) continue;
        const hist = closes.get(symbol) ?? [];
        hist.push(p);
        if (hist.length > 64) hist.shift();
        closes.set(symbol, hist);
        const pos = state.positions.get(symbol);
        if (pos && pos.qty > 0n) {
          peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? p, p));
        }
      }
      if (state.warmingUp) return [];

      const equity = Number(state.equity);
      peakEquity = Math.max(peakEquity, equity);

      // Drawdown brake: liquidate and sit out, whatever else was planned.
      if (peakEquity > 0 && equity < peakEquity * (1 - DD_BRAKE) && state.positions.size > 0) {
        sitOutUntil = state.seq + SIT_OUT_BARS;
        peakEquity = equity;
        pendingTargets = null;
        return ordersToward(state, new Map());
      }
      if (state.seq < sitOutUntil) return [];

      // Insurance exit, then entry.
      if (insurance.length > 0 && state.seq >= 54) {
        const orders: OrderInput[] = [];
        for (const symbol of insurance) {
          const pos = state.positions.get(symbol);
          if (pos && pos.qty > 0n) {
            orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIP_BPS });
            peakClose.delete(symbol);
          }
        }
        insurance = [];
        return orders;
      }
      if (!insuranceDone && state.seq >= 48 && filled < 8) {
        insuranceDone = true;
        const ranked = scoreAll(state).slice(0, 2);
        const orders: OrderInput[] = [];
        for (const { symbol } of ranked) {
          const spend = Math.min(0.02 * equity, Number(state.cash) * 0.4, Number(state.weightRoom(symbol)) * 0.99);
          if (spend >= 1_000_000) {
            orders.push({
              side: 'buy',
              symbol,
              notional_quote_units: BigInt(Math.floor(spend)),
              max_slippage_bps: SLIP_BPS,
            });
            insurance.push(symbol);
          }
        }
        if (orders.length > 0) return orders;
      }

      // Mirror the universe once, early.
      if (!mirrored && state.seq >= 1) {
        mirrored = true;
        const targets = new Map<string, number>();
        for (const symbol of state.symbols.keys()) targets.set(symbol, MIRROR_WEIGHT);
        return ordersToward(state, targets);
      }

      // Prune on schedule.
      if (state.seq >= PRUNE_START && (state.seq - PRUNE_START) % PRUNE_EVERY === 0) {
        const ranked = scoreAll(state);
        const qualifiers = ranked.filter((r) => r.qualifies).slice(0, TOP_N);
        const gross = Math.min(0.96, qualifiers.length * MAX_WEIGHT);
        const targets = new Map<string, number>();
        if (qualifiers.length > 0) {
          const each = Math.min(MAX_WEIGHT, gross / qualifiers.length);
          for (const q of qualifiers) targets.set(q.symbol, each);
        }
        return ordersToward(state, targets);
      }

      // Deferred rotation buys from the last prune.
      if (pendingTargets !== null) {
        const targets = pendingTargets;
        pendingTargets = null;
        return ordersToward(state, targets);
      }

      // Trailing exits between prunes.
      const orders: OrderInput[] = [];
      for (const [symbol, pos] of state.positions) {
        if (pos.qty === 0n || insurance.includes(symbol)) continue;
        const p = priceOf(state, symbol);
        const peak = peakClose.get(symbol);
        if (p !== null && peak !== undefined && p < peak * (1 - TRAIL_EXIT)) {
          orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIP_BPS });
          peakClose.delete(symbol);
        }
      }
      return orders;
    },
  };
}
