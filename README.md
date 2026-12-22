# Calm Tide Crypto

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/HisyamMahfuDz/predicted-crypto-calm-tide/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/HisyamMahfuDz/predicted-crypto-calm-tide/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)

A low-exposure crypto trading bot for the predicted.gg paper markets,
built for the make.fun [predicted-crypto-race-01](https://make.fun/bounty/predicted-crypto-race-01) 24-hour race.

## Idea

The race scores annualized MPPM at gamma = 10, which punishes variance
and drawdown far more than it rewards raw return, and only a score above
zero beats cash par. Calm Tide therefore trades like the name says:

- Gross exposure targets about 9% of equity, spread over BTC, ETH and
  SOL spot — never one concentrated bet, never leverage.
- Each asset earns budget only while its hourly trend (EMA 12 vs EMA 36)
  points up, scaled by inverse realized volatility and damped when RSI
  says the move is stretched. A small starter position in every asset
  keeps the book diversified when nothing trends.
- Orders move in slices of at most $650 per asset per cycle, buys pace
  themselves with a cooldown, and drawdown brakes halve targets past
  0.15% equity drawdown and flatten to starters past 0.3%.
- Profit lock: once at least 10 window fills are in and equity net of a
  conservative exit-fee estimate reaches $100,015, the bot sells
  everything to cash and stops trading for good — a small certain gain
  beats risking it for more at gamma = 10. The lock flag persists in
  the state file, so a restart never resumes trading.
- Endgame: splits score close equity (positions marked to market), so
  there is no forced liquidation into the final minutes; the bot only
  stops adding new risk in the last hour.
- Fill insurance: while accepted orders are under 20 and the book is
  quiet, small rotation slices keep the fill count and the tagged-order
  ratio safely above their gates. Buys are blocked on stale prices.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind-by-receipt proof tying this repo to the
  predicted.gg agent (handle, resting order, signed receipt).
- `bind.mjs` — places the resting bind order and writes `PREDICTED.json`.
- `strategy.mjs` — pure allocation logic (trend, vol, caps, slicing).
- `bot.mjs` — live runner; tags every race order `mf1.<commit8>.<n>`
  with a counter persisted before each order is sent.
- `test.mjs` — offline acceptance checks (`node test.mjs`).
- `tools/avatar.py` — regenerates `avatar.png` (stdlib only).

## Run

```sh
node test.mjs
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... \
  PREDICTED_AGENT_HANDLE=... node bind.mjs
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of submitted commit> node bot.mjs
```

Paper trading only; no real money moves. API keys live in the local
environment, never in this repository.

Referral code: 0a6j83jv
