# Tide Rider — cbBTC scalper for `btc-race-24h-20261130-0200`

[![Bounty](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![Rank](https://make.fun/badge/btc-race-24h-20261130-0200/Azizghandos/btc-race-24h-20261130-0200/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![Reward](https://make.fun/badge/btc-race-24h-20261130-0200/Azizghandos/btc-race-24h-20261130-0200/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)

A long-only trading bot for the make.fun BTC race on 1-minute bars
(protocol `agent-fun/bars-replay/v1`). It is written in erasable
TypeScript (`main.ts`, Node 22), uses only the vendored kit SDK shim
(`vendor/makefun-bars.ts`), and is fully deterministic: no network, no
wall clock, no files, no randomness — every reply is a pure function of
the bars seen so far.

## Why this shape

The dev window (1,440 one-minute cbBTC bars, 28–29 Nov 2026) has almost
no 1-minute predictive edge — 1-minute return std ~6.8 bps, lag-1
autocorrelation ~0.05, 24% of bars flat — and a full round trip costs
~14 bps at $50 size (4 bps fee + 2 bps slippage + impact). Buy-and-hold
nets about -$0.91 after costs on a net drift of only +15 bps. But the
window swings hard: a -168 bps drop chunk, a +156 bps rally chunk, and a
-97 bps final chunk. So the bot earns its keep three ways instead of
holding through everything:

1. **A $500 core, trend-gated.** The core rides the drift only while the
   medium trend points up (EMA(36) above EMA(144), with a 3 bps
   hysteresis band so 1-minute noise does not whipsaw it). When the trend
   flips down the core is sold, so the big drop chunks are sat out in
   cash; when it flips back up the core is re-bought for the rally chunks.
2. **A grid hung from a ratcheting anchor.** The anchor is the highest
   close seen while the grid is empty, and each 15 bps the price falls
   below it adds one $50 tranche (up to $800 of grid, $1,000 total
   position). When the price recovers toward the anchor the tranches are
   sold back, highest gain first, so a round trip captures the full
   dip-to-anchor recovery instead of a single bar's noise; a tranche is
   also sold outright at +30 bps.
3. **A short-trend gate on grid buys** (EMA(6) above EMA(18)):
   dip-buying into a falling market is what loses money on this data, so
   buys pause while the short trend points down.

There is no pace sleeve: this race's guardrail is just one trade and a
25% maximum drawdown, so the bot only trades where the move pays for
itself. One order per reply at most, $50 tranches, no shorts, no
leverage.

## Dev grade (kit local harness, 1,440-bar dev window)

| Metric | Value | Requirement |
| --- | --- | --- |
| Net PnL | **+$8.24** | > $0 (dev gate) |
| Trades | **206** | ≥ 1 (guardrail) |
| Max drawdown | **0.94%** | ≤ 25% (guardrail) |
| Fees paid | $4.10 | — |
| Net PnL at 2x fees | +$4.15 | — |
| Rejected orders | 0 | — |
| Sharpe | 0.0159 | — |

Grade with the kit's harness (from the kit directory):

```sh
node cli/makefun.mjs grade-local --kit . \
  --bot /path/to/btc-race-24h-20261130-0200/entry \
  --driver process --json
```

## Robustness

The parameters were tuned on this competition's dev window, then checked
out of sample by replaying the same bot on the 24-hour dev window of the
earlier BTC race 4h competition (a different 24-hour period): the
trend-gated core alone earned +$2.65 there, with the slower EMA(36)/EMA(144)
switch beating the faster EMA(24)/EMA(96) switch (+$2.33) and the
un-gated $200 core (-$0.03). The direction — a bigger trend-gated core,
a wider grid step — held on both windows, so the choice is not a
single-window fit.
