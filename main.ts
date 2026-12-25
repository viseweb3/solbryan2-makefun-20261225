// Solana 1H paper bot (Dec 25 Wave 2) — deterministic, paper money only.
// Rebalances every 12 scored hourly bars: ranks the universe by a blend of
// 6h/12h momentum, a short-vs-long mean trend tilt, and a bounce bonus that
// only counts when the last 3h already turned up. Holds the top 4 positive
// names when breadth is strong, at most the top 2 when it is weak, and cash
// when nothing scores positive. Sizing is volatility-aware (25% equity cap
// scaled toward ~21% as hourly vol rises). Hourly exits: -5% stop, and a
// trailing take-profit arming at +4% that fires on a 2.5% pullback from the
// peak. Sells and the buys they fund are sent on consecutive bars. If fewer
// than 10 orders have gone out by scored bar 36, the top 2 names are
// force-held at an 8% cap so the min-trades guardrail stays reachable.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12;
const STOP = -0.05;
const TRAIL_ARM = 0.04;
const TRAIL_GIVEBACK = 0.025;
const SLIPPAGE_BPS = 200;
const FORCE_BAR = 36;
const FORCE_CAP_BPS = 800n;

const closes = new Map<string, number[]>();
const peakRatio = new Map<string, number>();
let ordersSent = 0;
let pendingBuys: { symbol: string; capBps: bigint }[] | null = null;
let forced = false;

function ret(hist: number[], bars: number): number | null {
  if (hist.length <= bars) return null;
  const past = hist[hist.length - 1 - bars]!;
  return past > 0 ? hist[hist.length - 1]! / past - 1 : null;
}

function meanTail(hist: number[], bars: number): number | null {
  if (hist.length < bars) return null;
  let sum = 0;
  for (let i = hist.length - bars; i < hist.length; i++) sum += hist[i]!;
  return sum / bars;
}

function hourlyVol(hist: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, hist.length - 12); i < hist.length; i++) {
    if (hist[i - 1]! > 0) rets.push(hist[i]! / hist[i - 1]! - 1);
  }
  if (rets.length < 4) return 0.005;
  const m = rets.reduce((a, b) => a + b, 0) / rets.length;
  return Math.sqrt(rets.reduce((a, b) => a + (b - m) ** 2, 0) / rets.length);
}

interface Ranked { symbol: string; score: number; capBps: bigint }

function rank(symbols: string[]): Ranked[] {
  const out: Ranked[] = [];
  for (const symbol of symbols) {
    const hist = closes.get(symbol) ?? [];
    const r3 = ret(hist, 3);
    const r6 = ret(hist, 6);
    const r12 = ret(hist, 12);
    const m6 = meanTail(hist, 6);
    const m12 = meanTail(hist, 12);
    if (r3 === null || r6 === null || r12 === null || m6 === null || m12 === null || m12 <= 0) continue;
    let score = 0.5 * r6 + 0.5 * r12 + 0.5 * (m6 / m12 - 1);
    if (r3 > 0 && r6 < 0.01) score += 0.35 * r3; // bounce, not a falling knife
    const vol = hourlyVol(hist);
    // 25% cap at calm vol, easing toward ~21% as hourly vol climbs past 0.6%.
    const cap = Math.max(2100, Math.min(2500, Math.round(2500 - Math.max(0, vol - 0.006) * 40000)));
    out.push({ symbol, score, capBps: BigInt(cap) });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(Number(BigInt(bar.c)));
      if (hist.length > 96) hist.shift();
      closes.set(bar.symbol, hist);
    }
    if (state.warmingUp) return [];
    const scored = state.seq - state.warmupBars;
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];

    // --- hourly risk exits ---------------------------------------------
    const exiting = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n || pos.cost === 0n) continue;
      const value = state.value(symbol, pos.qty);
      const ratio = Number(value) / Number(pos.cost);
      const peak = Math.max(peakRatio.get(symbol) ?? ratio, ratio);
      peakRatio.set(symbol, peak);
      const stopped = ratio - 1 <= STOP;
      const trailed = peak - 1 >= TRAIL_ARM && ratio <= peak * (1 - TRAIL_GIVEBACK);
      if (stopped || trailed) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        exiting.add(symbol);
        peakRatio.delete(symbol);
      }
    }
    if (orders.length > 0) {
      ordersSent += orders.length;
      return orders; // buys wait for the next bar, funded by these sells
    }

    // --- buys queued by the previous bar's rebalance --------------------
    if (pendingBuys !== null) {
      const queue = pendingBuys;
      pendingBuys = null;
      let budget = state.cash;
      for (const target of queue) {
        const held = state.positions.get(target.symbol);
        const heldValue = held ? state.value(target.symbol, held.qty) : 0n;
        const wanted = (target.capBps * state.equity) / 10000n;
        if (heldValue > wanted / 2n) continue; // already sized; avoid fee churn
        let spend = wanted - heldValue;
        const room = state.weightRoom(target.symbol);
        if (spend > room) spend = room;
        if (spend > budget) spend = budget;
        if (spend < minNotional) continue;
        // Keep a small cash buffer for fees on later orders.
        if (spend > (state.cash * 98n) / 100n && queue.length > 1) spend = (state.cash * 98n) / 100n;
        if (spend < minNotional) continue;
        orders.push({ side: 'buy', symbol: target.symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
        budget -= spend;
      }
      ordersSent += orders.length;
      return orders;
    }

    // --- guardrail insurance --------------------------------------------
    if (!forced && scored >= FORCE_BAR && ordersSent < 10) {
      forced = true;
      const ranked = rank(symbols);
      const targets = ranked.slice(0, 2).map((r) => ({ symbol: r.symbol, capBps: FORCE_CAP_BPS }));
      const sells: OrderInput[] = [];
      for (const [symbol, pos] of state.positions) {
        if (pos.qty > 0n && !targets.some((t) => t.symbol === symbol)) {
          sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
          peakRatio.delete(symbol);
        }
      }
      pendingBuys = targets;
      ordersSent += sells.length;
      return sells;
    }

    // --- scheduled rebalance ---------------------------------------------
    if (scored < REBALANCE_EVERY || scored % REBALANCE_EVERY !== 0) return [];
    const ranked = rank(symbols);
    if (ranked.length === 0) return [];
    const positive = ranked.filter((r) => r.score > 0.005);
    const breadth = positive.length / ranked.length;
    const keep = positive.length === 0 ? [] : positive.slice(0, breadth >= 0.5 ? 4 : 2);
    // Total exposure stays under 95% of equity however the caps land.
    const targets = keep.map((r) => ({
      symbol: r.symbol,
      capBps: keep.length > 0 && r.capBps > 9500n / BigInt(keep.length) ? 9500n / BigInt(keep.length) : r.capBps,
    }));
    const sells: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      if (pos.qty > 0n && !targets.some((t) => t.symbol === symbol)) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        peakRatio.delete(symbol);
      }
    }
    pendingBuys = targets;
    ordersSent += sells.length;
    return sells;
  },
});
