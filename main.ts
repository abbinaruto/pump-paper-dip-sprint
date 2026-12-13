// Pump.fun Paper Sprint entry for
// u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.
//
// Paper money only: this bot trades the house replay of pump.fun chain
// data (agent-fun/replay/v2). No real funds, no network, no clock, no
// randomness -- every decision is a pure function of the batches the
// harness sends, so the two graded executions agree byte for byte.
//
// Strategy in one paragraph: chasing a pump.fun wave that is already
// vertical means donating to whoever bought earlier -- on the dev
// window that lost money at every speed tried. What held up instead
// is buying the dip inside a coin that already proved demand: price
// down over the last few hundred slots but not collapsed, real SOL
// reserve still deep (8-70 SOL, so the 1%-of-reserve order cap allows
// a real stake and an exit exists), and buyers already returning --
// recent buy flow from several distinct wallets beating sell flow.
// Then it leaves on a plan: take profit, trailing stop once the
// bounce has paid, hard stop if the dip was actually a cliff, and a
// time stop so a dead position never squats in one of the five
// position slots. The guardrail bar (a round trip of at least 0.01
// SOL on at least 20 coins, drawdown at most 50%) shapes two choices:
// stakes stay well above 0.01 SOL, and if completed round trips lag
// as the window ages, the entry filter loosens step by step instead
// of finishing the sprint under the bar. Fees are about 125 bps a
// side plus a fixed transaction fee, so the bot never scalps for
// crumbs: it needs a bounce several times the round-trip fee.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

// ------------------------------------------------------------------
// Tunables. Lamports are bigint; prices and ratios are plain numbers.
// ------------------------------------------------------------------

const SOL = Number(LAMPORTS_PER_SOL);

/** Stake for a textbook signal; stronger signals scale up from here. */
const BASE_STAKE_LAMPORTS = 120_000_000n; // 0.12 SOL
/** Never stake more than this on one coin, however pretty it looks. */
const MAX_STAKE_LAMPORTS = 300_000_000n; // 0.30 SOL
/** Below this the order cap is too tight to be worth the fees. */
const MIN_STAKE_LAMPORTS = 35_000_000n; // 0.035 SOL, above the 0.01 bar

/** Reserve window: deep enough to enter and exit, young enough to run. */
const MIN_REAL_RESERVE_SOL = 8;
const MAX_REAL_RESERVE_SOL = 70;

/** A coin must be at least this old (slots) so the first print is real. */
const MIN_AGE_SLOTS = 15;
/** Past this age a fresh entry is chasing yesterday's wave. */
const MAX_AGE_SLOTS = 5_000;

/** Flow window for buy/sell pressure, in slots (~0.4s each). */
const FLOW_WINDOW_SLOTS = 250;
/** Shorter window used to spot the wave breaking under a position. */
const REVERSAL_WINDOW_SLOTS = 140;

/** Exit rules, as fractions of entry cost / peak price. */
const TAKE_PROFIT = 0.28;
const HARD_STOP = -0.09;
const TRAIL_ARM_GAIN = 0.15;
const TRAIL_DROP = 0.12;
const TIME_STOP_SLOTS = 900;
const HARD_TIME_STOP_SLOTS = 2_000;

/** Guardrail: round trips needed, and when to start loosening up. */
const ROUND_TRIP_TARGET = 24;
const LOOSEN_AFTER_SLOTS = 26_000;

/** Slippage tolerance: buys are picky, exits are not. */
const BUY_SLIPPAGE_BPS = 1_200;
const SELL_SLIPPAGE_BPS = 2_500;

// ------------------------------------------------------------------
// Per-mint memory the shim does not keep for us.
// ------------------------------------------------------------------

interface FlowPrint {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface MintMemory {
  createdSlot: number | null;
  creator: string | null;
  firstPrice: number | null;
  /** Sparse price samples: [slot, price], oldest first, trimmed. */
  priceTrail: Array<[number, number]>;
  flow: FlowPrint[];
  peakReserveSol: number;
  lastTradeSlot: number;
  entries: number;
  cooldownUntilSlot: number;
}

interface PositionMemory {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  peakReserveSol: number;
  sellSent: boolean;
}

const memory = new Map<string, MintMemory>();
const positions = new Map<string, PositionMemory>();
const soldMints = new Set<string>();
let firstSlot: number | null = null;

function mem(mint: string): MintMemory {
  let m = memory.get(mint);
  if (m === undefined) {
    m = {
      createdSlot: null,
      creator: null,
      firstPrice: null,
      priceTrail: [],
      flow: [],
      peakReserveSol: 0,
      lastTradeSlot: -1,
      entries: 0,
      cooldownUntilSlot: -1,
    };
    memory.set(mint, m);
  }
  return m;
}

/** Spot price in SOL per token from virtual reserves (float is fine). */
function spotPrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function curvePrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined) return 0;
  return spotPrice(c.virtual_quote_reserves, c.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined) return 0;
  return Number(c.real_quote_reserves) / SOL;
}

// ------------------------------------------------------------------
// Bookkeeping: fold each batch's events into per-mint memory.
// ------------------------------------------------------------------

function observe(state: BotState, batch: Batch): string[] {
  if (firstSlot === null) firstSlot = batch.slot;
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    const m = mem(e.mint);
    if (e.event === "CreateEvent") {
      m.createdSlot = e.slot;
      m.creator = e.creator;
      const p = spotPrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (m.firstPrice === null && p > 0) m.firstPrice = p;
    } else if (e.event === "TradeEvent") {
      m.lastTradeSlot = e.slot;
      const p = spotPrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (m.firstPrice === null && p > 0) m.firstPrice = p;
      const trail = m.priceTrail;
      if (p > 0 && (trail.length === 0 || trail[trail.length - 1][0] < e.slot)) {
        trail.push([e.slot, p]);
      }
      m.flow.push({
        slot: e.slot,
        sol: Number(BigInt(e.quote_amount)) / SOL,
        isBuy: e.is_buy,
        user: e.user,
      });
      const r = Number(BigInt(e.real_quote_reserves)) / SOL;
      if (r > m.peakReserveSol) m.peakReserveSol = r;
    }
    if (!seen.has(e.mint)) {
      seen.add(e.mint);
      touched.push(e.mint);
    }
  }
  // Trim old prints for mints we touched; untouched mints keep theirs
  // until they trade again, which bounds work per batch.
  const flowCutoff = batch.slot - FLOW_WINDOW_SLOTS * 2;
  const trailCutoff = batch.slot - 4_000;
  for (const mint of touched) {
    const m = mem(mint);
    while (m.flow.length > 0 && m.flow[0].slot < flowCutoff) m.flow.shift();
    while (m.priceTrail.length > 2 && m.priceTrail[0][0] < trailCutoff) {
      m.priceTrail.shift();
    }
  }
  // Fills tell us a round trip completed and a slot freed up.
  for (const f of batch.fills) {
    if (f.side === "sell" && f.status === "filled") {
      soldMints.add(f.mint);
      positions.delete(f.mint);
      mem(f.mint).cooldownUntilSlot = batch.slot + 1_500;
    }
    if (f.side === "buy" && f.status !== "filled") {
      positions.delete(f.mint);
      mem(f.mint).cooldownUntilSlot = batch.slot + 400;
    }
  }
  return touched;
}

// ------------------------------------------------------------------
// Signal scoring.
// ------------------------------------------------------------------

interface FlowStats {
  buySol: number;
  sellSol: number;
  buyers: number;
  trades: number;
  biggestBuyShare: number;
}

function flowStats(m: MintMemory, nowSlot: number, window: number): FlowStats {
  const cutoff = nowSlot - window;
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  let biggestBuy = 0;
  const buyers = new Set<string>();
  for (const f of m.flow) {
    if (f.slot < cutoff) continue;
    trades += 1;
    if (f.isBuy) {
      buySol += f.sol;
      buyers.add(f.user);
      if (f.sol > biggestBuy) biggestBuy = f.sol;
    } else {
      sellSol += f.sol;
    }
  }
  return {
    buySol,
    sellSol,
    buyers: buyers.size,
    trades,
    biggestBuyShare: buySol > 0 ? biggestBuy / buySol : 1,
  };
}

/** Price change over roughly the last `window` slots, or null. */
function priceChange(m: MintMemory, nowSlot: number, window: number): number | null {
  const trail = m.priceTrail;
  if (trail.length < 2) return null;
  const now = trail[trail.length - 1][1];
  const cutoff = nowSlot - window;
  let then: number | null = null;
  for (const [slot, price] of trail) {
    if (slot <= cutoff) then = price;
    else break;
  }
  if (then === null) then = trail[0][1];
  if (then <= 0) return null;
  return now / then - 1;
}

/**
 * Score a candidate 0..~3, or return -1 to pass. `loosen` (0, 1 or 2)
 * relaxes the thresholds when round trips are behind schedule; the
 * shape of the signal never changes, only how strong it must be.
 */
function scoreCandidate(
  state: BotState,
  mint: string,
  nowSlot: number,
  loosen: number,
): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.complete) return -1;
  const m = mem(mint);
  if (m.createdSlot === null) return -1;
  const age = nowSlot - m.createdSlot;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return -1;
  if (nowSlot < m.cooldownUntilSlot) return -1;
  if (m.entries >= 2) return -1;

  const reserve = reserveSol(state, mint);
  if (reserve < MIN_REAL_RESERVE_SOL || reserve > MAX_REAL_RESERVE_SOL) return -1;
  // Reserve already draining from its peak: the wave has crested.
  if (m.peakReserveSol > 0 && reserve < m.peakReserveSol * 0.55) return -1;

  const flow = flowStats(m, nowSlot, FLOW_WINDOW_SLOTS);
  const minBuyers = [6, 5, 4][loosen];
  const minBuySol = [1.0, 0.7, 0.5][loosen];
  const minRatio = [1.1, 1.05, 1.0][loosen];
  if (flow.buyers < minBuyers) return -1;
  if (flow.buySol < minBuySol) return -1;
  if (flow.buySol < flow.sellSol * minRatio) return -1;
  // One whale painting the tape is not a wave.
  if (flow.biggestBuyShare > 0.55) return -1;

  const change = priceChange(m, nowSlot, FLOW_WINDOW_SLOTS);
  if (change === null) return -1;
  const minChange = [-0.45, -0.50, -0.55][loosen];
  if (change < minChange || change > 0.0) return -1;

  const price = curvePrice(state, mint);
  if (m.firstPrice !== null && m.firstPrice > 0 && price / m.firstPrice > 3) {
    return -1; // already ran fivefold from birth; late money donates
  }

  // Score: flow dominance, crowd size, dip depth, and reserve depth.
  // A dip around -20% is the sweet spot: shallower is no discount,
  // deeper usually means the coin is actually dying.
  const dominance = Math.min(flow.buySol / Math.max(flow.sellSol, 0.05), 8) / 8;
  const crowd = Math.min(flow.buyers, 30) / 30;
  const dipQuality = Math.max(0, 1 - Math.abs(change + 0.2) / 0.3);
  const depth = Math.min(reserve, 40) / 40;
  return dominance * 1.1 + crowd * 0.9 + dipQuality * 0.7 + depth * 0.3;
}

// ------------------------------------------------------------------
// Exits.
// ------------------------------------------------------------------

function exitOrders(state: BotState, nowSlot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    const pm = positions.get(mint);
    const price = curvePrice(state, mint);
    if (price <= 0 || holding.token_amount === 0n) continue;
    const costSol = Number(holding.cost_lamports) / SOL;
    // spotPrice divides lamports by raw token units, so the position
    // value in lamports is token_amount * price.
    const valueLamports = Number(holding.token_amount) * price;
    const pnl = costSol > 0 ? valueLamports / SOL / costSol - 1 : 0;

    if (pm !== undefined && price > pm.peakPrice) pm.peakPrice = price;
    const peakGain =
      pm !== undefined && pm.entryPrice > 0 ? pm.peakPrice / pm.entryPrice - 1 : 0;
    const heldSlots = pm !== undefined ? nowSlot - pm.entrySlot : 0;
    const reserve = reserveSol(state, mint);
    if (pm !== undefined && reserve > pm.peakReserveSol) pm.peakReserveSol = reserve;

    const flow = flowStats(mem(mint), nowSlot, REVERSAL_WINDOW_SLOTS);
    const waveBreaking = flow.sellSol > flow.buySol * 1.8 && flow.sellSol > 0.35;

    let sell = false;
    if (pnl >= TAKE_PROFIT) sell = true;
    else if (pnl <= HARD_STOP) sell = true;
    else if (peakGain >= TRAIL_ARM_GAIN && pm !== undefined && price < pm.peakPrice * (1 - TRAIL_DROP)) sell = true;
    else if (waveBreaking && pnl > -0.06) sell = true;
    else if (pm !== undefined && pm.peakReserveSol > 0 && reserve < pm.peakReserveSol * 0.55 && pnl > -0.10) sell = true;
    else if (heldSlots > HARD_TIME_STOP_SLOTS) sell = true;
    else if (heldSlots > TIME_STOP_SLOTS && pnl < 0.10) sell = true;

    if (!sell) continue;
    if (pm !== undefined && pm.sellSent) continue;
    if (pm !== undefined) pm.sellSent = true;
    orders.push({
      side: "sell",
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
  }
  return orders;
}

// ------------------------------------------------------------------
// Main loop.
// ------------------------------------------------------------------

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const touched = observe(state, batch);
    const nowSlot = batch.slot;
    const orders: OrderInput[] = exitOrders(state, nowSlot);
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // How far behind the round-trip bar are we? Loosen in two steps.
    const elapsed = firstSlot === null ? 0 : nowSlot - firstSlot;
    let loosen = 0;
    if (elapsed > LOOSEN_AFTER_SLOTS && soldMints.size < ROUND_TRIP_TARGET) loosen = 1;
    if (elapsed > LOOSEN_AFTER_SLOTS * 1.7 && soldMints.size < ROUND_TRIP_TARGET - 6) loosen = 2;

    // Equity guard: if the book is bleeding, stake smaller, then stop.
    let equityLamports = Number(state.cash);
    for (const [mint, holding] of state.positions) {
      equityLamports += Number(holding.token_amount) * curvePrice(state, mint);
    }
    const capital = Number(BigInt(state.hello.capital.lamports));
    if (equityLamports < capital * 0.62) return orders.slice(0, maxOrders);
    const stakeScale = equityLamports < capital * 0.8 ? 0.55 : 1;

    let slotsFree =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells in this reply do not free a slot until they fill, so the
    // committed count above is the honest one for new buys.
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    const candidates: Array<{ mint: string; score: number }> = [];
    for (const mint of touched) {
      if (state.positions.has(mint)) continue;
      if (positions.has(mint)) continue;
      const score = scoreCandidate(state, mint, nowSlot, loosen);
      if (score >= 0) candidates.push({ mint, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const { mint, score } of candidates) {
      if (slotsFree <= 0 || orders.length >= maxOrders) break;
      const cap = state.maxBuyLamports(mint);
      let stake = BigInt(Math.floor(Number(BASE_STAKE_LAMPORTS) * (0.7 + score * 0.45) * stakeScale));
      if (stake > MAX_STAKE_LAMPORTS) stake = MAX_STAKE_LAMPORTS;
      if (stake > cap) stake = cap;
      if (stake < MIN_STAKE_LAMPORTS) continue;
      if (free < stake + tx) continue;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      const m = mem(mint);
      m.entries += 1;
      positions.set(mint, {
        entrySlot: nowSlot,
        entryPrice: curvePrice(state, mint),
        peakPrice: curvePrice(state, mint),
        peakReserveSol: reserveSol(state, mint),
        sellSent: false,
      });
      free -= stake + tx;
      slotsFree -= 1;
    }
    return orders.slice(0, maxOrders);
  },
});
