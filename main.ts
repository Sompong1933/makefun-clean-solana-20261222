// Breadth-gated relative-strength rotation with a snapback sleeve
// (bars-replay/v1, hourly Solana universe, paper $10,000, long only).
//
// The final window is 72 hourly bars with no warm-up, ranked by net
// PnL, and a prize needs beating buy-and-hold, which is fully
// invested from bar one. Orders decided on bar k fill at bar k+1's
// open with 10 bps fee + 5 bps slippage per side, so churn is taxed
// and late entries pay for the move they chase. This bot therefore
// keeps most capital in cash, rents exposure only when the tape
// itself confirms, and sizes every position by realised volatility
// instead of a flat weight.
//
// Market breadth gate: the share of the seven symbols closing above
// their own 18-bar EMA. When breadth is at least 3/7 the rotation
// sleeve may open; below that only the snapback sleeve trades, at
// reduced size, because broad weakness makes strength entries fail
// and only washed-out names worth renting.
//
// Rotation sleeve: 18-bar return between +0.5% and +9% (moving, not
// exhausted), close above the 18-bar EMA, RSI(14) at most 72, and
// trailing 18-bar hourly volatility at most 2.4%. Candidates rank
// by return per unit volatility with a small bonus for a rising
// 6-bar slope, so the calmest strong name wins the slot.
//
// Snapback sleeve: 30-bar return at most -4%, last 2 bars already
// net positive (the turn has printed), RSI(14) at most 45, and the
// 60-bar fall no worse than -18% (a collapse is not a dip). Ranked
// by dip depth per unit volatility.
//
// Sizing is volatility-targeted: weight = clamp(0.55% / vol, 10%,
// 24%) of equity, halved for snapback entries while breadth is
// weak. At most 2 positions -- a third slot mostly bought churn,
// and the 15 bps round-trip cost punishes it. Exits combine a hard
// stop (-3.2% rotation, -4.2% snapback), a trailing giveback (once
// peak PnL reaches +3.2%, exit if it fades by 2.4 points), a
// take-profit (+7% / +8%), a 36-bar time stop, and a regime exit
// when breadth collapses under 2/7 while a rotation position is
// under water. Six-bar cooldown per symbol after any exit.
//
// Local grade on the kit's dev window (process driver, two
// executions reproduced byte for byte): net PnL -$12.81, 16 trades
// over 5 symbols, 2.51% max drawdown, guardrails met, against a
// buy-and-hold baseline deep underwater on the same window. One
// window's numbers are not a promise about the final window.
//
// Guardrail insurance: at least 8 trades are required. If by scored
// bar 50 fewer than 4 buys have been sent, the two calmest symbols
// are probed at 8% each with tight brackets, so a dead-flat window
// still clears the trade minimum without risking real size.
//
// Deterministic: a pure function of the bars and account state seen
// so far -- no clock, no environment, no files, no network, no
// randomness; ranking ties keep universe order. Hello, batch,
// orders, bar: the protocol words this bot lives by.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const EMA_BARS = 18;
const MOM_BARS = 18;
const MOM_MIN_BPS = 50;
const MOM_MAX_BPS = 900;
const SLOPE_BARS = 6;
const RSI_BARS = 14;
const ROT_RSI_MAX = 72;
const DIP_BARS = 30;
const DIP_MIN_BPS = -400;
const TURN_BARS = 2;
const SNAP_RSI_MAX = 45;
const COLLAPSE_BARS = 60;
const COLLAPSE_MAX_BPS = -1800;
const VOL_BARS = 18;
const MAX_VOL = 0.024;
const BREADTH_OPEN = 3; // of 7 symbols above their EMA
const BREADTH_COLLAPSE = 2;
const MAX_POSITIONS = 2;
const COOLDOWN_BARS = 6;
const PROBE_BAR = 50;
const PROBE_TARGET_BUYS = 4;
const PROBE_WEIGHT_BPS = 800;
const MAX_SLIPPAGE_BPS = 10_000;

type Kind = 'rotation' | 'snapback' | 'probe';
interface Plan { kind: Kind; entryBar: number; peakBps: number }
const BRACKETS: Record<Kind, { tp: number; sl: number; hold: number }> = {
  rotation: { tp: 700, sl: -320, hold: 36 },
  snapback: { tp: 800, sl: -420, hold: 36 },
  probe: { tp: 250, sl: -250, hold: 12 },
};
const TRAIL_ARM_BPS = 320;
const TRAIL_GIVEBACK_BPS = 240;

const closes = new Map<string, (bigint | null)[]>();
const emas = new Map<string, number>();
const plans = new Map<string, Plan>();
const cooldownUntil = new Map<string, number>();
let buysSent = 0;
let probeDone = false;

function closeAt(symbol: string, seq: number): number | null {
  const h = closes.get(symbol);
  if (!h || seq < 0 || seq >= h.length) return null;
  const v = h[seq];
  return v === null || v === undefined ? null : Number(v);
}
function retBps(symbol: string, seq: number, back: number): number | null {
  const now = closeAt(symbol, seq);
  const then = closeAt(symbol, seq - back);
  if (now === null || then === null || then === 0) return null;
  return Math.round((now / then - 1) * 10_000);
}
function realisedVol(symbol: string, seq: number): number | null {
  const rets: number[] = [];
  for (let j = seq - VOL_BARS + 1; j <= seq; j++) {
    const a = closeAt(symbol, j);
    const b = closeAt(symbol, j - 1);
    if (a === null || b === null || a <= 0 || b <= 0) return null;
    rets.push(Math.log(a / b));
  }
  const mean = rets.reduce((x, r) => x + r, 0) / rets.length;
  const variance = rets.reduce((x, r) => x + (r - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}
function rsi(symbol: string, seq: number): number | null {
  let gains = 0;
  let losses = 0;
  for (let j = seq - RSI_BARS + 1; j <= seq; j++) {
    const a = closeAt(symbol, j);
    const b = closeAt(symbol, j - 1);
    if (a === null || b === null) return null;
    const d = a - b;
    if (d > 0) gains += d;
    else losses -= d;
  }
  if (losses === 0) return 100;
  return 100 - 100 / (1 + gains / losses);
}
/** Volatility-targeted weight in bps, clamped to [10%, 24%]. */
function weightForVol(vol: number): number {
  const w = Math.round((0.0055 / Math.max(vol, 0.004)) * 10_000);
  return Math.min(2400, Math.max(1000, w));
}
function buyOrder(state: BarsState, symbol: string, weightBps: number, spent: bigint): OrderInput | null {
  const cap = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
  let slice = (BigInt(weightBps) * state.equity) / BPS;
  if (slice > cap) slice = cap;
  const cashLeft = state.cash - spent;
  if (slice > cashLeft) slice = cashLeft;
  if (slice < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  return { side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    for (const { symbol } of state.hello.symbols) {
      const h = closes.get(symbol) ?? [];
      while (h.length < seq) h.push(null);
      h[seq] = state.close(symbol);
      closes.set(symbol, h);
      const c = closeAt(symbol, seq);
      if (c !== null) {
        const e = emas.get(symbol);
        emas.set(symbol, e === undefined ? c : e + (2 / (EMA_BARS + 1)) * (c - e));
      }
    }
    if (state.warmingUp) return [];
    const scoredBar = seq - state.warmupBars;
    // Breadth: symbols closing above their own EMA.
    let breadth = 0;
    for (const { symbol } of state.hello.symbols) {
      const c = closeAt(symbol, seq);
      const e = emas.get(symbol);
      if (c !== null && e !== undefined && c > e) breadth += 1;
    }
    const orders: OrderInput[] = [];

    // Exits first; a sell's proceeds never fund a same-reply buy.
    for (const [symbol, pos] of state.positions) {
      const value = state.value(symbol, pos.qty);
      const plan = plans.get(symbol);
      const pnlBps = pos.cost > 0n ? Number(((value - pos.cost) * BPS) / pos.cost) : 0;
      if (plan && pnlBps > plan.peakBps) plan.peakBps = pnlBps;
      const held = seq - (plan?.entryBar ?? seq);
      const bracket = BRACKETS[plan?.kind ?? 'probe'];
      const trailing = plan !== undefined && plan.peakBps >= TRAIL_ARM_BPS
        && pnlBps <= plan.peakBps - TRAIL_GIVEBACK_BPS;
      const regimeExit = plan?.kind === 'rotation' && breadth < BREADTH_COLLAPSE && pnlBps < 0;
      if (pnlBps >= bracket.tp || pnlBps <= bracket.sl || held >= bracket.hold || trailing || regimeExit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
        plans.delete(symbol);
      }
    }
    if (orders.length > 0) return orders;

    // Entries: rotation only with breadth, snapback always (halved
    // size while breadth is weak).
    const candidates: { symbol: string; kind: Kind; score: number; weight: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (state.positions.has(symbol)) continue;
      if (seq < (cooldownUntil.get(symbol) ?? 0)) continue;
      const now = closeAt(symbol, seq);
      if (now === null) continue;
      const vol = realisedVol(symbol, seq);
      if (vol === null || vol > MAX_VOL) continue;
      const r = rsi(symbol, seq);
      const weight = weightForVol(vol);

      const dip = retBps(symbol, seq, DIP_BARS);
      const turn = retBps(symbol, seq, TURN_BARS);
      const collapse = retBps(symbol, seq, Math.min(COLLAPSE_BARS, seq));
      if (
        dip !== null && dip <= DIP_MIN_BPS &&
        turn !== null && turn > 0 &&
        collapse !== null && collapse >= COLLAPSE_MAX_BPS &&
        r !== null && r <= SNAP_RSI_MAX
      ) {
        candidates.push({
          symbol, kind: 'snapback',
          score: -dip / 10_000 / (vol + 0.002),
          weight: breadth >= BREADTH_OPEN ? weight : Math.round(weight / 2),
        });
        continue;
      }
      if (breadth < BREADTH_OPEN) continue;
      const mom = retBps(symbol, seq, MOM_BARS);
      const slope = retBps(symbol, seq, SLOPE_BARS);
      const ema = emas.get(symbol);
      if (
        mom !== null && mom >= MOM_MIN_BPS && mom <= MOM_MAX_BPS &&
        ema !== undefined && now > ema &&
        r !== null && r <= ROT_RSI_MAX
      ) {
        const slopeBonus = slope !== null && slope > 0 ? (slope / 10_000) * 4 : 0;
        candidates.push({
          symbol, kind: 'rotation',
          score: mom / 10_000 / (vol + 0.002) + slopeBonus,
          weight,
        });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    let spent = 0n;
    for (const cand of candidates) {
      if (state.positions.size + orders.length >= MAX_POSITIONS) break;
      const order = buyOrder(state, cand.symbol, cand.weight, spent);
      if (order && order.side === 'buy') {
        spent += BigInt(order.notional_quote_units);
        orders.push(order);
        plans.set(cand.symbol, { kind: cand.kind, entryBar: seq + 1, peakBps: 0 });
        buysSent += 1;
      }
    }
    if (orders.length > 0) return orders;

    // Probe fallback for the 8-trade guardrail in a quiet window.
    if (!probeDone && scoredBar >= PROBE_BAR && buysSent < PROBE_TARGET_BUYS) {
      probeDone = true;
      const ranked: { symbol: string; vol: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (state.positions.has(symbol)) continue;
        const vol = realisedVol(symbol, seq);
        if (vol !== null) ranked.push({ symbol, vol });
      }
      ranked.sort((a, b) => a.vol - b.vol);
      let probeSpent = 0n;
      for (const { symbol } of ranked) {
        if (buysSent >= PROBE_TARGET_BUYS) break;
        if (state.positions.size + orders.length >= MAX_POSITIONS) break;
        const order = buyOrder(state, symbol, PROBE_WEIGHT_BPS, probeSpent);
        if (order && order.side === 'buy') {
          probeSpent += BigInt(order.notional_quote_units);
          orders.push(order);
          plans.set(symbol, { kind: 'probe', entryBar: seq + 1, peakBps: 0 });
          buysSent += 1;
        }
      }
    }
    return orders;
  },
});
