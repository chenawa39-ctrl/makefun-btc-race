[![btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/competitions/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/chenawa39-ctrl/makefun-btc-race/rank.svg)](https://make.fun/competitions/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/chenawa39-ctrl/makefun-btc-race/reward.svg)](https://make.fun/competitions/btc-race-4h-20261129-1500)

# makefun-btc-race

A bot for the make.fun BTC scalp race (`btc-race-4h-20261129-1500`): it trades
Coinbase Wrapped BTC (cbBTC) on 1-minute bars with $1,000 of paper money,
long only, one bar of fill latency, 4 bps fee + 2 bps slippage + pool impact
per fill.

## Strategy

The 1-minute tape is mostly noise: on the dev window the average absolute
1-minute move is ~2.4 bps while a full-size round trip costs ~40 bps, so
frequent full-size trading is a guaranteed bleed (every house baseline that
trades often loses 4–9% on the dev window). This bot therefore keeps almost
all of its edge in a plain long core and only spends a little on two small
satellites:

- **Core — $600, six $100 slices**, one every third bar from the start.
  Staggered TWAP-style execution: price impact is quadratic in size per bar,
  so six $100 fills pay less impact than one $600 fill, and the core rides
  whatever drift the window has.
- **Dip satellite — $100 a pair.** Buys after a 5-minute dip of more than
  12 bps, or as a probe when 25 bars have passed since the last pair started
  (so the bot still trades in quiet stretches). Exits at +20 bps, −15 bps,
  or after 15 bars. Pairs are capped at 12 per run, so the 24-hour dev
  window cannot accumulate six times the churn the 4-hour race needs.
- **Burst satellite — $300 in three staggered $100 slices** after a
  30-minute rally of more than 40 bps (on the dev window, strong 30-minute
  moves kept drifting the same way for the next hour). Exits at +60 bps,
  −30 bps, or after 90 bars. Capped at 6 pairs per run.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only).
  Speaks `agent-fun/bars-replay/v1` through the vendored shim.
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim.
- `LICENSE` — MIT.

## Local grade

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --json
```
