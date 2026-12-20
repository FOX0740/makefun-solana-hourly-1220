// Hourly Solana trading bot: regime-scaled cross-sectional rotation.
//
// The scored window is 72 forward hourly bars over seven Solana assets,
// long only, no leverage, at most 25% of equity in one symbol, and a prize
// requires beating an equal-weight buy-and-hold of the whole universe.
// That shapes the design:
//
//   - Exposure is the main lever against buy-and-hold. Total invested
//     fraction follows market breadth (how many symbols rose over the last
//     18h) and the median 18h return: lean in near fully when most assets
//     rise together, back off to a small stake when they fall together.
//     Owning less of a falling tape is how a long-only bot beats holding it.
//     Before any history exists it only probes with a 5% equal-weight
//     stake rather than deploying blind into an unknown regime.
//   - Within that exposure, capital rotates every 8 hours. Hourly crypto
//     mean-reverts at short horizons and trends at longer ones, so the
//     ranking buys short dips (negative 6h/12h returns) only when the 36h
//     return and EMA(8) vs EMA(24) trend still agree, with a penalty for
//     realised volatility, which mostly buys slippage.
//   - Guardrails: a per-position hard stop, a trailing stop once a position
//     has run, a cooldown before a stopped symbol can re-enter, a minimum
//     trade band so rebalances do not churn on noise, and a cash buffer.
//     The opening probe plus the 8h rotation comfortably clears the
//     8-trade minimum, and capped exposure keeps drawdown contained.
//
// Deterministic: no clock, no environment, no Math.random. Orders decided
// on a bar fill at the next bar's open; sell proceeds never fund buys in
// the same reply, so rotation buys wait one bar after rotation sells.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 8; // hours between portfolio rotations
const OPENING_EXPOSURE = 0.05; // small equal-weight probe before any history exists
const MIN_EXPOSURE = 0.12; // stay partly invested: guardrail needs real trades
const MAX_EXPOSURE = 0.95; // keep a buffer for fees and rotation buys
const TOP_N = 6; // symbols held after a rotation (25% weight cap each)
const HARD_STOP = -0.08; // per-position stop, as a return fraction
const TRAIL_ARM = 0.1; // peak gain that arms the trailing stop
const TRAIL_GIVEBACK = 0.06; // give-back from the peak that triggers it
const COOLDOWN_BARS = 12; // hours a stopped symbol sits out
const TRADE_BAND = 0.04; // ignore rotations smaller than 4% of equity
const SLIPPAGE_BPS = 400; // generous cap: hourly crypto gaps are normal
const HISTORY_CAP = 240;

const closes = new Map<string, number[]>();
const peakPnl = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let started = false;
let nextRotation = -1;
let pendingTargets: Map<string, number> | null = null;

function recordBars(batch: Batch): void {
  for (const bar of batch.bars) {
    const history = closes.get(bar.symbol) ?? [];
    history.push(Number(BigInt(bar.c)));
    if (history.length > HISTORY_CAP) history.splice(0, history.length - HISTORY_CAP);
    closes.set(bar.symbol, history);
  }
}

function lookbackReturn(symbol: string, bars: number): number | null {
  const history = closes.get(symbol);
  if (history === undefined || history.length < 2) return null;
  const span = Math.min(bars, history.length - 1);
  if (span < 3) return null;
  const then = history[history.length - 1 - span]!;
  const now = history[history.length - 1]!;
  if (then <= 0) return null;
  return now / then - 1;
}

function emaGap(symbol: string, fastSpan: number, slowSpan: number): number {
  const history = closes.get(symbol);
  if (history === undefined || history.length < slowSpan) return 0;
  let fast = history[history.length - slowSpan]!;
  let slow = fast;
  const fastK = 2 / (fastSpan + 1);
  const slowK = 2 / (slowSpan + 1);
  for (let i = history.length - slowSpan + 1; i < history.length; i++) {
    fast += fastK * (history[i]! - fast);
    slow += slowK * (history[i]! - slow);
  }
  return slow > 0 ? fast / slow - 1 : 0;
}

function realisedVol(symbol: string, bars: number): number {
  const history = closes.get(symbol);
  if (history === undefined || history.length < 3) return 0;
  const start = Math.max(1, history.length - bars);
  let sumSquares = 0;
  let count = 0;
  for (let i = start; i < history.length; i++) {
    const prev = history[i - 1]!;
    if (prev <= 0) continue;
    const step = Math.log(history[i]! / prev);
    sumSquares += step * step;
    count += 1;
  }
  return count > 0 ? Math.sqrt(sumSquares / count) : 0;
}

interface Ranked {
  symbol: string;
  score: number;
  /** 18h return: the regime/breadth signal. */
  retRegime: number;
}

function rankSymbols(state: BarsState): Ranked[] {
  const ranked: Ranked[] = [];
  for (const symbol of state.symbols.keys()) {
    const ret24 = lookbackReturn(symbol, 24);
    if (ret24 === null) continue;
    const ret12 = lookbackReturn(symbol, 12) ?? ret24;
    const ret36 = lookbackReturn(symbol, 36) ?? ret24;
    const ret6 = lookbackReturn(symbol, 6) ?? 0;
    const trend = emaGap(symbol, 8, 24);
    const vol = realisedVol(symbol, 24);
    // Hourly crypto mean-reverts at short horizons and trends at longer
    // ones, so the score buys short dips (negative 6h/12h returns) only
    // when the 36h return and EMA trend still agree, and penalises
    // realised volatility, which mostly buys slippage.
    const dipBonus = ret36 > 0 && ret6 < 0 ? Math.min(0.02, -ret6 * 0.5) : 0;
    const score = -0.5 * ret6 - 0.3 * ret12 + 0.35 * ret36 + 1.2 * trend + dipBonus - 1.2 * vol;
    const retRegime = lookbackReturn(symbol, 18) ?? ret24;
    ranked.push({ symbol, score, retRegime });
  }
  ranked.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return ranked;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function regimeExposure(ranked: Ranked[]): number {
  if (ranked.length === 0) return MIN_EXPOSURE;
  const breadth = ranked.filter((r) => r.retRegime > 0).length / ranked.length;
  const medianReturn = median(ranked.map((r) => r.retRegime));
  let raw = 0.2 + 0.68 * breadth + 2.8 * medianReturn;
  // A tape falling hard across the board: cap exposure regardless of the
  // formula, because catching that knife is how drawdown limits get hit.
  if (medianReturn < -0.03) raw = Math.min(raw, 0.25);
  return Math.min(MAX_EXPOSURE, Math.max(MIN_EXPOSURE, raw));
}

function targetValues(state: BarsState, ranked: Ranked[]): Map<string, number> {
  const targets = new Map<string, number>();
  const equity = Number(state.equity);
  const exposure = regimeExposure(ranked);
  const picks = ranked
    .filter((r) => r.score > 0 && (cooldownUntil.get(r.symbol) ?? -1) <= state.seq)
    .slice(0, TOP_N);
  // Even when nothing scores positive, the minimum exposure stays in the
  // least-bad names: some participation is required, and a rebound off a
  // washed-out tape is exactly when being flat hurts most versus holding.
  const chosen = picks.length > 0 ? picks : ranked.slice(0, 2);
  if (chosen.length === 0) return targets;
  const floor = Math.min(0, chosen[chosen.length - 1]!.score);
  const shifted = chosen.map((r) => Math.max(0.01, r.score - floor + 0.02));
  const weightCap = state.hello.caps.max_weight_bps / 10_000;
  // Water-fill: cap each weight at the per-symbol limit and redistribute
  // the excess, so a concentrated score spread cannot silently shrink
  // total exposure below what the regime formula asked for.
  const weights = new Array<number>(chosen.length).fill(0);
  let remaining = exposure;
  let active = chosen.map((_, i) => i);
  while (active.length > 0 && remaining > 1e-9) {
    const totalShift = active.reduce((a, i) => a + shifted[i]!, 0);
    const capped = active.filter((i) => (remaining * shifted[i]!) / totalShift >= weightCap);
    if (capped.length === 0) {
      for (const i of active) weights[i] = (remaining * shifted[i]!) / totalShift;
      break;
    }
    for (const i of capped) weights[i] = weightCap;
    remaining -= weightCap * capped.length;
    active = active.filter((i) => !capped.includes(i));
  }
  chosen.forEach((pick, i) => targets.set(pick.symbol, equity * weights[i]!));
  return targets;
}

function minNotional(state: BarsState): bigint {
  return BigInt(state.hello.fees.min_notional_quote_units);
}

function sellOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  for (const [symbol, position] of state.positions) {
    const value = Number(state.value(symbol, position.qty));
    const target = targets.get(symbol) ?? 0;
    if (value <= target) continue;
    if (target > 0 && value - target < equity * TRADE_BAND) continue;
    const fraction = Math.min(1, (value - target) / Math.max(1, value));
    const qty = fraction >= 0.999
      ? position.qty
      : BigInt(Math.floor(Number(position.qty) * fraction));
    if (qty <= 0n) continue;
    if (Number(state.value(symbol, qty)) < Number(minNotional(state))) continue;
    orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    if (fraction >= 0.999) peakPnl.delete(symbol);
  }
  return orders;
}

function buyOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  let cash = Number(state.cash) * 0.99;
  const entries = [...targets.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  for (const [symbol, target] of entries) {
    const position = state.positions.get(symbol);
    const value = position === undefined ? 0 : Number(state.value(symbol, position.qty));
    let deficit = target - value;
    if (deficit < equity * TRADE_BAND) continue;
    deficit = Math.min(deficit, cash, Number(state.weightRoom(symbol)));
    const notional = BigInt(Math.floor(deficit));
    if (notional < minNotional(state)) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
    cash -= deficit;
  }
  return orders;
}

function stopOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    const cost = Number(position.cost);
    if (cost <= 0) continue;
    const pnl = Number(state.value(symbol, position.qty)) / cost - 1;
    const peak = Math.max(peakPnl.get(symbol) ?? pnl, pnl);
    peakPnl.set(symbol, peak);
    const hardStop = pnl <= HARD_STOP;
    const trailing = peak >= TRAIL_ARM && pnl <= peak - TRAIL_GIVEBACK;
    if (!hardStop && !trailing) continue;
    orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SLIPPAGE_BPS });
    cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
    peakPnl.delete(symbol);
  }
  return orders;
}

function openingOrders(state: BarsState): OrderInput[] {
  // With warm-up history the ranking already means something, so open with
  // a normal rotation. Without it, probe with OPENING_EXPOSURE equal-weight
  // across every priced symbol: half of buy-and-hold's risk, full breadth,
  // and the first rotation eight hours later does the discriminating.
  const ranked = rankSymbols(state);
  if (ranked.length >= 4) return buyOrders(state, targetValues(state, ranked));
  const priced = [...state.symbols.keys()].filter((s) => state.close(s) !== null);
  if (priced.length === 0) return [];
  const each = (Number(state.equity) * OPENING_EXPOSURE) / priced.length;
  const orders: OrderInput[] = [];
  for (const symbol of priced) {
    const notional = BigInt(Math.floor(Math.min(each, Number(state.weightRoom(symbol)))));
    if (notional < minNotional(state)) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
  }
  return orders;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    recordBars(batch);
    if (state.warmingUp) return [];
    const cap = state.hello.caps.max_orders_per_bar;

    if (!started) {
      started = true;
      nextRotation = state.seq + REBALANCE_EVERY;
      return openingOrders(state).slice(0, cap);
    }

    const stops = stopOrders(state);
    if (stops.length > 0) return stops.slice(0, cap);

    // Rotation buys wait one bar so sell proceeds have actually settled.
    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      return buyOrders(state, targets).slice(0, cap);
    }

    if (state.seq >= nextRotation) {
      const ranked = rankSymbols(state);
      if (ranked.length === 0) {
        nextRotation = state.seq + 1; // not enough history yet; retry soon
        return [];
      }
      nextRotation = state.seq + REBALANCE_EVERY;
      const targets = targetValues(state, ranked);
      const sells = sellOrders(state, targets);
      if (sells.length > 0) {
        pendingTargets = targets;
        return sells.slice(0, cap);
      }
      return buyOrders(state, targets).slice(0, cap);
    }
    return [];
  },
});
