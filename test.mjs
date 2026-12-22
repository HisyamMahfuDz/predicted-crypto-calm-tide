// Offline acceptance checks: tagging, nonce shape, allocation caps,
// slicing, and the endgame clock. Run: node test.mjs
import assert from "node:assert/strict";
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
  lockRatioSafe,
  plannedExitSells,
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

// Hysteresis: the halve brake engages past 0.15%, holds through the
// band down to 0.10%, and only then releases — no flip-flop at the line.
assert.equal(nextBrakeState(false, 0.0012), false, "inside band, was off: stays off");
assert.equal(nextBrakeState(false, 0.0016), true, "past soft line: engages");
assert.equal(nextBrakeState(true, 0.0012), true, "inside band, was on: holds");
assert.equal(nextBrakeState(true, 0.0011), true, "still above release line: holds");
assert.equal(nextBrakeState(true, 0.0009), false, "below release line: releases");
const heldBrake = targetWeights(series, 0.0012, true);
assert.ok(heldBrake["BTC-USD"] < targets["BTC-USD"], "held brake still trims inside band");
const releasedBrake = targetWeights(series, 0.0012, false);
assert.equal(releasedBrake["BTC-USD"], targets["BTC-USD"], "released brake leaves targets full");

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
assert.equal(LIMITS.rotationUntilOrders, 24);
assert.equal(LIMITS.maxOrders, 44, "order cap unchanged");
assert.ok(rotationTrade(quietPlan, 23, 60, 0), "rotation still runs at 23 orders");
assert.equal(rotationTrade(quietPlan, 24, 60, 0), null, "rotation stops at 24 orders");
assert.equal(rotationTrade(quietPlan, 3, 60, 0.01), null, "drawdown blocks rotation");
const busyPlan = quietPlan.map((p, i) => (i === 0 ? { ...p, tradeUsd: 400 } : p));
assert.equal(rotationTrade(busyPlan, 3, 60, 0), null, "real rebalance wins");

// Profit lock: needs the fills gate met, equity net of the conservative
// exit fee at/above the lock line, AND a post-exit final-tagged ratio
// of at least 82%; never re-triggers once locked.
assert.equal(estimateExitFee(10000), 20);
const safeRatio = { finalTagged: 20, acceptedTotal: 24, plannedExitSells: 3 }; // 23/27 = 85%
assert.equal(shouldLockProfit({ windowFills: 9, equity: 100100, grossPositionUsd: 9000, locked: false, ...safeRatio }), false, "fills gate first");
assert.equal(shouldLockProfit({ windowFills: 10, equity: 100014, grossPositionUsd: 0, locked: false, ...safeRatio }), false, "below lock line");
assert.equal(shouldLockProfit({ windowFills: 10, equity: 100030, grossPositionUsd: 9000, locked: false, ...safeRatio }), false, "exit fee eats the margin");
assert.equal(shouldLockProfit({ windowFills: 10, equity: 100040, grossPositionUsd: 9000, locked: false, ...safeRatio }), true, "net of fees clears the line, ratio safe");
assert.equal(shouldLockProfit({ windowFills: 25, equity: 100500, grossPositionUsd: 0, locked: true, ...safeRatio }), false, "already locked stays locked");

// Ratio guard: early in the race most accepted orders carry pre-final
// tags, so even a rich equity must NOT lock yet — it would freeze a
// sub-80% tagged ratio forever. Locking waits for dilution.
const earlyRatio = { finalTagged: 1, acceptedTotal: 4, plannedExitSells: 3 }; // 4/7 = 57%
assert.equal(lockRatioSafe(earlyRatio), false, "early ratio unsafe");
assert.equal(shouldLockProfit({ windowFills: 12, equity: 100500, grossPositionUsd: 1000, locked: false, ...earlyRatio }), false, "lock delayed while ratio unsafe");
assert.equal(lockRatioSafe(safeRatio), true, "diluted ratio safe");
assert.equal(lockRatioSafe({ finalTagged: 40, acceptedTotal: 49, plannedExitSells: 1 }), true, "exactly 82% (41/50) is safe");
assert.equal(lockRatioSafe({ finalTagged: 16, acceptedTotal: 21, plannedExitSells: 3 }), false, "19/24 = 79% unsafe");
assert.equal(lockRatioSafe({ finalTagged: 20, acceptedTotal: null, plannedExitSells: 3 }), false, "unknown accepted total: fail closed");
assert.equal(lockRatioSafe({ finalTagged: 0, acceptedTotal: 0, plannedExitSells: 0 }), false, "no orders: no lock");

// Planned exit sells: only positions over $10 would actually be sent,
// capped at the three assets.
assert.equal(plannedExitSells([{ currentUsd: 350 }, { currentUsd: 5 }, { currentUsd: 11 }]), 2);
assert.equal(plannedExitSells([{ currentUsd: 350 }, { currentUsd: 20 }, { currentUsd: 11 }, { currentUsd: 999 }]), 3, "capped at 3");
assert.equal(plannedExitSells([{ currentUsd: 10 }, { currentUsd: 0 }]), 0, "$10 exactly is dust, not sold");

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
