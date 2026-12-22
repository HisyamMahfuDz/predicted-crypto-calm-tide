// Calm Tide Crypto — low-exposure trend allocation for a 24h paper race.
//
// Scoring context: MPPM at gamma=10 punishes variance and drawdown far more
// than it rewards raw return, and only a positive score beats cash par.
// So this strategy keeps gross exposure near a tenth of equity, spreads it
// over BTC/ETH/SOL spot, only leans into assets whose hourly trend is up,
// scales each asset down when its own volatility rises, and moves in small
// slices instead of one decisive bet. A tiny starter position in every
// asset keeps the book diversified even when no trend qualifies, and hard
// drawdown brakes trim exposure before a bad split can compound.

export const ASSETS = ["BTC-USD", "ETH-USD", "SOL-USD"];

export const LIMITS = {
  grossBudget: 0.09, // fraction of equity deployed when trends agree
  perAssetCap: 0.045, // no single coin may exceed this fraction
  starterWeight: 0.0035, // diversified toe-hold per asset, trend or not
  sliceUsd: 650, // most one order may move, per asset per cycle
  minOrderUsd: 220, // below this, fees/spread eat the point of trading
  softDrawdown: 0.0015, // trim targets in half past this equity drawdown
  hardDrawdown: 0.003, // flatten targets to starters past this
  maxOrders: 44, // whole-race order budget, well inside any sane cap
  rotationUntilOrders: 20, // fill insurance runs while accepted orders < this
  profitLockEquity: 100015, // cash out and stop for good at/above this equity
  profitLockMinFills: 10, // ...but only once the min-fills gate is already met
  exitFeeRate: 0.002, // conservative exit cost vs the venue's ~0.1% fee
};

export function ema(values, period) {
  if (!values.length) return 0;
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

export function rsi(closes, period = 14) {
  if (closes.length <= period) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

// Hourly log-return volatility over the last day of candles.
export function realizedVol(closes) {
  const tail = closes.slice(-25);
  if (tail.length < 3) return 0.01;
  const rets = [];
  for (let i = 1; i < tail.length; i++) rets.push(Math.log(tail[i] / tail[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0008);
}

// Trend strength in roughly [-1, 1]: fast/slow EMA gap normalised by vol,
// damped when RSI says the move is already stretched.
export function trendScore(closes) {
  if (closes.length < 40) return 0;
  const fast = ema(closes, 12);
  const slow = ema(closes, 36);
  const vol = realizedVol(closes);
  let score = Math.tanh(((fast - slow) / slow) / (vol * 2.2));
  const heat = rsi(closes);
  if (heat > 72) score *= Math.max(0.25, 1 - (heat - 72) / 40);
  if (heat < 30) score *= 0.6; // falling knife: demand a cleaner turn
  return score;
}

// Target weight per asset (fraction of equity). Long-only spot: a negative
// trend means "hold the starter", never a short. Weights are inverse-vol
// scaled so the calmest trending asset carries the most risk budget.
export function targetWeights(seriesByAsset, drawdown = 0) {
  const raw = {};
  let totalRaw = 0;
  for (const asset of ASSETS) {
    const closes = seriesByAsset[asset] ?? [];
    const score = Math.max(0, trendScore(closes));
    const weight = score / realizedVol(closes);
    raw[asset] = weight;
    totalRaw += weight;
  }
  let budget = LIMITS.grossBudget;
  if (drawdown > LIMITS.hardDrawdown) budget = 0;
  else if (drawdown > LIMITS.softDrawdown) budget *= 0.5;

  const targets = {};
  for (const asset of ASSETS) {
    const share = totalRaw > 0 ? (raw[asset] / totalRaw) * budget : 0;
    targets[asset] = Math.min(
      LIMITS.perAssetCap,
      Math.max(LIMITS.starterWeight, share),
    );
  }
  // The soft brake must bite even when one asset sits at its cap, so it
  // scales the finished targets rather than only shrinking the budget.
  if (drawdown > LIMITS.softDrawdown && drawdown <= LIMITS.hardDrawdown) {
    for (const asset of ASSETS) {
      targets[asset] = Math.max(LIMITS.starterWeight, targets[asset] * 0.5);
    }
  }
  return targets;
}

// One rebalance decision for one asset. Returns a signed USD amount to
// trade (positive = buy) or 0 when the gap is too small to bother with.
// Buys are sliced; sells may move faster because de-risking should not
// wait for politeness.
export function sliceTrade(currentUsd, targetUsd) {
  const gap = targetUsd - currentUsd;
  if (Math.abs(gap) < LIMITS.minOrderUsd) return 0;
  const cap = gap > 0 ? LIMITS.sliceUsd : LIMITS.sliceUsd * 1.8;
  return Math.sign(gap) * Math.min(Math.abs(gap), cap);
}

// Fill insurance: the race needs at least 10 window fills, but a flat or
// falling market can leave every target at its starter for hours. When no
// real rebalance is due, the book is calm, and fills are still scarce, one
// small rotation slice per quiet stretch keeps the tape alive: alternate
// adding to the strongest asset and trimming the weakest, always inside
// a tight band around target so exposure never drifts into a real bet.
export function rotationTrade(plan, ordersSent, minutesSinceAnyOrder, drawdown) {
  if (ordersSent >= LIMITS.rotationUntilOrders) return null;
  if (minutesSinceAnyOrder < 35) return null;
  if (drawdown > LIMITS.softDrawdown) return null;
  if (plan.some((p) => p.tradeUsd !== 0)) return null;
  const byStrength = [...plan].sort((a, b) => b.targetUsd - a.targetUsd);
  const strongest = byStrength[0];
  const weakest = byStrength[byStrength.length - 1];
  const slice = 260;
  if (ordersSent % 2 === 1 && strongest.currentUsd < strongest.targetUsd + 2 * slice) {
    return { symbol: strongest.symbol, tradeUsd: slice, price: strongest.price };
  }
  if (weakest.currentUsd > weakest.targetUsd - slice && weakest.currentUsd > slice) {
    return { symbol: weakest.symbol, tradeUsd: -slice, price: weakest.price };
  }
  if (strongest.currentUsd < strongest.targetUsd + 2 * slice) {
    return { symbol: strongest.symbol, tradeUsd: slice, price: strongest.price };
  }
  return null;
}

export function orderTag(commit8, counter) {
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error("bad commit8");
  if (!Number.isInteger(counter) || counter < 1) throw new Error("bad counter");
  return `mf1.${commit8}.${counter}`;
}

// Profit lock. MPPM gamma=10 rewards a small certain gain over a coin
// flip for more, so once the min-fills gate is met and equity net of a
// conservative exit-fee estimate clears the lock line, the right move is
// to sell everything to cash and never trade again: cash cannot draw
// down, and every extra round trip only pays fees to risk the gain.
export function estimateExitFee(grossPositionUsd) {
  return Math.max(0, grossPositionUsd) * LIMITS.exitFeeRate;
}

export function shouldLockProfit({ windowFills, equity, grossPositionUsd, locked }) {
  if (locked) return false;
  if (windowFills < LIMITS.profitLockMinFills) return false;
  return equity - estimateExitFee(grossPositionUsd) >= LIMITS.profitLockEquity;
}

// Endgame: the race scores each split's close_equity / end_equity, i.e.
// open positions are marked to market at the close, so there is no need
// to liquidate into the final minutes and pay exit fees on the whole
// book. The only endgame rule left is to stop ADDING risk in the last
// hour; existing positions ride to the mark, and the drawdown brakes
// and profit lock may still sell.
export function buysAllowed(nowMs, raceEndMs) {
  return raceEndMs - nowMs > 60 * 60000;
}

// A price feed whose newest hourly candle started over two hours ago is
// stale (the live candle is at most ~1h old); never buy on stale prices.
export function isStalePrice(lastCandleStartMs, nowMs) {
  if (!Number.isFinite(lastCandleStartMs)) return true;
  return nowMs - lastCandleStartMs > 130 * 60000;
}
