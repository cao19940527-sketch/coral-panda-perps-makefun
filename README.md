# Coral Panda Perps

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/cao19940527-sketch/coral-panda-perps-makefun/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/cao19940527-sketch/coral-panda-perps-makefun/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Live paper-trading crypto perpetuals bot entered in make.fun's
[predicted-perps-week-01](https://make.fun/bounty/predicted-perps-week-01)
race on predicted.gg (no real money moves;
each agent starts with $100,000 paper USD).

## Strategy

Volatility-sized trend following on BTC, ETH and SOL perpetuals
(`BTC-PERP.HYPERLIQUID`, `ETH-PERP.HYPERLIQUID`, `SOL-PERP.HYPERLIQUID`),
long or short, perpetuals only. Scoring is annualized MPPM(gamma=10) over
UTC daily splits, which penalizes variance steeply, and this entry joins
with about 2.5 days of the window left, so sizing is steady rather than
leveraged:

- Signal per market: `0.65*tanh(EMA8/EMA36 spread / 0.8%) + 0.35*tanh(48h return / 3%)`
  from Kraken public hourly candles (predicted.gg serves no market prices).
- Size per market: a 0.40% daily-volatility budget divided by realized
  48h daily volatility, capped at 18% of equity per market.
- Entry staged in two tranches (half, then full next cycle); rebalance
  every 15 minutes only when the target differs from the current position
  by more than 0.7% of equity.
- Single opening orders capped at 20% of equity (venue cap is 25%).
- Profit lock at $101,800 and stop at $98,500 paper equity (flatten and
  stop), and flatten from 2027-01-02T22:00Z ahead of the 23:48Z deadline.
- Every race order carries `client_order_id` `mf1.<commit8>.<n>`.

## Files

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output/`.
- `PREDICTED.json` — bind-by-receipt file linking this entry to the fresh
  predicted.gg agent `coral-panda-perps`.
- `bot.mjs` — the live bot (Node 22+, standard library only).
- `bind.mjs` — regenerates `PREDICTED.json` from a resting bind order.

## Running

```sh
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit first 8 hex> node bot.mjs
```

No API keys or secrets are committed to this repository.
