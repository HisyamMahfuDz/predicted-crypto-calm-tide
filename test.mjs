// Offline acceptance checks: tagging, nonce shape, allocation caps,
// slicing, and the endgame clock. Run: node test.mjs
import assert from "node:assert/strict";
import { ASSETS, LIMITS, targetWeights, sliceTrade, rotationTrade, orderTag, endgameScale } from "./strategy.mjs";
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
const soft = targetWeights(series, LIMITS.softDrawdown + 0.001);
assert.ok(soft["BTC-USD"] < targets["BTC-USD"], "soft brake trims");
const hard = targetWeights(series, LIMITS.hardDrawdown + 0.001);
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
assert.equal(rotationTrade(quietPlan, 16, 60, 0), null, "fills already enough");
assert.equal(rotationTrade(quietPlan, 3, 60, 0.01), null, "drawdown blocks rotation");
const busyPlan = quietPlan.map((p, i) => (i === 0 ? { ...p, tradeUsd: 400 } : p));
assert.equal(rotationTrade(busyPlan, 3, 60, 0), null, "real rebalance wins");

// Endgame clock.
const end = Date.parse("2026-12-23T12:00:00Z");
assert.equal(endgameScale(end - 3 * 3600e3, end), 1);
assert.equal(endgameScale(end - 45 * 60e3, end), 0.85);
assert.equal(endgameScale(end - 20 * 60e3, end), 0.5);
assert.equal(endgameScale(end - 5 * 60e3, end), 0);

console.log("all acceptance checks passed");
