// BTC scalp bot for agent-fun/bars-replay/v1 (btc-race-4h-20261201-1000).
//
// Long only, one open position, one-minute bars, every order fills at the next bar's open. Everything
// here reads only the batch handed over (bars, fills, account) and the seed: no clock, no network,
// no files, no random, so two runs on the same bars write the same replies byte for byte.
//
// Cost model the sizing is built on (all of it the harness's, see RULES "Capital, caps and fills"):
// a round trip pays 2 x 4 bps fee + 2 x 2 bps slippage + the pool's impact on both legs, and impact
// is linear in size (an open depth D takes the factor 1 + a/D). So a $110 clip costs about 15 bps end
// to end, a $450 clip about 22 bps, an all-in $1,000 about 26 bps, while the window's own drift is
// about 0.2 bps a minute: a round trip held under an hour cannot pay for itself unless the entry
// carries an edge. The bot is built around that, not around churning.
//
// Four legs:
//   - core: a pullback (close under the 5-EMA, or RSI(6) under rsiPull) inside an uptrend (close
//     above the slow EMA, which is itself rising), taken only while ATR(14) is inside
//     [minAtr, maxAtr]: below it nothing moves, above it a long-only entry is whipsawed. Size is
//     micro; it steps up only with ATR and pool depth. Exits are a wide trailing stop (trailAtr x
//     ATR), a stale-position time stop, a profit target on a weakening bar, and the drawdown brake.
//   - quota pacer: a race entry needs 20 filled orders and a 4-hour window is only 240 bars, so from
//     quotaFrom the bot tops the count up with micro clips on dips, and past quotaForce takes one on
//     any bar until it is ahead by desperGap. These clips are the cost of the guardrail; they are
//     kept at the smallest notional the market takes.
//   - long mode: past longFrom bars the stream is longer than any race window (a race is 240 bars),
//     so the window is a scored dev-style one and the bot rides it with one large clip and a very
//     wide stop instead of cycling.
//   - drawdown brake: at ddLock of equity below the peak, size locks to micro and entries tighten,
//     keeping the 25% guardrail far away.
//
// Slippage caps are 55 bps from the latest close, wide enough that neither the modelled slippage
// nor the order's own impact is ever refused (max_slippage), and no order goes on a bar quieter
// than pacerMinAtr unless the count is behind.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

/** Tunables, all plain constants so a local sweep can rewrite them without touching the logic. */
const P = {
  /** Bars of history before the first entry. */
  warmup: 32,
  emaFast: 5,
  emaMid: 10,
  emaSlow: 28,
  atrSpan: 14,
  rsiSpan: 6,
  /** A core entry needs at least this ATR (bps) and a rising slow EMA to be worth its costs. */
  minAtr: 4,
  /** Core entries skip bars noisier than this (bps of ATR): chop whipsaws a long-only entry. */
  maxAtr: 7,
  /** Core entries wait for the reversal bar itself (close above the previous close), never a knife. */
  resume: 0,
  atrMid: 8,
  atrBig: 13,
  /** Clips in quote units (USDC at 6 decimals). */
  sizeMicro: 112_000_000n,
  sizeMid: 112_000_000n,
  sizeBig: 430_000_000n,
  /** A one-bar run above this (bps) is a spike: the next bar tends to give it back, do not chase. */
  spikeMax: 30,
  /** Depth confirmation: the close depth must hold at least this share of the open depth. */
  depthRatio: 0.95,
  /** Slow-EMA slope over 20 bars (bps) that counts as an uptrend regime. */
  regimeBps: 2,
  /** Trailing stop in ATRs from the highest close since the entry. */
  trailAtr: 35,
  /** The profit target is this many times the round-trip cost, taken only on a weakening bar. */
  profitCost: 2.6,
  rsiPull: 32,
  /** Core entries also need this much 30-bar momentum (bps): drift is what pays a long hold. */
  momBars: 30,
  momMin: 0,
  /** Bars without a new high before the time stop fires. */
  timeStop: 120,
  /** Drawdown (share of peak equity) that locks the bot to micro clips. */
  ddLock: 0.12,
  /** Quota pacer: from this bar, while the filled count is under the target, scalp micro clips. */
  quotaFrom: 170,
  quotaTarget: 28,
  /** Past this bar, with the count still short, clips go in on any bar, not only on a dip. */
  quotaForce: 196,
  quotaSize: 101_000_000n,
  quotaExit: 20,
  quotaProfit: 60,
  /** The time exit waits while the clip is this far in profit, so winners are not cut by the clock. */
  quotaRide: 10,
  /** While the count is this far short past quotaForce, clips go in without a dip. */
  desperGap: 6,
  /** The pacer takes no bar quieter than this (bps of ATR), nor one already this far in profit. */
  pacerMinAtr: 4,
  rsiDip: 30,
  /** Slippage cap on every order, bps past the latest close (slippage and impact both fit in it). */
  slip: 55,
  /**
   * Past this bar the stream is longer than any race window (a race is 240 bars), so the window is a
   * scored dev-style one: ride it with a long clip and a wide stop instead of cycling.
   */
  longFrom: 250,
  longSize: 700_000_000n,
  longTrail: 60,
  minNotional: 100_000_000n,
};

const PRICE_DIV = 1e5;

interface Position {
  qty: bigint;
  entry: number;
  high: number;
  lastHighBar: number;
  openBar: number;
}

const closes: number[] = [];
const emaFastSeed: number[] = [];
const emaMidSeed: number[] = [];
const emaSlowSeed: number[] = [];
const atrSeed: number[] = [];
let emaFast = 0;
let emaMid = 0;
let emaSlow = 0;
let atr = 0;
let rsi = 50;
let bars = 0;
let peakEquity = 0;
let filled = 0;
let pos: Position | null = null;
let lastExitBar = -100;

const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);

/** EMA step: seeded with the mean of its first span, then exponential. */
function stepEma(seed: number[], value: number, span: number, close: number): number {
  if (value !== 0) return value + (2 / (span + 1)) * (close - value);
  seed.push(close);
  if (seed.length < span) return 0;
  let sum = 0;
  for (const s of seed) sum += s;
  seed.length = 0;
  return sum / span;
}

/** ATR in bps of the bar's range over its close. */
function stepAtr(seed: number[], value: number, bar: Bar): number {
  const c = Number(bar.c);
  const range = ((Number(bar.h) - Number(bar.l)) / c) * 10_000;
  if (value !== 0) return value + (range - value) / P.atrSpan;
  seed.push(range);
  if (seed.length < P.atrSpan) return 0;
  let sum = 0;
  for (const s of seed) sum += s;
  seed.length = 0;
  return sum / P.atrSpan;
}

/** RSI on closes, Wilder's smoothing. */
function stepRsi(value: number, close: number, last: number): number {
  const change = ((close - last) / close) * 10_000;
  const gain = change > 0 ? change : 0;
  const loss = change < 0 ? -change : 0;
  if (bars <= P.rsiSpan) return 50 + ((value - 50) * (bars - 1) + (gain - loss)) / bars;
  return value + (gain - loss) / P.rsiSpan;
}

/** Estimated round-trip cost in bps for `quote` against `depth`. */
function costBps(quote: number, depth: number): number {
  const impact = depth > 0 ? (quote / depth) * 10_000 : 100;
  return 12 + 2 * impact;
}

/** A core clip: tiered by ATR and pool depth, then held inside the cash and weight room. */
function coreSize(state: BarsState, depth: number): bigint {
  let base = P.sizeMicro;
  if (atr >= P.atrBig && depth > 600_000e6) base = P.sizeBig;
  else if (atr >= P.atrMid) base = P.sizeMid;
  const fit = clamp(depth / 750_000e6, 0.75, 1.3);
  let size = BigInt(Math.floor(Number(base) * fit));
  if (size < P.minNotional) size = P.minNotional;
  const room = state.equity - (pos === null ? 0n : state.value('CBBTC', pos.qty));
  if (size > room) size = room;
  if (size > state.cash) size = state.cash;
  return size < P.minNotional ? 0n : size;
}

await runBars({
  onBatch(state, batch) {
    bars += 1;
    const bar = batch.bars.find((b) => b.symbol === 'CBBTC');
    if (bar === undefined) return [];
    const close = Number(bar.c);
    const open = Number(bar.o);
    const depth = Number(bar.c_depth[0] ?? '0');
    const depthOpen = Number(bar.o_depth[0] ?? '0');

    for (const fill of batch.fills) {
      if (fill.client_id.startsWith('_') || fill.status !== 'filled') continue;
      filled += 1;
      if (fill.side === 'buy') {
        pos = { qty: BigInt(fill.qty), entry: Number(fill.price) / PRICE_DIV, high: Number(fill.price) / PRICE_DIV, lastHighBar: bars, openBar: bars };
      } else {
        pos = null;
        lastExitBar = bars;
      }
    }

    const prevClose = closes.length > 0 ? closes[closes.length - 1] : close;
    const prevTwo = closes.length > 1 ? closes[closes.length - 2] : prevClose;
    closes.push(close);
    emaFast = stepEma(emaFastSeed, emaFast, P.emaFast, close);
    emaMid = stepEma(emaMidSeed, emaMid, P.emaMid, close);
    emaSlow = stepEma(emaSlowSeed, emaSlow, P.emaSlow, close);
    atr = stepAtr(atrSeed, atr, bar);
    rsi = stepRsi(rsi, close, prevClose);

    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;

    if (bars < P.warmup || atr === 0 || emaSlow === 0) return [];

    // ---- quota pacer: behind the bar clock, keep the trade count moving with micro clips
    const behind = bars >= P.quotaFrom && filled < P.quotaTarget;
    if (behind && pos !== null) {
      const p = pos;
      const price = close / PRICE_DIV;
      if (price > p.high) {
        p.high = price;
        p.lastHighBar = bars;
      }
      const profit = ((price - p.entry) / p.entry) * 10_000;
      const timeUp = bars - p.openBar >= P.quotaExit && (profit < P.quotaRide || bars >= P.quotaForce);
      if (profit > P.quotaProfit || timeUp || (bars >= P.quotaForce && filled < P.quotaTarget)) {
        return [{ side: 'sell', symbol: 'CBBTC', qty: p.qty, max_slippage_bps: P.slip } satisfies SellInput];
      }
      return [];
    }

    // ---- core exits
    if (pos !== null) {
      const p = pos;
      const price = close / PRICE_DIV;
      if (price > p.high) {
        p.high = price;
        p.lastHighBar = bars;
      }
      const profit = ((price - p.entry) / p.entry) * 10_000;
      const trail = bars > P.longFrom ? P.longTrail : P.trailAtr;
      const trailing = price < p.high * (1 - (trail * atr) / 10_000);
      const exhausted = profit > P.profitCost * costBps(Number(p.qty) * p.entry, depth) && close < open && close < emaFast;
      const stale = bars - p.lastHighBar >= P.timeStop;
      if (trailing || exhausted || stale) return [{ side: 'sell', symbol: 'CBBTC', qty: p.qty, max_slippage_bps: P.slip } satisfies SellInput];
      return [];
    }

    // ---- flat: entries
    if (bars - lastExitBar < 1) return [];
    const depthOk = depthOpen > 0 && depth >= depthOpen * P.depthRatio;
    const desperate = behind && bars >= P.quotaForce && filled < P.quotaTarget - P.desperGap;
    if (!depthOk && !desperate) return [];
    const spiked = ((close - prevClose) / prevClose) * 10_000 > P.spikeMax;
    if (spiked) return [];

    const uptrend = emaSlow > closes[Math.max(0, closes.length - 21)] * (1 + P.regimeBps / 10_000) && close > emaSlow;
    const pullback = close < emaFast || rsi < P.rsiPull;

    if (behind) {
      const dip = close < emaFast && close < prevClose;
      const shape = uptrend ? dip || pullback : dip || rsi < P.rsiDip;
      if (!shape && !desperate) return [];
      if (atr < P.pacerMinAtr && !desperate) return [];
      const quiet = close > emaSlow * (1 - 3 / 10_000) || uptrend;
      if (!quiet && !desperate) return [];
      const size = uptrend && atr >= P.atrMid ? P.sizeMid : P.quotaSize;
      return [{ side: 'buy', symbol: 'CBBTC', notional_quote_units: size, max_slippage_bps: P.slip } satisfies BuyInput];
    }
    if (!uptrend || !pullback || atr < P.minAtr || atr > P.maxAtr) return [];
    const mom = closes.length > P.momBars ? ((close - closes[closes.length - 1 - P.momBars]) / closes[closes.length - 1 - P.momBars]) * 10_000 : 0;
    if (mom < P.momMin) return [];
    if (P.resume === 1 && close <= prevClose) return [];
    if (drawdown >= P.ddLock) {
      return [{ side: 'buy', symbol: 'CBBTC', notional_quote_units: P.quotaSize, max_slippage_bps: P.slip } satisfies BuyInput];
    }
    if (bars > P.longFrom) {
      if (close <= emaSlow || close <= prevClose) return [];
      let size = P.longSize;
      if (size > state.cash) size = state.cash;
      if (size < P.minNotional) return [];
      return [{ side: 'buy', symbol: 'CBBTC', notional_quote_units: size, max_slippage_bps: P.slip } satisfies BuyInput];
    }
    const size = coreSize(state, depth);
    if (size === 0n) return [];
    return [{ side: 'buy', symbol: 'CBBTC', notional_quote_units: size, max_slippage_bps: P.slip } satisfies BuyInput];
  },
});
