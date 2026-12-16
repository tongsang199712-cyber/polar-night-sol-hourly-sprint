// Polar Night SOL Hourly Sprint — washout-reclaim bot (bars-replay/v1, hourly bars).
//
// Idea: on hourly Solana bars the repeatable edge in a 3-day window is not chasing
// strength (fees + 1-bar latency eat it) but buying capitulation after it turns.
// A name that has washed out at least 4% from its trailing 27-hour high and then
// prints a green reclaim bar (close above the prior close, above its own open,
// and above the close two bars back) has sellers exhausted and short-horizon
// momentum flipping up. We buy only that turn, never the falling knife itself.
//
// Risk and cost discipline, all deterministic (no clock, no randomness):
//   - At most 3 names, each capped by the harness 25% weight cap and scaled by
//     12-hour realized volatility (calmer names get the full slice, wild names
//     a smaller one), so one jumpy meme cannot dominate the book.
//   - Entries are staged: 65% now, 35% next bar only if the reclaim holds
//     (close not below the prior close). A failed turn costs the small tranche.
//   - Exits: -3% stop, +8% take-profit, 2% trailing stop once up 1%, 24-bar
//     time stop. A position that reaches +3% converts to a trend hold: the
//     take-profit lifts, the trail widens to 3.5% and the time stop stretches
//     to 36 bars, so a real second leg is ridden instead of clipped.
//   - Portfolio guard: equity drawdown past 6% halves new sizes; past 10%
//     everything is sold and entries pause until equity recovers to within
//     6% of its peak. The guardrail allows 25%; we stay far inside it.
//   - Turnover guard: a name sold is benched for 6 bars, sells and buys never
//     share a reply (proceeds land next bar anyway), and a buy is skipped
//     when its modelled pool impact exceeds 40 bps.
//   - Trade-pace probe: the contest needs at least 8 trades. If by bar 48 the
//     washout sleeve has not produced them, small 5% mini-reclaim probes
//     (down 1.8% from the 12-hour high, same green turn) fill the pace; they
//     exit fast (-1.5% / +3% / 8 bars). Late in the window the probe's
//     washout bar relaxes so the pace is met even in a quiet tape.
//
// Prices are handled as scaled integers from the SDK; returns use exact
// cross-multiplication where a comparison decides an order, floats only for
// volatility sizing and drawdown bookkeeping.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const HI_BARS = 27; // trailing window for the washout high
const DD_MIN_BPS = 400; // washed out at least 4% from that high
const MAX_NAMES = 3;
const BASE_WEIGHT_BPS = 2500; // full slice before volatility scaling (the cap)
const STOP_BPS = 300;
const TAKE_BPS = 1000;
const TRAIL_BPS = 200;
const TRAIL_ARM_BPS = 100; // trail arms once up 1%
const CONVERT_BPS = 300; // at +3% a dip becomes a trend hold
const CONVERT_TRAIL_BPS = 350;
const TIME_STOP = 24;
const CONVERT_TIME_STOP = 36;
const COOLDOWN = 6;
const STAGE2_BPS = 2500; // 25% of the slice held for the next bar
const MAX_IMPACT_BPS = 40n;
const MAX_SLIPPAGE_BPS = 250;
const DD_HALVE = 0.06;
const DD_FLAT = 0.10;
const PROBE_FROM = 48;
const PROBE_EVERY = 5;
const PROBE_WEIGHT_BPS = 500;
const PROBE_DD_BPS = 180;

interface Track {
  closes: number[]; // close prices as floats (scaled), by batch index in arrival order
  opens: number[];
  entryBar: number; // seq the position was first seen held, -1 when flat
  peak: number; // highest close while held
  converted: boolean;
  probe: boolean;
  lastExit: number;
  stage2: bigint; // quote units reserved for the staged add, 0n when none
}

const tracks = new Map<string, Track>();
let trades = 0;
let equityPeak = 0;
let paused = false;
let nextProbe = PROBE_FROM;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], opens: [], entryBar: -1, peak: 0, converted: false, probe: false, lastExit: -1000, stage2: 0n };
    tracks.set(symbol, t);
  }
  return t;
}

/** Price of a scaled integer at the symbol's price_scale, as a float. */
function px(state: BarsState, symbol: string, scaled: bigint): number {
  const s = state.symbols.get(symbol)!;
  return Number(scaled) / 10 ** s.price_scale;
}

/** 12-bar realized volatility of hourly log-ish returns (simple returns), floored. */
function vol12(t: Track): number {
  const c = t.closes;
  if (c.length < 13) return 0.0095;
  const rs: number[] = [];
  for (let i = c.length - 12; i < c.length; i++) rs.push(c[i]! / c[i - 1]! - 1);
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const varr = rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length;
  return Math.max(Math.sqrt(varr), 0.003);
}

/** Volatility-scaled slice in quote units, capped by the weight room and cash. */
function slice(state: BarsState, symbol: string, scale: number): bigint {
  const t = track(symbol);
  const w = Math.min(BASE_WEIGHT_BPS, Math.max(2000, (BASE_WEIGHT_BPS * 0.0095) / vol12(t))) * scale;
  let amt = (state.equity * BigInt(Math.round(w))) / BPS;
  const room = state.weightRoom(symbol);
  if (amt > room) amt = room;
  if (amt > state.cash) amt = state.cash;
  return amt;
}

function buyable(state: BarsState, symbol: string, amt: bigint): boolean {
  if (amt < BigInt(state.hello.fees.min_notional_quote_units)) return false;
  const impact = state.impactBps(symbol, amt);
  return impact === null || impact <= MAX_IMPACT_BPS;
}

/** Green reclaim: close above prior close, above its open, above close 2 bars back. */
function greenReclaim(t: Track): boolean {
  const c = t.closes;
  const o = t.opens;
  const n = c.length;
  if (n < 3) return false;
  return c[n - 1]! > c[n - 2]! && c[n - 1]! > o[n - 1]! && c[n - 1]! > c[n - 3]!;
}

/** Drawdown in bps from the highest close of the last `bars` closes (incl. current). */
function ddBps(t: Track, bars: number): number {
  const c = t.closes;
  const from = Math.max(0, c.length - 1 - bars);
  let hi = 0;
  for (let i = from; i < c.length; i++) if (c[i]! > hi) hi = c[i]!;
  if (hi <= 0) return 0;
  return Math.round((1 - c[c.length - 1]! / hi) * 10_000);
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    // Record this bar's prices and refresh position tracking.
    for (const { symbol } of state.hello.symbols) {
      const t = track(symbol);
      const bar = state.latest.get(symbol);
      if (bar !== undefined && bar.t === batch.t) {
        t.closes.push(px(state, symbol, BigInt(bar.c)));
        t.opens.push(px(state, symbol, BigInt(bar.o)));
      } else if (t.closes.length > 0) {
        t.closes.push(t.closes[t.closes.length - 1]!);
        t.opens.push(t.opens[t.opens.length - 1]!);
      } else {
        t.closes.push(0);
        t.opens.push(0);
      }
      const held = state.positions.has(symbol);
      if (held && t.entryBar < 0) {
        t.entryBar = seq;
        t.peak = t.closes[t.closes.length - 1]!;
      }
      if (held) t.peak = Math.max(t.peak, t.closes[t.closes.length - 1]!);
      if (!held) {
        t.entryBar = -1;
        t.converted = false;
        t.probe = false;
        t.stage2 = 0n;
      }
    }

    const equity = Number(state.equity);
    if (equity > equityPeak) equityPeak = equity;
    const edd = equityPeak > 0 ? 1 - equity / equityPeak : 0;
    if (edd > DD_FLAT) paused = true;
    if (paused && edd < DD_HALVE) paused = false;

    // --- exits first; sells never share a reply with buys ---
    const sells: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const t = track(symbol);
      const value = state.value(symbol, pos.qty);
      const retBps = pos.cost > 0n ? Number(((value - pos.cost) * BPS) / pos.cost) : 0;
      if (!t.probe && retBps >= CONVERT_BPS) t.converted = true;
      const close = t.closes[t.closes.length - 1]!;
      const trailBps = t.probe ? 150 : t.converted ? CONVERT_TRAIL_BPS : TRAIL_BPS;
      const fromPeakBps = t.peak > 0 ? Math.round((1 - close / t.peak) * 10_000) : 0;
      const heldBars = t.entryBar >= 0 ? seq - t.entryBar : 0;
      const stop = t.probe ? 150 : STOP_BPS;
      const take = t.probe ? 300 : t.converted ? Number.MAX_SAFE_INTEGER : TAKE_BPS;
      const tstop = t.probe ? 8 : t.converted ? CONVERT_TIME_STOP : TIME_STOP;
      const exit =
        edd > DD_FLAT ||
        retBps <= -stop ||
        retBps >= take ||
        (retBps > TRAIL_ARM_BPS && fromPeakBps >= trailBps) ||
        heldBars >= tstop;
      if (exit) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        t.lastExit = seq;
        t.stage2 = 0n;
      }
    }
    if (sells.length > 0) {
      trades += sells.length;
      return sells;
    }
    if (paused || state.warmingUp) return [];

    const scale = edd > DD_HALVE ? 0.5 : 1;

    // --- staged adds: the reserved 35% lands only if the reclaim held ---
    const adds: OrderInput[] = [];
    for (const [symbol] of state.positions) {
      const t = track(symbol);
      if (t.stage2 > 0n) {
        const c = t.closes;
        if (c[c.length - 1]! >= c[c.length - 2]!) {
          const amt = t.stage2 > state.cash ? state.cash : t.stage2;
          if (buyable(state, symbol, amt)) {
            adds.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
        t.stage2 = 0n;
      }
    }
    if (adds.length > 0) {
      trades += adds.length;
      return adds;
    }

    // --- washout-reclaim entries ---
    const heldCount = state.positions.size;
    if (heldCount < MAX_NAMES) {
      const cand: { symbol: string; dd: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (state.positions.has(symbol)) continue;
        const t = track(symbol);
        if (t.closes.length <= HI_BARS) continue;
        if (seq - t.lastExit < COOLDOWN) continue;
        const dd = ddBps(t, HI_BARS);
        if (dd >= DD_MIN_BPS && greenReclaim(t)) cand.push({ symbol, dd });
      }
      cand.sort((a, b) => b.dd - a.dd || (a.symbol < b.symbol ? -1 : 1));
      const buys: OrderInput[] = [];
      for (const { symbol } of cand.slice(0, MAX_NAMES - heldCount)) {
        const full = slice(state, symbol, scale);
        if (!buyable(state, symbol, full)) continue;
        const first = (full * (BPS - BigInt(STAGE2_BPS))) / BPS;
        if (!buyable(state, symbol, first)) continue;
        track(symbol).stage2 = full - first;
        buys.push({ side: 'buy', symbol, notional_quote_units: first, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      if (buys.length > 0) {
        trades += buys.length;
        return buys;
      }
    }

    // --- trade-pace probe: meet the 8-trade guardrail without chasing ---
    if (trades < 9 && seq >= nextProbe && seq >= PROBE_FROM) {
      nextProbe = seq + PROBE_EVERY;
      const relax = seq >= 60 ? 0 : PROBE_DD_BPS;
      const cand: { symbol: string; dd: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (state.positions.has(symbol)) continue;
        const t = track(symbol);
        if (t.closes.length < 13) continue;
        if (seq - t.lastExit < 3) continue;
        const dd = ddBps(t, 12);
        if (dd >= relax && greenReclaim(t)) cand.push({ symbol, dd });
      }
      cand.sort((a, b) => b.dd - a.dd || (a.symbol < b.symbol ? -1 : 1));
      const pick = cand[0];
      if (pick !== undefined) {
        let amt = (state.equity * BigInt(PROBE_WEIGHT_BPS)) / BPS;
        if (scale < 1) amt = amt / 2n;
        const room = state.weightRoom(pick.symbol);
        if (amt > room) amt = room;
        if (buyable(state, pick.symbol, amt)) {
          track(pick.symbol).probe = true;
          trades += 1;
          return [{ side: 'buy', symbol: pick.symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }
    return [];
  },
});
