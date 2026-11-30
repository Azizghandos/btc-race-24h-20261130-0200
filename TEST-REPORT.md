# Test report — `btc-race-24h-20261130-0200` entry

## Final dev-grade result (kit local harness, 1,440-bar dev window)

| Metric | Value | Requirement |
| --- | --- | --- |
| Net PnL | **+$8.24** | > $0 (dev gate) |
| Trades (total) | **206** | ≥ 1 (guardrail) |
| Trades per 240-bar chunk | **8 / 31 / 18 / 76 / 47 / 26** | — |
| Max drawdown | **0.94%** | ≤ 25% (guardrail) |
| Fees paid | $4.10 | — |
| Net PnL at 2x fees | +$4.15 | — |
| Rejected orders | 0 of 206 sent | — |
| Sharpe | 0.0159 | — |
| Harness runs | 2 independent `grade-local` runs with identical performance numbers (PnL +$8.24, 206 trades, DD 0.94%); the offline protocol runner reproduced the grade exactly | — |

## Harness command

Run from the kit directory
(`kit/btc-race-24h-20261130-0200-kit/`):

```sh
node cli/makefun.mjs grade-local --kit . \
  --bot /home/hatch/workspace/makefun/btc-race-24h-20261130-0200/entry \
  --driver process --json
```

Harness: `harness@2eaa2d182d0aa1186ceb77dd8ac15db91e765baf63bc896ef280c7e8ef7e3dc3 node v24.22.1`,
seed `11723083761628380299`.
Status: `finished`, no error. Determinism (l1) reproduced: true.
`result_sha256`: `44fa66098fcfa927409e21861badcea7cee77d7088a25a0a85ccbe146f82d2f2`.
`action_log_sha256`: `5f3ac0efef73879762d28e780a2e0db8adaf2b7006e72d8b8696b9645f67e3bd`.
(The one mismatch note is the local Node version, v24.22.1 vs the
server grader's v26.13.1; the harness itself says this moves
`result_sha256` only, not what the entry runs on or scores.)

## How the numbers were verified

The kit's local harness is the authority. A small protocol runner
(`scratch/run_bot.py` in the workspace, not part of the submission)
that speaks `agent-fun/bars-replay/v1` to the bot and applies the
harness's own fill model reproduced the grade exactly (PnL +$8.24,
206 trades, DD 0.94%), so the tuning below was done against that
runner and confirmed with the harness at the end. The runner was
validated first on the earlier BTC race 4h entry, where it reproduced
that harness grade to within $0.13.

## Dev window structure (measured before designing)

1,440 one-minute cbBTC bars, 28 Nov 21:48 → 29 Nov 21:48 UTC.
First close $59,200.13, last close $59,291.05, net drift +15.4 bps.
1-minute return std 6.84 bps, lag-1 autocorrelation +0.047, 24.2% flat
bars. Buy-and-hold nets ≈ -$0.91 after the ~26 bps full-size round
trip. Chunk drifts (240 bars each): -3.6 / +47.5 / -167.6 / +156.1 /
+71.1 / -96.6 bps. Biggest 240-bar move +290 bps (rally), worst
-200 bps (drop).

## Strategy (final parameters)

- $500 core, trend-gated by EMA(36)/EMA(144) with a 3 bps hysteresis
  band (trusted after 144 bars); $50 tranches; max position $1,000.
- Grid: anchor ratchets up while the grid is empty; one $50 tranche
  per 15 bps below the anchor; sell highest-gain tranche when the
  position exceeds the target; grid take-profit +30 bps.
- Grid buy gate: EMA(6) > EMA(18). No pace sleeve (this race's
  guardrail is 1 trade, not a per-window trade count).

## Tuning history (all numbers from the protocol runner on the dev window)

| Variant | PnL | Trades | Verdict |
| --- | --- | --- | --- |
| v1: $200 core, step 12, EMA 24/96 | +$1.49 | 235 | passes, thin |
| Core switch 12/48 | +$1.21 | 253 | faster switch whipsaws |
| Core switch 36/144 | +$3.56 | 223 | slower switch wins |
| Core 36/144 + step 15 | +$3.90 | 189 | wider step wins |
| Core 36/144 + step 18 | +$4.40 | 166 | wider still wins |
| Core 36/144 + step 15 + $300 core | +$5.53 | 198 | bigger core wins |
| Core 36/144 + step 15 + $400 core | +$6.95 | 190 | bigger core wins |
| Core 36/144 + step 15 + $500 core | **+$8.24** | **206** | **chosen** |
| Core 36/144 + step 18 + $500 core | +$7.50 | 198 | step 15 better at $500 |
| Core 36/144 + step 21 + $400 core | +$7.14 | 170 | step 21 close |
| Grid gate 4/12 | -$1.58 | 261 | faster gate buys the drops; rejected |
| Grid TP 20 / 40 (at $500 core) | +$5.12 / +$5.40 | 200 / 194 | TP 30 better |

Decomposition of the final (+$8.24): core alone +$7.75 (18 trades),
grid alone +$0.35 (169 trades). The core is the earner; the grid adds
a little and diversifies across regimes (it profits in choppy ranges
where the core whipsaws).

## Out-of-sample check (different 24-hour window)

The final bot was replayed on the 24-hour dev window of the earlier
BTC race 4h competition (28 Nov 08:00 → 29 Nov 08:00 UTC, different
bars; that kit's $100 minimum notional disables the $50 grid, so this
tests the core alone):

| Variant | PnL on other window |
| --- | --- |
| v1 core ($200, EMA 24/96) | -$0.03 |
| Core $300, step 15 | +$2.33 |
| Core $400, step 15 | +$2.61 |
| **Core $500, step 15** | **+$2.65** |
| Core $600, step 15 | +$2.45 |

The slower EMA(36)/EMA(144) switch and the $500 core hold up on the
other window, so the choice is not a single-window fit. $600 turns
down again, so $500 is the sweet spot, not the edge of a cliff.

## Known limitations

- **PnL is concentrated in the rally chunk** (+$10.67 of the +$8.24
  total) against the drop chunk (-$5.37). A race window without a
  rally will plausibly score near zero or slightly negative; a race
  window with a rally will score well above the dev number. The dev
  gate only needs > $0, and the out-of-sample window also cleared it
  (+$2.65 core-only).
- **The race window is unseen.** The guardrails (≥1 trade, DD ≤25%)
  have enormous headroom here (206 trades, DD 0.94%), so the risk is
  PnL, not eligibility.
- **0 rejected orders** in the dev grade.
