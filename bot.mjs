// Live paper-trading runner for Calm Tide Crypto on predicted.gg.
// Runs on the entrant's own machine; the make.fun sandbox never sees this.
// Every race order carries client_order_id mf1.<commit8>.<n> with a counter
// persisted BEFORE the order is sent, so a crash/restart can never reuse a
// tag (client_order_id is also the venue idempotency key).
//
// Usage: CT_API_KEY=... RACE_COMMIT8=<8 hex> node bot.mjs [--once|--dry-run]
// Optional env: PREDICTED_API_URL, BOT_STATE (state file path),
// RACE_END_ISO (default 2026-12-23T12:00:00Z), CYCLE_SECONDS (default 480).

import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import {
  ASSETS,
  LIMITS,
  targetWeights,
  sliceTrade,
  rotationTrade,
  orderTag,
  endgameScale,
} from "./strategy.mjs";

const API = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/$/, "");
const KEY = process.env.CT_API_KEY || "";
const COMMIT8 = (process.env.RACE_COMMIT8 || "").toLowerCase();
const STATE_PATH = process.env.BOT_STATE || "./bot-state.json";
const RACE_END = Date.parse(process.env.RACE_END_ISO || "2026-12-23T12:00:00Z");
const CYCLE_MS = Math.max(60, Number(process.env.CYCLE_SECONDS || 480)) * 1000;
const DRY = process.argv.includes("--dry-run");
const ONCE = process.argv.includes("--once") || DRY;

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
  return { counter: 0, ordersSent: 0, startEquity: null, peakEquity: null, lastOrderAt: {} };
}

function saveState(state) {
  const tmp = `${STATE_PATH}.tmp`;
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
// single feed outage never leaves the bot blind mid-race.
async function hourlyCloses(symbol) {
  try {
    const res = await fetch(
      `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=3600`,
      { headers: { "User-Agent": "calm-tide-crypto/1.0" } },
    );
    if (!res.ok) throw new Error(`coinbase ${res.status}`);
    const rows = await res.json(); // [time, low, high, open, close, volume], newest first
    return rows.map((r) => Number(r[4])).reverse().slice(-72);
  } catch (err) {
    log("feed_fallback", { symbol, error: String(err).slice(0, 120) });
    const pair = { "BTC-USD": "XBTUSD", "ETH-USD": "ETHUSD", "SOL-USD": "SOLUSD" }[symbol];
    const res = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`);
    const body = await res.json();
    const rows = Object.values(body.result).find(Array.isArray);
    return rows.map((r) => Number(r[4])).slice(-72);
  }
}

function positionUsd(positions, symbol, price) {
  const rows = Array.isArray(positions) ? positions : positions.positions || [];
  const row = rows.find((p) => (p.symbol || p.instrument) === symbol);
  if (!row) return 0;
  const qty = Number(row.qty ?? row.quantity ?? row.size ?? 0);
  const mark = Number(row.mark_price ?? row.current_price ?? price);
  return qty * mark;
}

async function placeOrder(state, symbol, usd, price) {
  const qty = Math.abs(usd) / price;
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

async function cycle(state) {
  const account = await api("/v1/account");
  const positions = await api("/v1/positions");
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error("bad equity read");
  if (state.startEquity === null) state.startEquity = equity;
  state.peakEquity = Math.max(state.peakEquity ?? equity, equity);
  const drawdown = Math.max(0, 1 - equity / state.peakEquity);
  saveState(state);

  const series = {};
  const prices = {};
  for (const symbol of ASSETS) {
    series[symbol] = await hourlyCloses(symbol);
    prices[symbol] = series[symbol][series[symbol].length - 1];
  }
  const scale = endgameScale(Date.now(), RACE_END);
  const targets = targetWeights(series, drawdown);
  const plan = ASSETS.map((symbol) => {
    const currentUsd = positionUsd(positions, symbol, prices[symbol]);
    const targetUsd = targets[symbol] * equity * scale;
    return { symbol, price: prices[symbol], currentUsd, targetUsd, tradeUsd: sliceTrade(currentUsd, targetUsd) };
  });
  log("cycle", {
    equity: Math.round(equity),
    drawdown: Number(drawdown.toFixed(5)),
    endgameScale: scale,
    ordersSent: state.ordersSent,
    plan: plan.map((p) => ({
      symbol: p.symbol,
      current: Math.round(p.currentUsd),
      target: Math.round(p.targetUsd),
      trade: Math.round(p.tradeUsd),
    })),
  });
  if (DRY) return;

  const lastAny = Math.max(0, ...Object.values(state.lastOrderAt));
  const rotation = rotationTrade(
    plan,
    state.ordersSent,
    lastAny ? (Date.now() - lastAny) / 60000 : 999,
    drawdown,
  );
  if (rotation && scale === 1) {
    log("rotation", { symbol: rotation.symbol, tradeUsd: rotation.tradeUsd });
    try {
      await placeOrder(state, rotation.symbol, rotation.tradeUsd, rotation.price);
    } catch (err) {
      log("order_error", { symbol: rotation.symbol, error: String(err).slice(0, 240) });
    }
    return;
  }

  for (const step of plan) {
    if (step.tradeUsd === 0) continue;
    if (state.ordersSent >= LIMITS.maxOrders) {
      log("order_budget_reached");
      return;
    }
    const sinceLast = Date.now() - (state.lastOrderAt[step.symbol] || 0);
    if (step.tradeUsd > 0 && sinceLast < 20 * 60 * 1000) continue; // buys pace themselves
    try {
      await placeOrder(state, step.symbol, step.tradeUsd, step.price);
    } catch (err) {
      log("order_error", { symbol: step.symbol, error: String(err).slice(0, 240) });
    }
  }
}

const state = loadState();
log("start", { dryRun: DRY, commit8: DRY ? null : COMMIT8, counter: state.counter });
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
