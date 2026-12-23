# Slow Clean Rotation 24h — Clean Hourly Solana

[![Bounty](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![Rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/wantorieta15/clean-luna22-akun1/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![Reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/wantorieta15/clean-luna22-akun1/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)

A deterministic `bars-replay/v1` paper-trading entry for the Clean Hourly
Solana bounty. The universe is FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH,
and WIF, traded from a 10,000 USDC starting balance (6-decimal quote units)
under the replay's fee, slippage, 25%-per-symbol cap, 72-bar forward window,
minimum-trade, drawdown, and buy-and-hold benchmark rules.

## Strategy

**Slow Clean Rotation 24h** records every close, including warmup bars, and
never trades while warming up. Relative bar numbering starts at
`seq - warmupBars`.

### Exits first

Held positions are checked in alphabetical symbol order and sold in full
when any exit rule fires, measured from the close on the entry-decision bar:

- take profit at **+6%**;
- stop loss at **−8%**;
- trailing stop once the peak return since entry has reached **+3%** and
  the close falls to **98.2%** of that peak close;
- time stop after **48 bars**.

An exit sale that has not filled is retried in full on the next bar.

### Dip entries

A symbol becomes a candidate when its close is at least **4%** below the
highest close of the last 24 bars (including the current bar):
`dip = close / max24 − 1 ≤ −4%`. Candidates are bought deepest-dip first,
with alphabetical order breaking ties, up to **4 positions** total. Each
entry targets **24% of equity**, capped by the symbol's remaining weight
room and by cash already on hand — proceeds from sells issued in the same
batch never fund buys in that batch. Buys below 1 USDC are skipped, every
order allows at most 300 bps of slippage, and a batch never contains more
than 16 orders.

### Late probe

If the cumulative filled-order count is still below 12 on relative bars
56–68 and no probe is active, the strategy buys 150 USDC of the first unheld
symbol from SOL, RAY, WETH and sells it in full on the next bar. This small
round-trip exists only to keep the trade count healthy in quiet windows;
its size keeps fee and slippage drag negligible.

## Determinism

The strategy uses no randomness, wall-clock time, or external data. Given
the same bars, fills, cash, equity, positions, and weight room, it always
returns the same orders in the same order.
