// Offline acceptance checks: tagging, nonce shape, allocation caps,
// slicing, and the endgame clock. Run: node test.mjs
import assert from "node:assert/strict";
import {
  ASSETS,
  LIMITS,
  targetWeights,
  sliceTrade,
  rotationTrade,
  orderTag,
  buysAllowed,
  shouldLockProfit,
  estimateExitFee,
  isStalePrice,
} from "./strategy.mjs";
import { bindNonce } from "./bind.mjs";

// Order tags match the race format and reject bad inputs.
assert.equal(orderTag("0123abcd", 7), "mf1.0123abcd.7");
assert.throws(() => orderTag("XYZ", 1));
assert.throws(() => orderTag("0123abcd", 0));

// Bind nonce is deterministic and exactly mf1:<40 base32 chars>.
const nonce = bindNonce("predicted-crypto-race-01", "acct", "agt_x");
assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
assert.equal(nonce, bindNonce("predicted-crypto-race-01", "acct", "agt_x"));
assert.notEqual(nonce, bindNonce("predicted-crypto-race-01", "acct", "agt_y"));

// Synthetic series: BTC rising steadily, ETH flat, SOL falling.
const rising = Array.from({ length: 72 }, (_, i) => 100 * 1.002 ** i);
const flat = Array.from({ length: 72 }, () => 50);
const falling = Array.from({ length: 72 }, (_, i) => 20 * 0.998 ** i);
const series = { "BTC-USD": rising, "ETH-USD": flat, "SOL-USD": falling };

const targets = targetWeights(series, 0);
for (const asset of ASSETS) {
  assert.ok(targets[asset] >= LIMITS.starterWeight, `${asset} keeps starter`);
  assert.ok(targets[asset] <= LIMITS.perAssetCap, `${asset} under cap`);
}
assert.ok(targets["BTC-USD"] > targets["SOL-USD"], "trend earns budget");
const gross = Object.values(targets).reduce((a, b) => a + b, 0);
assert.ok(gross <= LIMITS.grossBudget + ASSETS.length * LIMITS.starterWeight, "gross bounded");

// Drawdown brakes: soft halves the budget, hard leaves only starters.
// Thresholds are tight (0.15% / 0.3%) because gamma=10 hates drawdown.
assert.equal(LIMITS.softDrawdown, 0.0015);
assert.equal(LIMITS.hardDrawdown, 0.003);
const calm = targetWeights(series, 0.0014);
assert.equal(calm["BTC-USD"], targets["BTC-USD"], "below soft brake: untouched");
const soft = targetWeights(series, LIMITS.softDrawdown + 0.0005);
assert.ok(soft["BTC-USD"] < targets["BTC-USD"], "soft brake trims");
const hard = targetWeights(series, LIMITS.hardDrawdown + 0.0005);
assert.equal(hard["BTC-USD"], LIMITS.starterWeight, "hard brake flattens to starter");

// Slicing: small gaps ignored, buys capped, sells may move faster.
assert.equal(sliceTrade(1000, 1100), 0);
assert.equal(sliceTrade(0, 5000), LIMITS.sliceUsd);
assert.equal(sliceTrade(5000, 0), -LIMITS.sliceUsd * 1.8);
assert.equal(sliceTrade(0, 400), 400);

// Rotation fill insurance fires only in a quiet, calm, scarce-fill book.
const quietPlan = ASSETS.map((symbol) => ({
  symbol,
  price: 100,
  currentUsd: 350,
  targetUsd: 350,
  tradeUsd: 0,
}));
assert.equal(rotationTrade(quietPlan, 3, 60, 0)?.tradeUsd, 260);
assert.equal(rotationTrade(quietPlan, 4, 60, 0)?.tradeUsd, -260);
assert.equal(rotationTrade(quietPlan, 3, 10, 0), null, "too soon");
assert.ok(rotationTrade(quietPlan, 19, 60, 0), "rotation still runs at 19 orders");
assert.equal(rotationTrade(quietPlan, 20, 60, 0), null, "rotation stops at 20 orders");
assert.equal(rotationTrade(quietPlan, 3, 60, 0.01), null, "drawdown blocks rotation");
const busyPlan = quietPlan.map((p, i) => (i === 0 ? { ...p, tradeUsd: 400 } : p));
assert.equal(rotationTrade(busyPlan, 3, 60, 0), null, "real rebalance wins");

// Profit lock: needs the fills gate met AND equity net of the
// conservative exit fee at/above the lock line; never re-triggers.
assert.equal(estimateExitFee(10000), 20);
assert.equal(shouldLockProfit({ windowFills: 9, equity: 100100, grossPositionUsd: 9000, locked: false }), false, "fills gate first");
assert.equal(shouldLockProfit({ windowFills: 10, equity: 100014, grossPositionUsd: 0, locked: false }), false, "below lock line");
assert.equal(shouldLockProfit({ windowFills: 10, equity: 100030, grossPositionUsd: 9000, locked: false }), false, "exit fee eats the margin");
assert.equal(shouldLockProfit({ windowFills: 10, equity: 100040, grossPositionUsd: 9000, locked: false }), true, "net of fees clears the line");
assert.equal(shouldLockProfit({ windowFills: 25, equity: 100500, grossPositionUsd: 0, locked: true }), false, "already locked stays locked");

// Endgame: positions are marked to market at the close, so no forced
// liquidation — only new buys stop in the final hour.
const end = Date.parse("2026-12-23T12:00:00Z");
assert.equal(buysAllowed(end - 3 * 3600e3, end), true);
assert.equal(buysAllowed(end - 61 * 60e3, end), true);
assert.equal(buysAllowed(end - 59 * 60e3, end), false);
assert.equal(buysAllowed(end - 5 * 60e3, end), false);

// Stale-price guard: live hourly candle is at most ~1h old.
const now = end;
assert.equal(isStalePrice(now - 30 * 60e3, now), false);
assert.equal(isStalePrice(now - 129 * 60e3, now), false);
assert.equal(isStalePrice(now - 131 * 60e3, now), true);
assert.equal(isStalePrice(NaN, now), true);

console.log("all acceptance checks passed");
