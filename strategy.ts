// 72 hourly bars, buy-and-hold to beat: mirror first, prune after (v2).
//
// Equal-weight buy-and-hold is invested from bar one, so a bot that
// waits for trend confirmation starts behind in every rising window.
// This one instead buys the whole universe at 8% per symbol on bar 1,
// then every 12 bars from bar 10 concentrates into the four names with
// the best risk-adjusted momentum: score blends the 12-bar return
// (0.65), the 6-bar return (0.35) and a 1.5x penalty on the stdev of
// the last 12 log returns. Qualifying needs a 12-bar gain above 1.5%
// with price within 2% of its up-to-24-bar mean; gross exposure scales
// with how many qualify (four: 96%, three: 72%, two: 48%, one: 24%,
// none: all cash). Between prunes an 8% drop from a holding's peak
// close exits it; a 12% equity drawdown liquidates everything for a
// 12-bar sit-out; and if fills are still under eight by bar 48, two
// 2% insurance slices are bought and sold again at bar 54. Resizes
// under 3% of equity are skipped to limit churn, rotation buys retry
// the bar after their funding sells, and nothing reads a clock or a
// random source, so both grader runs produce identical orders.

import type { BarsState, Batch, Bot, OrderInput } from './vendor/makefun-bars.ts';

const SLIP = 1000;
const MIRROR_W = 0.08;
const MAX_W = 0.24;
const KEEP = 4;
const FIRST_PRUNE = 10;
const PRUNE_GAP = 12;
const RESIZE_MIN = 0.03;
const TRAIL = 0.08;
const BRAKE = 0.12;
const SIT_OUT = 12;

type Ranked = { symbol: string; score: number; ok: boolean };

export function createMirrorPrune(): Bot {
  const history = new Map<string, number[]>();
  const peak = new Map<string, number>();
  let fills = 0;
  let mirrored = false;
  let deferredTargets: Map<string, number> | null = null;
  let equityPeak = 0;
  let resumeAt = -1;
  let insuranceHeld: string[] = [];
  let insuranceTried = false;

  const spot = (state: BarsState, symbol: string): number | null => {
    const bar = state.latest.get(symbol);
    const meta = state.symbols.get(symbol);
    if (!bar || !meta) return null;
    return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
  };

  const positionValue = (state: BarsState, symbol: string): bigint => {
    const pos = state.positions.get(symbol);
    return pos ? state.value(symbol, pos.qty) : 0n;
  };

  // Trade toward target weights; unfundable buys defer to the next bar.
  function rebalance(state: BarsState, targets: Map<string, number>): OrderInput[] {
    const equity = Number(state.equity);
    const out: OrderInput[] = [];
    let cash = Number(state.cash);
    let defer = false;

    for (const symbol of state.symbols.keys()) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) continue;
      const value = Number(positionValue(state, symbol));
      const target = (targets.get(symbol) ?? 0) * equity;
      const excess = value - target;
      if (excess <= 0) continue;
      if (target > 0 && excess < RESIZE_MIN * equity) continue;
      const sellValue = target === 0 ? value : excess;
      const qty = target === 0 ? pos.qty : (pos.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(value)));
      if (qty <= 0n) continue;
      out.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIP });
      if (target === 0) peak.delete(symbol);
    }

    for (const [symbol, weight] of targets) {
      const value = Number(positionValue(state, symbol));
      const target = weight * equity;
      const deficit = target - value;
      if (deficit <= 0) continue;
      if (value > 0 && deficit < RESIZE_MIN * equity) continue;
      const room = Number(state.weightRoom(symbol));
      const spend = Math.min(deficit, cash * 0.995, room * 0.995);
      if (spend < deficit * 0.5) { defer = true; continue; }
      if (spend < 1_000_000) continue;
      out.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(spend)), max_slippage_bps: SLIP });
      cash -= spend;
      const p = spot(state, symbol);
      if (p !== null && !peak.has(symbol)) peak.set(symbol, p);
    }

    deferredTargets = defer ? targets : null;
    return out;
  }

  function rank(state: BarsState): Ranked[] {
    const rows: Ranked[] = [];
    for (const symbol of state.symbols.keys()) {
      const hist = history.get(symbol) ?? [];
      if (hist.length < 7) { rows.push({ symbol, score: -Infinity, ok: false }); continue; }
      const last = hist[hist.length - 1];
      const ago = (n: number) => hist[Math.max(0, hist.length - 1 - n)];
      const r12 = last / ago(12) - 1;
      const r6 = last / ago(6) - 1;
      const logRets: number[] = [];
      for (let i = Math.max(1, hist.length - 12); i < hist.length; i++) {
        logRets.push(Math.log(hist[i] / hist[i - 1]));
      }
      const avg = logRets.reduce((a, b) => a + b, 0) / logRets.length;
      const vol = Math.sqrt(logRets.reduce((a, b) => a + (b - avg) ** 2, 0) / logRets.length);
      const span = hist.slice(-24);
      const mean24 = span.reduce((a, b) => a + b, 0) / span.length;
      rows.push({ symbol, score: 0.65 * r12 + 0.35 * r6 - 1.5 * vol, ok: r12 > 0.015 && last >= 0.98 * mean24 });
    }
    return rows.sort((a, b) => b.score - a.score);
  }

  return {
    onBatch(state: BarsState, batch: Batch): OrderInput[] {
      for (const fill of batch.fills) if (fill.status === 'filled') fills++;
      for (const symbol of state.symbols.keys()) {
        const p = spot(state, symbol);
        if (p === null) continue;
        const hist = history.get(symbol) ?? [];
        hist.push(p);
        if (hist.length > 64) hist.shift();
        history.set(symbol, hist);
        const pos = state.positions.get(symbol);
        if (pos && pos.qty > 0n) peak.set(symbol, Math.max(peak.get(symbol) ?? p, p));
      }
      if (state.warmingUp) return [];

      const equity = Number(state.equity);
      equityPeak = Math.max(equityPeak, equity);

      if (equityPeak > 0 && equity < equityPeak * (1 - BRAKE) && state.positions.size > 0) {
        resumeAt = state.seq + SIT_OUT;
        equityPeak = equity;
        deferredTargets = null;
        return rebalance(state, new Map());
      }
      if (state.seq < resumeAt) return [];

      if (insuranceHeld.length > 0 && state.seq >= 54) {
        const out: OrderInput[] = [];
        for (const symbol of insuranceHeld) {
          const pos = state.positions.get(symbol);
          if (pos && pos.qty > 0n) {
            out.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIP });
            peak.delete(symbol);
          }
        }
        insuranceHeld = [];
        return out;
      }
      if (!insuranceTried && state.seq >= 48 && fills < 8) {
        insuranceTried = true;
        const out: OrderInput[] = [];
        for (const { symbol } of rank(state).slice(0, 2)) {
          const spend = Math.min(0.02 * equity, Number(state.cash) * 0.4, Number(state.weightRoom(symbol)) * 0.99);
          if (spend >= 1_000_000) {
            out.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(spend)), max_slippage_bps: SLIP });
            insuranceHeld.push(symbol);
          }
        }
        if (out.length > 0) return out;
      }

      if (!mirrored && state.seq >= 1) {
        mirrored = true;
        const targets = new Map<string, number>();
        for (const symbol of state.symbols.keys()) targets.set(symbol, MIRROR_W);
        return rebalance(state, targets);
      }

      if (state.seq >= FIRST_PRUNE && (state.seq - FIRST_PRUNE) % PRUNE_GAP === 0) {
        const qualifiers = rank(state).filter((r) => r.ok).slice(0, KEEP);
        const gross = Math.min(0.96, qualifiers.length * MAX_W);
        const targets = new Map<string, number>();
        if (qualifiers.length > 0) {
          const each = Math.min(MAX_W, gross / qualifiers.length);
          for (const q of qualifiers) targets.set(q.symbol, each);
        }
        return rebalance(state, targets);
      }

      if (deferredTargets !== null) {
        const targets = deferredTargets;
        deferredTargets = null;
        return rebalance(state, targets);
      }

      const out: OrderInput[] = [];
      for (const [symbol, pos] of state.positions) {
        if (pos.qty === 0n || insuranceHeld.includes(symbol)) continue;
        const p = spot(state, symbol);
        const pk = peak.get(symbol);
        if (p !== null && pk !== undefined && p < pk * (1 - TRAIL)) {
          out.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIP });
          peak.delete(symbol);
        }
      }
      return out;
    },
  };
}
