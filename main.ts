// Pump.fun 6H Paper Bot Sprint — deterministic paper-trading bot.
//
// Entry for make.fun bounty u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8
// (pumpfun-replay template, pumpfun-forward-6h, ranked by net_pnl, 10 SOL paper capital).
//
// The bot speaks the agent-fun/replay/v2 protocol directly over stdin/stdout:
// the harness sends one JSON line per message (hello, then one batch per slot
// window, then done) and the bot answers every batch with exactly one reply
// line echoing the batch seq. No network, no clock, no randomness: the same
// dataset always produces the same action log, byte for byte.
//
// Strategy in one paragraph: buy only young bonding curves that already show
// real, broad-based buying (price rising inside a window, net SOL flowing in,
// several distinct buyers, price near its window high, no single wallet
// dominating the flow), stake a small fixed amount once per coin, and get out
// fast — a fixed take-profit, a tight stop-loss, a trailing stop once the
// position is up, a fade exit when the tape turns to net selling, and a hard
// maximum holding time. Most pump.fun coins decay to zero, so the edge is
// selection plus cutting losers quickly while letting the rare runner pay for
// the losers. A guardrail probe keeps the run above the 20-coin minimum even
// on a quiet window.
//
// Price of a coin is virtual SOL reserves over virtual token reserves, read
// from the marks and trade events of each batch. All money math is bigint
// lamports; ratios are plain numbers used only for decisions, never for
// amounts, so no rounding can change an order.

import * as readline from "node:readline";

// ---------------------------------------------------------------- tuning

const LAMPORTS_PER_SOL = 1_000_000_000n;

// Entry: how a coin earns its first (and only) buy.
const STAKE_LAMPORTS = 50_000_000n; // 0.05 SOL per position.
const MIN_AGE_SLOTS = 300; // slots since CreateEvent before an entry is allowed.
const LOOKBACK_SLOTS = 400; // entry window, in slots.
const MIN_PRICE_UP = 0.25; // price now must be >= 25% above the window start.
const MAX_PRICE_UP = 0.4; // ... but not more than 40%: never buy the top of a spike.
const MIN_NET_SOL = 0.3; // net SOL bought over the window, in SOL.
const ACCEL = 1.2; // newer-half net inflow must be >= 1.2x the older half's: buying must accelerate.
const MIN_BUYS = 10; // buy trades inside the window.
const MIN_BUYERS = 5; // distinct buying wallets inside the window.
const NEAR_HIGH = 0.92; // price now must sit at >= 92% of the window high.
const MAX_BUYER_SHARE = 0.6; // largest single buyer may fund at most 60% of buys.
const MIN_REAL_SOL = 3; // real SOL reserves at entry, lower bound (SOL).
const MAX_REAL_SOL = 60; // real SOL reserves at entry, upper bound (SOL).
const MAX_ENTRIES_PER_COIN = 2; // re-entries allowed per coin over the run.
const COOLDOWN_SLOTS = 600; // slots to wait after an exit before re-entering.

// Exits: every position leaves on the first trigger that fires.
const TAKE_PROFIT = 1.0; // sell once value has doubled over cost.
const STOP_LOSS = 0.04; // sell once value is -4% under cost.
const TRAIL_ARM = 0.4; // trailing stop arms once value is +40% over cost.
const TRAIL_DROP = 0.3; // ... then sell on a 30% fall from the peak value.
const MAX_HOLD_SLOTS = 1500; // hard time limit on any position.
const FADE_WINDOW_SLOTS = 200; // fade lookback, in slots.
const FADE_NET_SOL = -0.25; // exit when net flow over the fade window is below this (SOL).

// Guardrail probe: if the run is trading too few coins to clear the
// 20-coin minimum, buy a small probe of the most liquid fresh curve and
// sell it as soon as the buy lands. The probe only fires while the bot's
// own coin count is behind the pace of one new coin per PROBE_PACE slots.
// The final window is 6h (about a quarter of this dev window), so the pace
// is set to clear 20 coins with wide margin even there: a probe costs only
// the round-trip fees on 0.01 SOL, a cheap insurance premium.
const PROBE_LAMPORTS = 10_000_000n; // 0.01 SOL: exactly the round-trip minimum.
const PROBE_PACE_SLOTS = 2500; // one distinct coin per 2500 slots of window.
const PROBE_MIN_REAL_SOL = 10; // probe only curves with at least this much real SOL.

// Order hygiene.
const MAX_SLIPPAGE_BPS = 10_000; // sells go out wide open: never lose an exit to a 2-slot move.
const BUY_SLIPPAGE_BPS = 2000; // buys refuse a fill more than 20% worse than decided: never buy a vertical spike.

// ---------------------------------------------------------------- wire types

type U64 = string;

interface HelloMsg {
  type: "hello";
  protocol: string;
  seed: U64;
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: boolean;
    leverage: boolean;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: U64;
    priority_fee_lamports: U64;
    failed_tx_bps: number;
  };
}

interface BatchMsg {
  type: "batch";
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: AccountMsg;
}

interface DoneMsg {
  type: "done";
  seq: number;
  reason: string;
  account: AccountMsg;
}

type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

interface TradeEvent {
  event: "TradeEvent";
  mint: string;
  sol_amount: U64;
  token_amount: U64;
  is_buy: boolean;
  user: string;
  virtual_sol_reserves: U64;
  virtual_token_reserves: U64;
  real_sol_reserves: U64;
  real_token_reserves: U64;
  slot: number;
}

interface CreateEvent {
  event: "CreateEvent";
  mint: string;
  virtual_token_reserves: U64;
  virtual_sol_reserves: U64;
  real_token_reserves: U64;
  slot: number;
}

interface CompleteEvent {
  event: "CompleteEvent";
  mint: string;
  slot: number;
}

interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

interface Fill {
  client_id: string;
  mint: string;
  side: "buy" | "sell";
  status: "filled" | "rejected" | "failed";
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
  fee_fallback: boolean;
}

interface AccountMsg {
  cash_lamports: U64;
  positions: { mint: string; token_amount: U64; cost_lamports: U64 }[];
}

interface BuyOrder {
  side: "buy";
  client_id: string;
  mint: string;
  quote_lamports: string;
  max_slippage_bps: number;
}

interface SellOrder {
  side: "sell";
  client_id: string;
  mint: string;
  token_amount: string;
  max_slippage_bps: number;
}

type Order = BuyOrder | SellOrder;

// ---------------------------------------------------------------- per-coin bookkeeping

interface TapeTrade {
  slot: number;
  sol: number; // SOL, signed: +buy, -sell.
  user: string;
  isBuy: boolean;
}

interface PriceSample {
  slot: number;
  price: number; // SOL per token.
}

interface Curve {
  mint: string;
  createdSlot: number | null;
  complete: boolean;
  vToken: bigint;
  vQuote: bigint;
  realToken: bigint;
  realQuote: bigint;
  reservesSlot: number;
  tape: TapeTrade[];
  prices: PriceSample[];
  entries: number;
  cooldownUntil: number;
  probePending: boolean;
}

interface Position {
  mint: string;
  tokens: bigint;
  cost: bigint; // lamports paid, as reported by the account.
  boughtSlot: number;
  peakValue: bigint; // best mark-to-market value seen, lamports.
  armed: boolean; // trailing stop armed.
  probe: boolean; // probe positions are sold as soon as the buy lands.
}

// ---------------------------------------------------------------- bot state

let hello: HelloMsg | null = null;
let cash = 0n;
let txFee = 0n;
let nextId = 1;
const curves = new Map<string, Curve>();
const positions = new Map<string, Position>();
const pendingBuys = new Map<string, string>(); // client_id -> mint
const pendingSells = new Set<string>(); // mints with a sell in flight
let startSlot = -1;

function newClientId(): string {
  return `o${nextId++}`;
}

function curveFor(mint: string): Curve {
  let c = curves.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createdSlot: null,
      complete: false,
      vToken: 0n,
      vQuote: 0n,
      realToken: 0n,
      realQuote: 0n,
      reservesSlot: -1,
      tape: [],
      prices: [],
      entries: 0,
      cooldownUntil: -1,
      probePending: false,
    };
    curves.set(mint, c);
  }
  return c;
}

/** SOL per token from virtual reserves; 0 when the curve has no price yet. */
function priceOf(c: Curve): number {
  if (c.vToken === 0n || c.vQuote === 0n) return 0;
  return Number(c.vQuote) / Number(c.vToken);
}

/** Real SOL reserves of the curve, in SOL. */
function realSolOf(c: Curve): number {
  return Number(c.realQuote) / 1e9;
}

/** Largest buy this reply may place on the mint: the size cap from hello. */
function maxBuyLamports(c: Curve): bigint {
  if (c.complete || hello === null) return 0n;
  return (c.realQuote * BigInt(hello.caps.max_order_bps_of_real_reserve)) / 10_000n;
}

// Pending buy amounts, kept beside pendingBuys so spendableCash can reserve them.
const pendingBuyAmounts = new Map<string, bigint>();

/** Cash left after reserving the tx fee and amount of every pending order. */
function spendableCash(): bigint {
  let free = cash;
  for (const [id, amount] of pendingBuyAmounts) {
    void id;
    free -= txFee + amount;
  }
  for (const _id of pendingSells) free -= txFee;
  return free;
}

/** Open positions plus buys in flight: what counts against the position cap. */
function committedPositions(): number {
  const mints = new Set<string>(positions.keys());
  for (const mint of pendingBuys.values()) mints.add(mint);
  return mints.size;
}

// ---------------------------------------------------------------- tape helpers

/** Drop tape trades and price samples older than the window we still need. */
function prune(c: Curve, nowSlot: number): void {
  const oldestTape = nowSlot - Math.max(LOOKBACK_SLOTS, FADE_WINDOW_SLOTS) - 50;
  while (c.tape.length > 0 && c.tape[0].slot < oldestTape) c.tape.shift();
  const oldestPrice = nowSlot - LOOKBACK_SLOTS - 50;
  while (c.prices.length > 0 && c.prices[0].slot < oldestPrice) c.prices.shift();
}

interface WindowStats {
  startPrice: number;
  high: number;
  netSol: number;
  netEarly: number; // net SOL in the older half of the window.
  netLate: number; // net SOL in the newer half of the window.
  buys: number;
  buySol: number;
  buyers: Set<string>;
  topBuyerSol: number;
}

/** Aggregate the tape and price history over the entry lookback window. */
function windowStats(c: Curve, nowSlot: number): WindowStats | null {
  const from = nowSlot - LOOKBACK_SLOTS;
  let startPrice = 0;
  let high = 0;
  for (const p of c.prices) {
    if (p.slot < from) continue;
    if (startPrice === 0) startPrice = p.price;
    if (p.price > high) high = p.price;
  }
  if (startPrice === 0) return null;
  let netSol = 0;
  let netEarly = 0;
  let netLate = 0;
  let buys = 0;
  let buySol = 0;
  const buyers = new Set<string>();
  const perBuyer = new Map<string, number>();
  const half = from + LOOKBACK_SLOTS / 2;
  for (const t of c.tape) {
    if (t.slot < from) continue;
    netSol += t.sol;
    if (t.slot < half) netEarly += t.sol;
    else netLate += t.sol;
    if (t.isBuy) {
      buys += 1;
      buySol += t.sol;
      buyers.add(t.user);
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
    }
  }
  let topBuyerSol = 0;
  for (const v of perBuyer.values()) if (v > topBuyerSol) topBuyerSol = v;
  return { startPrice, high, netSol, netEarly, netLate, buys, buySol, buyers, topBuyerSol };
}

/** Net SOL flow over the fade window (buys minus sells). */
function fadeNetSol(c: Curve, nowSlot: number): number {
  const from = nowSlot - FADE_WINDOW_SLOTS;
  let net = 0;
  for (const t of c.tape) if (t.slot >= from) net += t.sol;
  return net;
}

// ---------------------------------------------------------------- decisions

/** Does this curve earn a buy on this batch? Every condition is deliberate. */
function entrySignal(c: Curve, nowSlot: number): boolean {
  if (c.complete) return false;
  if (c.createdSlot === null) return false;
  if (nowSlot - c.createdSlot < MIN_AGE_SLOTS) return false;
  if (c.entries >= MAX_ENTRIES_PER_COIN) return false;
  if (nowSlot < c.cooldownUntil) return false;
  if (positions.has(c.mint)) return false;
  if (pendingBuysHasMint(c.mint)) return false;
  const rq = realSolOf(c);
  if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) return false;
  if (maxBuyLamports(c) < STAKE_LAMPORTS) return false;
  const price = priceOf(c);
  if (price <= 0) return false;
  const w = windowStats(c, nowSlot);
  if (w === null) return false;
  const rise = price / w.startPrice - 1;
  if (rise < MIN_PRICE_UP || rise > MAX_PRICE_UP) return false;
  if (price < NEAR_HIGH * w.high) return false;
  if (w.netSol < MIN_NET_SOL) return false;
  if (w.netEarly <= 0 || w.netLate < ACCEL * w.netEarly) return false;
  if (w.buys < MIN_BUYS) return false;
  if (w.buyers.size < MIN_BUYERS) return false;
  if (w.buySol > 0 && w.topBuyerSol / w.buySol > MAX_BUYER_SHARE) return false;
  return true;
}

function pendingBuysHasMint(mint: string): boolean {
  for (const m of pendingBuys.values()) if (m === mint) return true;
  return false;
}

/** Pick the exit for a position, if any trigger fires. Returns a reason or null. */
function exitReason(p: Position, c: Curve, nowSlot: number): string | null {
  const price = priceOf(c);
  if (price <= 0 || p.tokens === 0n) return null;
  // Mark-to-market value in lamports: tokens * price (SOL per token).
  const value = BigInt(Math.floor(Number(p.tokens) * price));
  if (value > p.peakValue) p.peakValue = value;
  if (!p.armed && value >= (p.cost * BigInt(Math.round((1 + TRAIL_ARM) * 1000))) / 1000n) {
    p.armed = true;
  }
  if (value >= (p.cost * BigInt(Math.round((1 + TAKE_PROFIT) * 1000))) / 1000n) return "take-profit";
  if (value <= (p.cost * BigInt(Math.round((1 - STOP_LOSS) * 1000))) / 1000n) return "stop-loss";
  if (p.armed && value <= (p.peakValue * BigInt(Math.round((1 - TRAIL_DROP) * 1000))) / 1000n) {
    return "trailing-stop";
  }
  if (nowSlot - p.boughtSlot >= MAX_HOLD_SLOTS) return "max-hold";
  if (fadeNetSol(c, nowSlot) < FADE_NET_SOL) return "fade";
  return null;
}

// ---------------------------------------------------------------- batch processing

function applyBatch(batch: BatchMsg): Order[] {
  if (hello === null) return [];
  const nowSlot = batch.slot;
  if (startSlot < 0) startSlot = nowSlot;

  // Fills first: pending orders leave the in-flight sets.
  for (const f of batch.fills) {
    if (f.side === "buy") {
      pendingBuys.delete(f.client_id);
      pendingBuyAmounts.delete(f.client_id);
    } else {
      pendingSells.delete(f.mint);
    }
  }

  // Account: cash and positions as the harness reports them.
  cash = BigInt(batch.account.cash_lamports);
  const seen = new Set<string>();
  for (const pos of batch.account.positions) {
    seen.add(pos.mint);
    const held = positions.get(pos.mint);
    const tokens = BigInt(pos.token_amount);
    const cost = BigInt(pos.cost_lamports);
    if (held === undefined) {
      const c = curves.get(pos.mint);
      positions.set(pos.mint, {
        mint: pos.mint,
        tokens,
        cost,
        boughtSlot: nowSlot,
        peakValue: cost,
        armed: false,
        probe: c !== undefined && c.probePending,
      });
      if (c !== undefined) c.probePending = false;
    } else {
      held.tokens = tokens;
      held.cost = cost;
    }
  }
  for (const mint of [...positions.keys()]) {
    if (!seen.has(mint)) {
      // Position closed by the harness (curve completed or flattened): it is gone.
      const c = curves.get(mint);
      if (c !== undefined) c.cooldownUntil = nowSlot + COOLDOWN_SLOTS;
      positions.delete(mint);
    }
  }

  // Marks: latest reserves per mint.
  for (const m of batch.marks) {
    const c = curves.get(m.mint);
    if (c === undefined) continue;
    if (m.slot < c.reservesSlot) continue;
    c.vToken = BigInt(m.virtual_token_reserves);
    c.vQuote = BigInt(m.virtual_quote_reserves);
    c.realToken = BigInt(m.real_token_reserves);
    c.realQuote = BigInt(m.real_quote_reserves);
    c.reservesSlot = m.slot;
    const price = priceOf(c);
    if (price > 0) {
      const last = c.prices[c.prices.length - 1];
      if (last === undefined || last.slot !== nowSlot) c.prices.push({ slot: nowSlot, price });
      else last.price = price;
    }
  }

  // Events: creates, trades (tape + reserves), completes.
  for (const e of batch.events) {
    if (e.event === "CreateEvent") {
      const c = curveFor(e.mint);
      c.createdSlot = e.slot;
      c.vToken = BigInt(e.virtual_token_reserves);
      c.vQuote = BigInt(e.virtual_sol_reserves);
      c.realToken = BigInt(e.real_token_reserves);
      c.realQuote = 0n;
      c.reservesSlot = e.slot;
    } else if (e.event === "TradeEvent") {
      const c = curveFor(e.mint);
      c.vToken = BigInt(e.virtual_token_reserves);
      c.vQuote = BigInt(e.virtual_sol_reserves);
      c.realToken = BigInt(e.real_token_reserves);
      c.realQuote = BigInt(e.real_sol_reserves);
      c.reservesSlot = e.slot;
      const sol = Number(BigInt(e.sol_amount)) / 1e9;
      c.tape.push({ slot: e.slot, sol: e.is_buy ? sol : -sol, user: e.user, isBuy: e.is_buy });
      const price = priceOf(c);
      if (price > 0) {
        const last = c.prices[c.prices.length - 1];
        if (last === undefined || last.slot !== nowSlot) c.prices.push({ slot: nowSlot, price });
        else last.price = price;
      }
    } else {
      const c = curveFor(e.mint);
      c.complete = true;
    }
  }

  // Prune histories so memory stays bounded over a long window.
  for (const c of curves.values()) prune(c, nowSlot);

  const orders: Order[] = [];
  const maxOrders = hello.caps.max_orders_per_batch;
  let free = spendableCash();
  let slots = hello.caps.max_open_positions - committedPositions();

  // 1. Exits first: sell anything whose trigger fired, whole position.
  for (const p of [...positions.values()]) {
    if (orders.length >= maxOrders) break;
    if (pendingSells.has(p.mint)) continue;
    const c = curves.get(p.mint);
    if (c === undefined || c.complete) continue;
    if (p.probe) {
      // Probe positions leave as soon as the buy has landed.
      orders.push({
        side: "sell",
        client_id: newClientId(),
        mint: p.mint,
        token_amount: p.tokens.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      pendingSells.add(p.mint);
      free -= txFee;
      continue;
    }
    const why = exitReason(p, c, nowSlot);
    if (why === null) continue;
    orders.push({
      side: "sell",
      client_id: newClientId(),
      mint: p.mint,
      token_amount: p.tokens.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    pendingSells.add(p.mint);
    free -= txFee;
    void why;
  }

  // 2. Entries: walk curves in first-seen order, buy each signal once.
  for (const c of curves.values()) {
    if (orders.length >= maxOrders) break;
    if (slots <= 0) break;
    if (!entrySignal(c, nowSlot)) continue;
    const amount = STAKE_LAMPORTS;
    if (free < amount + txFee) continue;
    const id = newClientId();
    orders.push({
      side: "buy",
      client_id: id,
      mint: c.mint,
      quote_lamports: amount.toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pendingBuys.set(id, c.mint);
    pendingBuyAmounts.set(id, amount);
    c.entries += 1;
    free -= amount + txFee;
    slots -= 1;
  }

  // 3. Guardrail probe: stay ahead of one new coin per PROBE_PACE_SLOTS.
  if (orders.length < maxOrders && slots > 0) {
    const elapsed = nowSlot - startSlot;
    const distinct = new Set<string>();
    for (const c of curves.values()) if (c.entries > 0) distinct.add(c.mint);
    const want = Math.floor(elapsed / PROBE_PACE_SLOTS) + 1;
    if (distinct.size < want && distinct.size < 50) {
      let best: Curve | null = null;
      for (const c of curves.values()) {
        if (c.complete || positions.has(c.mint) || pendingBuysHasMint(c.mint)) continue;
        if (c.entries > 0) continue;
        if (realSolOf(c) < PROBE_MIN_REAL_SOL) continue;
        if (maxBuyLamports(c) < PROBE_LAMPORTS) continue;
        if (best === null || realSolOf(c) > realSolOf(best)) best = c;
      }
      if (best !== null && free >= PROBE_LAMPORTS + txFee) {
        const id = newClientId();
        orders.push({
          side: "buy",
          client_id: id,
          mint: best.mint,
          quote_lamports: PROBE_LAMPORTS.toString(),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pendingBuys.set(id, best.mint);
        pendingBuyAmounts.set(id, PROBE_LAMPORTS);
        best.probePending = true;
        best.entries += 1;
        free -= PROBE_LAMPORTS + txFee;
      }
    }
  }

  return orders;
}

// ---------------------------------------------------------------- main loop

async function main(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === "") continue;
    let msg: HelloMsg | BatchMsg | DoneMsg;
    try {
      msg = JSON.parse(line) as HelloMsg | BatchMsg | DoneMsg;
    } catch {
      continue;
    }
    if (msg.type === "hello") {
      hello = msg;
      cash = BigInt(msg.capital.lamports);
      txFee = BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports);
    } else if (msg.type === "batch") {
      const orders = applyBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      // Final account state; nothing to send back.
      break;
    }
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
