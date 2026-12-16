// SPDX-License-Identifier: MIT
// Washout-rebound rotator for the agent-fun/bars-replay/v1 hourly Solana bars harness.
//
// Idea, in one paragraph: on 1h crypto bars the 12-24h move tends to mean-revert
// while the last 1-3h move slightly persists, so this bot buys assets that have
// washed out over the past 12 hours *and* have started bouncing in the last
// 3 hours, sizes them by inverse realised volatility, and lets cash be a real
// position when breadth is poor. Exposure follows the market regime (median
// 12h return across the universe): full in a broad uptrend or on a washout
// bounce, light in a broad decline. A drawdown brake cuts exposure at -7%
// from the equity peak and exits to cash at -13% with a 12-bar cooldown, far
// inside the 25% guardrail. Rebalancing happens every 6 bars with a wide
// no-trade band and partial adjustment, so turnover (and the 10bps fee +
// 5bps slippage + pool impact on every fill) stays low. Everything is a pure
// function of the bars received: no clock, no randomness, no network, so the
// two grading executions produce byte-identical action logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- tuning constants (chosen for robustness across regimes, not fit to one window)
const REBALANCE_EVERY = 6; // bars between target-weight recomputations
const TOP_N = 4; // most positions held at once (cap is 25% weight each)
const BASE_EXPOSURE = 0.78; // invested fraction before regime scaling
const NO_TRADE_BAND = 0.1; // ignore target changes smaller than 10% of equity
const PARTIAL_STEP = 0.45; // move only part-way to target each rebalance
const MIN_TRADE_FRAC = 0.04; // never place an order under 4% of equity
const DIP_WEIGHT = 1.4; // score weight on the 12h washout depth
const BOUNCE_WEIGHT = 0.7; // score weight on the 1-3h bounce confirmation
const TREND_WEIGHT = 0.35; // score weight on the 24h trend (avoid dead assets)
const DD_SOFT = 0.07; // halve exposure beyond this drawdown from peak
const DD_HARD = 0.13; // exit to cash beyond this drawdown from peak
const COOLDOWN_BARS = 12; // bars spent mostly in cash after a hard brake
const MAX_SLIPPAGE_BPS = 250; // generous bound: hourly moves dwarf the 15bps modelled cost

interface AssetView {
  symbol: string;
  closes: number[]; // oldest..newest, only bars this run has seen
}

const history = new Map<string, number[]>();
let peakEquity = 0;
let cooldownUntilSeq = -1;
let fillsSeen = 0;
let starterPlaced = false;

function pushBar(symbol: string, close: bigint): void {
  let arr = history.get(symbol);
  if (arr === undefined) {
    arr = [];
    history.set(symbol, arr);
  }
  arr.push(Number(close));
  if (arr.length > 96) arr.shift();
}

/** Simple return over the last `hours` bars, or null when history is too short. */
function retOver(closes: number[], hours: number): number | null {
  if (closes.length <= hours) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - hours]!;
  return then > 0 ? now / then - 1 : null;
}

/** Realised hourly volatility (stdev of log returns) over up to 12 bars. */
function realisedVol(closes: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 12); i < closes.length; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 3) return 0.008;
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const variance = rets.reduce((s, x) => s + (x - mean) * (x - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0035);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

interface Scored {
  symbol: string;
  score: number;
  vol: number;
  r6: number;
  r12: number;
}

function scoreAssets(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const symbol of state.symbols.keys()) {
    const closes = history.get(symbol) ?? [];
    const r1 = retOver(closes, 1);
    const r3 = retOver(closes, 3);
    const r6 = retOver(closes, 6);
    if (r6 === null) continue;
    const r12 = retOver(closes, 12) ?? r6 * 1.4;
    const r24 = retOver(closes, 24) ?? r12;
    // Depth below the trailing 24h high: a deep hole with no bounce is a
    // falling knife, not a washout, so penalise only the excess beyond 9%.
    const window = closes.slice(-24);
    const fromHigh = closes[closes.length - 1]! / Math.max(...window) - 1;
    let score =
      DIP_WEIGHT * -r12 +
      BOUNCE_WEIGHT * (1.5 * (r3 ?? 0) + (r1 ?? 0)) +
      TREND_WEIGHT * r24 -
      0.25 * Math.max(0, -fromHigh - 0.09);
    // Still accelerating down over 3h with no green hour: stand aside.
    if (r3 !== null && r3 < -0.025 && !(r1 !== null && r1 > 0.002)) score -= 0.06;
    out.push({ symbol, score, vol: realisedVol(closes), r6, r12 });
  }
  return out;
}

/** Regime-scaled invested fraction: breadth and median trend set the throttle. */
function targetExposure(scored: Scored[], drawdown: number, seq: number): number {
  const breadth = scored.filter((s) => s.r6 > 0).length / scored.length;
  const med6 = median(scored.map((s) => s.r6));
  const med12 = median(scored.map((s) => s.r12));
  let exposure = BASE_EXPOSURE * (0.5 + 0.5 * breadth);
  if (med12 > 0.02) exposure = Math.min(0.97, exposure * 1.3); // broad uptrend: ride it
  if (med12 < -0.03) exposure *= 0.6; // broad decline: cash is a position
  if (med6 < -0.02) exposure *= 0.6; // still falling right now: wait
  if (med12 < -0.04 && med6 > 0) exposure = Math.min(0.95, exposure * 1.6); // washout bounce
  if (drawdown > DD_SOFT) exposure *= 0.55;
  if (seq < cooldownUntilSeq) exposure = Math.min(exposure, 0.3);
  return exposure;
}

/** Target weights: top scorers, inverse-vol sized, each capped at the 25% harness cap. */
function targetWeights(scored: Scored[], exposure: number): Map<string, number> {
  const ranked = [...scored].sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const picks = ranked.slice(0, TOP_N).filter((s) => s.score > -0.005);
  const weights = new Map<string, number>();
  if (picks.length === 0) return weights;
  const invTotal = picks.reduce((sum, s) => sum + 1 / s.vol, 0);
  for (const pick of picks) {
    weights.set(pick.symbol, Math.min(0.25, (exposure * (1 / pick.vol)) / invTotal));
  }
  return weights;
}

/**
 * Turn target weights into orders. Sells are emitted before buys (a sell's
 * proceeds cannot fund a same-reply buy, so buys are sized against cash on
 * hand), changes inside the no-trade band are skipped, and every order is
 * clipped by the harness weight room and the minimum notional.
 */
function ordersForTargets(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  if (equity <= 0) return [];
  const minNotional = Number(state.hello.fees.min_notional_quote_units);
  const orders: OrderInput[] = [];
  let cashLeft = Number(state.cash);

  const desired = new Map<string, number>();
  for (const symbol of state.symbols.keys()) {
    const held = state.positions.get(symbol);
    const heldValue = held ? Number(state.value(symbol, held.qty)) : 0;
    const currentWeight = heldValue / equity;
    const targetWeight = targets.get(symbol) ?? 0;
    const stepped =
      Math.abs(targetWeight - currentWeight) < NO_TRADE_BAND
        ? currentWeight
        : currentWeight + (targetWeight - currentWeight) * PARTIAL_STEP;
    desired.set(symbol, stepped * equity - heldValue);
  }

  // Sells first: trim or exit anything above its stepped target.
  for (const [symbol, diff] of desired) {
    if (diff >= 0) continue;
    const held = state.positions.get(symbol);
    if (!held || held.qty === 0n) continue;
    const heldValue = Number(state.value(symbol, held.qty));
    const sellValue = Math.min(-diff, heldValue);
    if (sellValue < Math.max(minNotional, equity * MIN_TRADE_FRAC)) continue;
    const qty =
      sellValue >= heldValue * 0.98
        ? held.qty
        : (held.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(heldValue)));
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }

  // Buys second, largest gap first, never spending cash we do not hold.
  const buyGaps = [...desired.entries()]
    .filter(([, diff]) => diff > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  for (const [symbol, diff] of buyGaps) {
    const room = Number(state.weightRoom(symbol));
    const spend = Math.min(diff, room, cashLeft * 0.995);
    if (spend < Math.max(minNotional, equity * MIN_TRADE_FRAC)) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashLeft -= spend;
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  for (const bar of batch.bars) pushBar(bar.symbol, BigInt(bar.c));
  fillsSeen += batch.fills.filter((f) => f.status === 'filled').length;
  if (state.warmingUp) return [];

  const equity = Number(state.equity);
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  const seq = state.seq - state.warmupBars;

  // First tradable bar: no history yet, so take a defensive starter basket in
  // the lowest-volatility majors rather than sitting in cash while the window
  // runs. The first real rebalance at bar 6 re-aims it with actual signals.
  if (!starterPlaced) {
    starterPlaced = true;
    const starter = new Map<string, number>([
      ['SOL', 0.15],
      ['WETH', 0.15],
      ['JITOSOL', 0.1],
    ]);
    return ordersForTargets(state, starter);
  }

  // Hard drawdown brake: exit everything, cool down, then re-enter small.
  if (drawdown > DD_HARD && seq >= cooldownUntilSeq) {
    cooldownUntilSeq = seq + COOLDOWN_BARS;
    return ordersForTargets(state, new Map());
  }

  // Guardrail insurance: the entry needs at least 8 trades. Rotation normally
  // clears that many times over, but if fills are somehow scarce late in the
  // window, force one small rotation into the best scorer.
  if (seq >= 48 && fillsSeen < 8 && seq % REBALANCE_EVERY === 0) {
    const scored = scoreAssets(state);
    if (scored.length > 0) {
      const best = [...scored].sort((a, b) => b.score - a.score)[0]!;
      return ordersForTargets(state, new Map([[best.symbol, 0.2]]));
    }
  }

  if (seq < REBALANCE_EVERY || seq % REBALANCE_EVERY !== 0) return [];
  const scored = scoreAssets(state);
  if (scored.length === 0) return [];
  const exposure = targetExposure(scored, drawdown, seq);
  return ordersForTargets(state, targetWeights(scored, exposure));
}

await runBars({ onBatch });
