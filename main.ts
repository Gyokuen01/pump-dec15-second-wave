// Second-wave broad-inflow rider for the pump.fun 6H paper sprint.
//
// Idea, in one breath: most new curves die in their first minute and the
// first vertical candle is usually the exit liquidity event, not the entry.
// This bot waits for a second wave instead -- a curve that already absorbed
// real SOL, kept a broad set of distinct buyers, is still being bought more
// than sold over the last couple of minutes, and whose price has climbed
// meaningfully without going parabolic. It rides that flow with mechanical
// exits (take-profit, trailing stop, hard stop, time stop, flow-death) and
// never re-enters a mint it already traded, which spreads the round trips
// across many coins for the guardrail. If the round-trip pace falls behind
// what a six-hour window needs, the entry bar relaxes in steps and the size
// shrinks to probe size, so qualification never depends on finding twenty
// perfect setups.
//
// Paper money only. No network, no clock, no randomness: every decision is
// a pure function of the event stream, so two runs agree byte for byte.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- tunable knobs (one place, so a sweep touches only these lines) ----
const P = {
  sizeSol: 0.35, // base position size
  minRealSol: 4, // curve must already hold this much real SOL
  maxRealSol: 90, // above this the easy multiple is gone
  minAgeSlots: 250, // ~10s: skip the launch snipers' first breath
  maxAgeSlots: 4000, // ~12min: older than this is a different trade
  minBuyers: 9, // distinct buyers seen so far
  windowSlots: 360, // flow window, ~72 seconds
  minWindowBuySol: 2.5, // fresh buying inside the window
  minBuyShare: 0.66, // buy SOL share of window flow
  minWindowTrades: 10,
  momLookbackSlots: 120, // price this many slots ago is the anchor
  minMomentum: 1.15, // price must be up at least this vs anchor
  maxMomentum: 2.0, // and not already vertical
  maxDrawdownFromPeak: 0.16, // price within 16% of its peak
  creatorMinBuySol: 0.2, // creator put something in
  takeProfit: 1.1, // sell everything at +50% estimated net
  trailArm: 1.28, // trailing stop arms after +28%
  trailGiveback: 0.8, // exit if value falls to 80% of peak ratio
  stopLoss: 0.85, // hard stop at -24%
  timeStopSlots: 1000, // ~6.5min: leave if not working
  timeStopMaxRatio: 1.12,
  hardHoldSlots: 3000, // ~20min absolute cap
  stagnantSlots: 520, // free the slot from a flat position sooner
  flowDeathSellShare: 0.62, // sellers took over the window
  buySlippageBps: 1500,
  sellSlippageBps: 2000,
};

interface FlowTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  creator: string;
  createdSlot: number;
  firstSeenSlot: number;
  trades: number;
  buyers: Set<string>;
  sellers: Set<string>;
  buySol: number;
  sellSol: number;
  creatorBuySol: number;
  creatorSold: boolean;
  biggestBuySol: number;
  price: number; // virtual quote per virtual token, scaled
  peakPrice: number;
  firstPrice: number;
  realSol: number;
  lastTradeSlot: number;
  flow: FlowTick[]; // recent ticks, pruned to a few windows
  priceTrail: { slot: number; price: number }[];
  complete: boolean;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  sellSent: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const traded = new Set<string>(); // mints already round-tripped or held
const buyPending = new Set<string>();
let firstSlot = -1;
let completedRoundTrips = 0;
const countedDone = new Set<string>();

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  // scale by 1e12 so the float keeps useful precision
  return Number((vQuote * 1_000_000_000_000n) / vToken) / 1e12;
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: '',
      createdSlot: slot,
      firstSeenSlot: slot,
      trades: 0,
      buyers: new Set(),
      sellers: new Set(),
      buySol: 0,
      sellSol: 0,
      creatorBuySol: 0,
      creatorSold: false,
      biggestBuySol: 0,
      price: 0,
      peakPrice: 0,
      firstPrice: 0,
      realSol: 0,
      lastTradeSlot: slot,
      flow: [],
      priceTrail: [],
      complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function ingest(batch: Batch): string[] {
  const touched: string[] = [];
  for (const f of batch.fills) {
    if (f.side === 'buy') buyPending.delete(f.mint);
    if (f.side === 'sell' && f.status === 'filled' && !countedDone.has(f.mint)) {
      countedDone.add(f.mint);
      completedRoundTrips += 1;
      held.delete(f.mint);
    }
    if (f.side === 'buy' && f.status !== 'filled') {
      // a refused entry frees the mint for a later, better look
      traded.delete(f.mint);
      held.delete(f.mint);
    }
  }
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const c = coinFor(e.mint, e.slot);
      c.creator = e.creator;
      c.createdSlot = e.slot;
      c.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.firstPrice = c.price;
      c.peakPrice = c.price;
      c.realSol = 0;
    } else if (e.event === 'TradeEvent') {
      const c = coinFor(e.mint, e.slot);
      if (!c.creator) c.creator = e.creator;
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      if (e.is_buy) {
        c.buyers.add(e.user);
        c.buySol += sol;
        if (sol > c.biggestBuySol) c.biggestBuySol = sol;
        if (e.user === c.creator) c.creatorBuySol += sol;
      } else {
        c.sellers.add(e.user);
        c.sellSol += sol;
        if (e.user === c.creator) c.creatorSold = true;
      }
      c.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (c.firstPrice === 0) c.firstPrice = c.price;
      if (c.price > c.peakPrice) c.peakPrice = c.price;
      c.realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      c.flow.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
      if (c.flow.length > 400) c.flow.splice(0, c.flow.length - 400);
      const trail = c.priceTrail;
      if (trail.length === 0 || e.slot - trail[trail.length - 1].slot >= 10) {
        trail.push({ slot: e.slot, price: c.price });
        if (trail.length > 240) trail.splice(0, trail.length - 240);
      }
      touched.push(e.mint);
    } else {
      const c = coinFor(e.mint, e.slot);
      c.complete = true;
    }
  }
  return touched;
}

interface FlowStats {
  buySol: number;
  sellSol: number;
  trades: number;
  buyers: number;
  buyShare: number;
}

function flowStats(c: Coin, nowSlot: number, windowSlots: number): FlowStats {
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  const buyers = new Set<string>();
  for (let i = c.flow.length - 1; i >= 0; i--) {
    const t = c.flow[i];
    if (nowSlot - t.slot > windowSlots) break;
    trades += 1;
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
    }
  }
  const total = buySol + sellSol;
  return {
    buySol,
    sellSol,
    trades,
    buyers: buyers.size,
    buyShare: total > 0 ? buySol / total : 0,
  };
}

function momentum(c: Coin, nowSlot: number): number {
  // price now vs the trail point closest to the lookback anchor
  const target = nowSlot - P.momLookbackSlots;
  let anchor = 0;
  for (const pt of c.priceTrail) {
    if (pt.slot <= target) anchor = pt.price;
    else break;
  }
  if (anchor <= 0) anchor = c.firstPrice;
  if (anchor <= 0 || c.price <= 0) return 1;
  return c.price / anchor;
}

// How far behind the guardrail pace are we? 0 = comfortable, 2 = desperate.
// A six-hour window is roughly 54k slots; twenty round trips wants about
// one finished trade every 2.4k slots with headroom, so the pace line sits
// a little ahead of that.
function urgency(nowSlot: number): number {
  if (firstSlot < 0) return 0;
  const elapsed = nowSlot - firstSlot;
  const done = completedRoundTrips + held.size;
  const wanted = Math.floor(elapsed / 1600);
  if (done >= wanted + 4) return 0;
  if (done >= wanted) return 1;
  return 2;
}

function entryScore(c: Coin, nowSlot: number, urg: number): number {
  // returns -1 for "no", otherwise a ranking score (higher is better)
  if (c.complete || traded.has(c.mint) || buyPending.has(c.mint)) return -1;
  const age = nowSlot - c.createdSlot;
  const relax = urg === 2 ? 0.55 : urg === 1 ? 0.8 : 1;
  if (age < P.minAgeSlots) return -1;
  if (age > P.maxAgeSlots * (urg === 2 ? 2.2 : 1)) return -1;
  if (c.realSol < P.minRealSol * relax) return -1;
  if (c.realSol > P.maxRealSol) return -1;
  if (c.buyers.size < Math.max(4, Math.floor(P.minBuyers * relax))) return -1;
  if (c.creatorSold) return -1;
  if (urg === 0 && c.creatorBuySol < P.creatorMinBuySol) return -1;
  // one whale carrying the whole book is a dump waiting to happen
  if (c.buySol > 0 && c.biggestBuySol > 0.45 * c.buySol && urg === 0) return -1;
  if (c.peakPrice > 0 && c.price < c.peakPrice * (1 - P.maxDrawdownFromPeak)) return -1;

  const flow = flowStats(c, nowSlot, P.windowSlots);
  if (flow.trades < Math.max(4, Math.floor(P.minWindowTrades * relax))) return -1;
  if (flow.buySol < P.minWindowBuySol * relax) return -1;
  if (flow.buyShare < P.minBuyShare - (urg === 2 ? 0.12 : urg === 1 ? 0.05 : 0)) return -1;
  if (flow.buyers < 3) return -1;

  const mom = momentum(c, nowSlot);
  if (mom < P.minMomentum - (urg === 2 ? 0.1 : 0)) return -1;
  if (mom > P.maxMomentum) return -1;

  // score: fresh broad inflow first, healthy-but-not-vertical momentum next,
  // a curve that already holds real SOL as the tiebreak
  const inflow = Math.min(flow.buySol, 8) * flow.buyShare;
  const breadth = Math.min(flow.buyers, 14) * 0.35;
  const momScore = Math.max(0, 1.6 - Math.abs(mom - 1.45)) * 1.4;
  const depth = Math.min(c.realSol, 45) * 0.03;
  const agePenalty = Math.max(0, age - 900) * 0.0006;
  return inflow + breadth + momScore + depth - agePenalty;
}

function estimatedRatio(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || pos.cost_lamports === 0n) return 1;
  const tokens = pos.token_amount;
  const vq = curve.virtual_quote_reserves;
  const vt = curve.virtual_token_reserves;
  if (tokens === 0n || vt === 0n) return 1;
  // constant-product proceeds of selling everything, less curve fees
  const gross = (vq * tokens) / (vt + tokens);
  const net = (gross * 9875n) / 10000n;
  return Number(net) / Number(pos.cost_lamports);
}

function exitOrders(state: BotState, nowSlot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    let h = held.get(mint);
    if (!h) {
      h = { entrySlot: nowSlot, peakRatio: 1, sellSent: false };
      held.set(mint, h);
    }
    if (h.sellSent) continue;
    const curve = state.curves.get(mint);
    if (curve?.complete) continue; // the harness closes completed curves
    const ratio = estimatedRatio(state, mint);
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const age = nowSlot - h.entrySlot;
    const c = coins.get(mint);
    let leave = false;
    if (ratio >= P.takeProfit) leave = true;
    else if (ratio <= P.stopLoss) leave = true;
    else if (h.peakRatio >= P.trailArm && ratio <= h.peakRatio * P.trailGiveback) leave = true;
    else if (age >= P.hardHoldSlots) leave = true;
    else if (age >= P.timeStopSlots && ratio < P.timeStopMaxRatio) leave = true;
    else if (age >= P.stagnantSlots && ratio > 0.9 && ratio < 1.06) leave = true;
    else if (c && age >= 120) {
      const flow = flowStats(c, nowSlot, P.windowSlots);
      const sellShare = 1 - flow.buyShare;
      if (flow.trades >= 6 && sellShare >= P.flowDeathSellShare && ratio < 1.08) leave = true;
      if (c.creatorSold && ratio < 1.15) leave = true;
    }
    if (leave) {
      h.sellSent = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: P.sellSlippageBps,
      });
    }
  }
  return orders;
}

function entryOrders(state: BotState, touched: string[], nowSlot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_open_positions;
  let slots = cap - state.committedPositionCount();
  if (slots <= 0) return orders;
  const urg = urgency(nowSlot);
  const seen = new Set<string>();
  const candidates: { c: Coin; score: number }[] = [];
  for (const mint of touched) {
    if (seen.has(mint)) continue;
    seen.add(mint);
    const c = coins.get(mint);
    if (!c) continue;
    const score = entryScore(c, nowSlot, urg);
    if (score >= 0) candidates.push({ c, score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
  for (const { c } of candidates) {
    if (slots <= 0) break;
    const maxBuy = state.maxBuyLamports(c.mint);
    if (maxBuy < 12_000_000n) continue; // below a useful round trip
    const wantedSol = urg === 2 ? 0.12 : P.sizeSol;
    let size = BigInt(Math.floor(wantedSol * SOL));
    const capped = (maxBuy * 95n) / 100n;
    if (size > capped) size = capped;
    const free = state.freeCashLamports();
    const reserve = 500_000_000n; // keep half a SOL of dry powder
    if (size > free - reserve) size = free - reserve;
    if (size < 12_000_000n) continue;
    traded.add(c.mint);
    buyPending.add(c.mint);
    held.set(c.mint, { entrySlot: nowSlot, peakRatio: 1, sellSent: false });
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: size,
      max_slippage_bps: P.buySlippageBps,
    });
    slots -= 1;
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const touched = ingest(batch);
    const exits = exitOrders(state, batch.slot);
    const entries = entryOrders(state, touched, batch.slot);
    return [...exits, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
  },
});

// Placeholder tuning note (15 Dec): older entries only, fast take-profit,
// tight stop-loss, momentum band and flow window from the local sweep.
// Grade-local +0.069 SOL; a stronger revision follows before the deadline.
