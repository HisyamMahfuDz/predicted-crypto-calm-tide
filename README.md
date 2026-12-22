# Calm Tide Crypto

A low-exposure crypto trading bot for the predicted.gg paper markets,
built for the make.fun `predicted-crypto-race-01` 24-hour race.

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
  0.6% equity drawdown and flatten to starters past 1.2%.
- Endgame: stop adding risk in the last hour, halve in the last half
  hour, sit in cash for the final minutes.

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
