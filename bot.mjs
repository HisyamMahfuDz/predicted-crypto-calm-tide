// Live paper-trading runner for Calm Tide Crypto on predicted.gg.
// Runs on the entrant's own machine; the make.fun sandbox never sees this.
// Every race order carries client_order_id mf1.<commit8>.<n> with a counter
// persisted BEFORE the order is sent, so a crash/restart can never reuse a
// tag (client_order_id is also the venue idempotency key). The counter is
// per-commit: a new submitted commit restarts it at 1, while the total
// accepted-order count, peak equity and profit-lock flag carry over.
//
// Profit lock: once window fills >= 10 and equity net of a conservative
// exit-fee estimate reaches the lock line, sell everything to cash and
// never trade again — but only when the final-commit tagged ratio after
// the exit sells would still clear 82%; while the ratio is unsafe the
// lock is delayed (never latched) and normal trading/rotation continue
// so more final-tagged orders can dilute the pre-final ones. The lock
// is two-phase (locking -> locked), both persisted, so a restart
// mid-exit finishes the exit instead of resuming normal trading, and a
// restart after the lock stays in cash forever.
//
// Usage: CT_API_KEY=... RACE_COMMIT8=<8 hex> node bot.mjs [--once|--dry-run]
// Optional env: PREDICTED_API_URL, PREDICTED_HANDLE, BOT_STATE (state file
// path), RACE_START_ISO, RACE_END_ISO (default 2026-12-23T12:00:00Z),
// CYCLE_SECONDS (default 480).

import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import {
  ASSETS,
  LIMITS,
  targetWeights,
  nextBrakeState,
  sliceTrade,
  rotationTrade,
  orderTag,
  buysAllowed,
  shouldLockProfit,
  profitLockReady,
  lockRatioSafe,
  plannedExitSells,
  estimateExitFee,
  isStalePrice,
} from "./strategy.mjs";

const API = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/$/, "");
const KEY = process.env.CT_API_KEY || "";
const COMMIT8 = (process.env.RACE_COMMIT8 || "").toLowerCase();
const STATE_PATH = process.env.BOT_STATE || "./bot-state.json";
const RACE_END = Date.parse(process.env.RACE_END_ISO || "2026-12-23T12:00:00Z");
const RACE_START_ISO = process.env.RACE_START_ISO || "2026-12-22T12:00:00Z";
const CYCLE_MS = Math.max(60, Number(process.env.CYCLE_SECONDS || 480)) * 1000;
const DRY = process.argv.includes("--dry-run");
const ONCE = process.argv.includes("--once") || DRY;

// Agent handle for the public window snapshot (fills / accepted orders).
// Env wins; otherwise read it from the committed PREDICTED.json beside us.
let HANDLE = process.env.PREDICTED_HANDLE || "";
if (!HANDLE) {
  try {
    HANDLE = JSON.parse(readFileSync(new URL("./PREDICTED.json", import.meta.url), "utf8")).handle || "";
  } catch {
    HANDLE = "";
  }
}

if (!KEY) throw new Error("CT_API_KEY is required");
if (!DRY) orderTag(COMMIT8, 1); // validate tag inputs before any trading

function log(event, fields = {}) {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
}

function loadState() {
  if (existsSync(STATE_PATH)) {
    try {
      return JSON.parse(readFileSync(STATE_PATH, "utf8"));
    } catch {
      log("state_unreadable_starting_fresh");
    }
  }
  return {
    counter: 0,
    ordersSent: 0,
    startEquity: null,
    peakEquity: null,
    lastOrderAt: {},
    commit8: null,
    locked: false,
    locking: false,
    lockEquity: null,
    windowFills: 0,
    finalTaggedOrders: 0, // accepted orders tagged with the running commit
    acceptedTotal: null, // scorer snapshot orders_accepted, once read
    brakeHalved: false, // soft-brake hysteresis state
  };
}

// Atomic state write (tmp + rename): a crash mid-write can never leave a
// torn file that loses the tag counter, peak equity, or lock flag.
function saveState(state) {
  const tmp = `${STATE_PATH}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE_PATH);
}

async function api(path, options = {}) {
  const res = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
      "User-Agent": "calm-tide-crypto/1.0",
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 300) };
  }
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

// Public hourly candles from Coinbase Exchange; Kraken as a fallback so a
// single feed outage never leaves the bot blind mid-race. Returns the
// closes plus when the newest candle started, for the stale-price guard.
async function hourlySeries(symbol) {
  try {
    const res = await fetch(
      `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=3600`,
      { headers: { "User-Agent": "calm-tide-crypto/1.0" } },
    );
    if (!res.ok) throw new Error(`coinbase ${res.status}`);
    const rows = await res.json(); // [time, low, high, open, close, volume], newest first
    const tail = rows.slice(0, 72).reverse();
    return { closes: tail.map((r) => Number(r[4])), lastStartMs: Number(rows[0][0]) * 1000 };
  } catch (err) {
    log("feed_fallback", { symbol, error: String(err).slice(0, 120) });
    const pair = { "BTC-USD": "XBTUSD", "ETH-USD": "ETHUSD", "SOL-USD": "SOLUSD" }[symbol];
    const res = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`);
    const body = await res.json();
    const rows = Object.values(body.result).find(Array.isArray);
    const tail = rows.slice(-72);
    return {
      closes: tail.map((r) => Number(r[4])),
      lastStartMs: Number(tail[tail.length - 1][0]) * 1000,
    };
  }
}

function positionInfo(positions, symbol, price) {
  const rows = Array.isArray(positions)
    ? positions
    : positions.items || positions.positions || [];
  const row = rows.find((p) => (p.symbol || p.instrument) === symbol);
  if (!row) return { qty: 0, usd: 0 };
  const qty = Number(row.qty ?? row.quantity ?? row.size ?? 0);
  const mark = Number(row.mark_price ?? row.current_price ?? price);
  const usd = Number(row.market_value ?? qty * mark);
  return { qty, usd };
}

// Public signed window snapshot: the same gates the scorer reads. Source
// of truth for window fills (profit lock) and total accepted orders
// (rotation stop / tagged ratio) — never a local guess.
async function windowGates() {
  if (!HANDLE) return null;
  const from = encodeURIComponent(RACE_START_ISO);
  const to = encodeURIComponent(new Date(RACE_END).toISOString());
  const res = await fetch(`${API}/v1/agents/${HANDLE}/window?from=${from}&to=${to}&class=crypto`, {
    headers: { "User-Agent": "calm-tide-crypto/1.0" },
  });
  if (!res.ok) throw new Error(`window HTTP ${res.status}`);
  const body = await res.json();
  return body.gates || null;
}

async function placeOrder(state, symbol, usd, price, qtyOverride = null) {
  const qty = qtyOverride ?? Math.abs(usd) / price;
  state.counter += 1;
  state.ordersSent += 1;
  state.lastOrderAt[symbol] = Date.now();
  saveState(state); // persist the tag before the venue ever sees it
  const tag = orderTag(COMMIT8, state.counter);
  const order = {
    client_order_id: tag,
    symbol,
    asset_class: "crypto",
    side: usd > 0 ? "buy" : "sell",
    type: "market",
    time_in_force: "day",
    qty: qty.toFixed(8),
  };
  const reply = await api("/v1/orders", { method: "POST", body: JSON.stringify(order) });
  const placed = reply.order || reply;
  // The final-tag counter only moves once the venue has accepted the
  // order — a rejected send must not inflate the lock ratio. A reply
  // with no status field still means the POST succeeded.
  const status = String(placed.status || "accepted").toLowerCase();
  if (["accepted", "filled", "partially_filled", "open", "new"].includes(status)) {
    state.finalTaggedOrders = (state.finalTaggedOrders || 0) + 1;
    saveState(state);
  }
  log("order", {
    tag,
    symbol,
    side: order.side,
    usd: Math.round(usd),
    status: placed.status || null,
    filledQty: placed.filled_qty ?? null,
    avgFillPrice: placed.avg_fill_price ?? null,
    fees: placed.fees ?? null,
  });
  return placed;
}

// Sell every open position in full (exact held qty, not a USD slice).
// Returns true when the book is flat enough to call the lock complete.
async function exitToCash(state, plan) {
  let allSent = true;
  for (const step of plan) {
    if (step.currentUsd <= 10 || step.qty <= 0) continue;
    try {
      await placeOrder(state, step.symbol, -step.currentUsd, step.price, step.qty);
    } catch (err) {
      allSent = false;
      log("order_error", { symbol: step.symbol, error: String(err).slice(0, 240) });
    }
  }
  return allSent;
}

async function cycle(state) {
  const account = await api("/v1/account");
  const positions = await api("/v1/positions");
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error("bad equity read");
  if (state.startEquity === null) state.startEquity = equity;
  state.peakEquity = Math.max(state.peakEquity ?? equity, equity);
  const drawdown = Math.max(0, 1 - equity / state.peakEquity);

  // Sync fills / accepted orders from the scorer's own snapshot. On a
  // failed read keep the last persisted values rather than guessing.
  let gates = null;
  try {
    gates = await windowGates();
  } catch (err) {
    log("window_read_error", { error: String(err).slice(0, 160) });
  }
  if (gates) {
    if (Number.isFinite(gates.window_fills)) state.windowFills = gates.window_fills;
    if (Number.isFinite(gates.orders_accepted)) {
      state.ordersSent = Math.max(state.ordersSent, gates.orders_accepted);
      state.acceptedTotal = gates.orders_accepted;
    }
  }
  // Soft-brake hysteresis, persisted so a restart cannot reset the band.
  state.brakeHalved = nextBrakeState(Boolean(state.brakeHalved), drawdown);
  saveState(state);

  const series = {};
  const prices = {};
  const stale = {};
  for (const symbol of ASSETS) {
    const feed = await hourlySeries(symbol);
    series[symbol] = feed.closes;
    prices[symbol] = feed.closes[feed.closes.length - 1];
    stale[symbol] = isStalePrice(feed.lastStartMs, Date.now());
  }
  const targets = targetWeights(series, drawdown, state.brakeHalved);
  const plan = ASSETS.map((symbol) => {
    const pos = positionInfo(positions, symbol, prices[symbol]);
    const targetUsd = targets[symbol] * equity;
    return {
      symbol,
      price: prices[symbol],
      qty: pos.qty,
      currentUsd: pos.usd,
      targetUsd,
      tradeUsd: sliceTrade(pos.usd, targetUsd),
      stale: stale[symbol],
    };
  });
  const grossUsd = plan.reduce((sum, p) => sum + Math.max(0, p.currentUsd), 0);
  const canBuy = buysAllowed(Date.now(), RACE_END);
  log("cycle", {
    equity: Math.round(equity),
    drawdown: Number(drawdown.toFixed(5)),
    buysAllowed: canBuy,
    ordersSent: state.ordersSent,
    windowFills: state.windowFills,
    finalTaggedOrders: state.finalTaggedOrders || 0,
    acceptedTotal: state.acceptedTotal ?? null,
    brakeHalved: Boolean(state.brakeHalved),
    taggedOrders: gates?.tagged_orders ?? null,
    locked: Boolean(state.locked),
    locking: Boolean(state.locking),
    plan: plan.map((p) => ({
      symbol: p.symbol,
      current: Math.round(p.currentUsd),
      target: Math.round(p.targetUsd),
      trade: Math.round(p.tradeUsd),
      stale: p.stale,
    })),
  });
  if (DRY) return;

  // Profit lock, phase 2 / already locked: cash is the final position.
  if (state.locked) {
    log("profit_locked_idle", { lockEquity: state.lockEquity, equity: Math.round(equity) });
    return;
  }
  if (state.locking) {
    if (await exitToCash(state, plan)) {
      state.locked = true;
      state.locking = false;
      saveState(state);
      log("profit_lock_complete", { lockEquity: state.lockEquity });
    }
    return;
  }
  // Profit lock, phase 1: persist the intent BEFORE selling, so a crash
  // or restart can only finish the exit, never resume normal trading.
  // Ratio guard first: if equity is ready but the post-exit tagged
  // ratio would fall under 82%, delay — do NOT latch locking — and fall
  // through to rotation/rebalance so final-tagged orders keep accruing.
  const plannedSells = plannedExitSells(plan);
  const ratioInput = {
    finalTagged: state.finalTaggedOrders || 0,
    acceptedTotal: state.acceptedTotal,
    plannedExitSells: plannedSells,
  };
  if (
    profitLockReady({
      windowFills: state.windowFills,
      equity,
      grossPositionUsd: grossUsd,
      locked: false,
    }) &&
    !lockRatioSafe(ratioInput)
  ) {
    log("profit_lock_delayed_ratio", {
      equity: Math.round(equity),
      finalTagged: ratioInput.finalTagged,
      acceptedTotal: ratioInput.acceptedTotal,
      plannedExitSells: plannedSells,
    });
  }
  if (
    shouldLockProfit({
      windowFills: state.windowFills,
      equity,
      grossPositionUsd: grossUsd,
      locked: false,
      ...ratioInput,
    })
  ) {
    state.locking = true;
    state.lockEquity = equity;
    saveState(state);
    log("profit_lock_triggered", {
      equity: Math.round(equity),
      grossUsd: Math.round(grossUsd),
      estExitFee: Number(estimateExitFee(grossUsd).toFixed(2)),
      windowFills: state.windowFills,
    });
    if (await exitToCash(state, plan)) {
      state.locked = true;
      state.locking = false;
      saveState(state);
      log("profit_lock_complete", { lockEquity: state.lockEquity });
    }
    return;
  }

  const lastAny = Math.max(0, ...Object.values(state.lastOrderAt));
  const rotation = rotationTrade(
    plan,
    state.ordersSent,
    lastAny ? (Date.now() - lastAny) / 60000 : 999,
    drawdown,
  );
  if (rotation && canBuy) {
    const step = plan.find((p) => p.symbol === rotation.symbol);
    if (rotation.tradeUsd > 0 && step?.stale) {
      log("rotation_skipped_stale_price", { symbol: rotation.symbol });
      return;
    }
    log("rotation", { symbol: rotation.symbol, tradeUsd: rotation.tradeUsd });
    try {
      await placeOrder(state, rotation.symbol, rotation.tradeUsd, rotation.price);
    } catch (err) {
      log("order_error", { symbol: rotation.symbol, error: String(err).slice(0, 240) });
    }
    return;
  }

  // Sells run first and are never blocked by the order budget or the
  // buy cooldown: a drawdown brake that cannot sell is not a brake.
  // (Profit-lock exits already bypass both via exitToCash above, and
  // rotation never runs while locking/locked because those branches
  // return before it.) Only buys respect maxOrders and pacing.
  const orderedPlan = [...plan].sort((a, b) => a.tradeUsd - b.tradeUsd);
  for (const step of orderedPlan) {
    if (step.tradeUsd === 0) continue;
    if (step.tradeUsd > 0) {
      if (state.ordersSent >= LIMITS.maxOrders) {
        log("order_budget_reached");
        continue;
      }
      if (!canBuy) continue; // endgame: no new risk in the final hour
      if (step.stale) {
        log("buy_skipped_stale_price", { symbol: step.symbol });
        continue;
      }
      const sinceLast = Date.now() - (state.lastOrderAt[step.symbol] || 0);
      if (sinceLast < 20 * 60 * 1000) continue; // buys pace themselves
    }
    try {
      await placeOrder(state, step.symbol, step.tradeUsd, step.price);
    } catch (err) {
      log("order_error", { symbol: step.symbol, error: String(err).slice(0, 240) });
    }
  }
}

const state = loadState();
// New submitted commit => new tag series from 1, and the final-tag
// counter resets with it (only the final commit's tags count). Total
// accepted orders, peak equity and the lock flag are NOT reset.
if (!DRY && state.commit8 !== COMMIT8) {
  log("commit_changed_counter_reset", { from: state.commit8, to: COMMIT8, ordersSent: state.ordersSent });
  state.counter = 0;
  state.finalTaggedOrders = 0;
  state.commit8 = COMMIT8;
  saveState(state);
} else if (!Number.isFinite(state.finalTaggedOrders)) {
  // State written before this counter existed, same commit: every tag
  // already sent under this commit was accepted in practice.
  state.finalTaggedOrders = state.counter || 0;
  saveState(state);
}
log("start", {
  dryRun: DRY,
  commit8: DRY ? null : COMMIT8,
  counter: state.counter,
  ordersSent: state.ordersSent,
  locked: Boolean(state.locked),
});
for (;;) {
  try {
    await cycle(state);
  } catch (err) {
    log("cycle_error", { error: String(err).slice(0, 300) });
  }
  if (ONCE) break;
  if (Date.now() > RACE_END + 5 * 60 * 1000) {
    log("race_over");
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, CYCLE_MS));
}
