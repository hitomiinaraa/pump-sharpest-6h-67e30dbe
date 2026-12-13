# Pump.fun Paper Sprint: Sharpest 6h Trader Wins

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/hitomiinaraa/pump-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/hitomiinaraa/pump-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Bounty: https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe

## Strategy

A selective momentum bot for the six-hour pump.fun paper replay. Round-trip
fees mean a trade needs a move of several percent just to break even, so the
bot refuses most coins and waits for a live bid: a real SOL reserve in a
middle band, many distinct buyers net buying over the last few hundred slots,
price climbing over that window without going vertical in the last few
seconds, and no creator selling. Positions are sized just under the
per-order reserve cap with an absolute ceiling and a cash floor.

Exits are rule-based on the estimated net mark: a fixed stop-loss, half
banked at a double, a trailing stop behind the peak once clearly in profit,
and closes for stalls, reserve drain, creator dumps, or excessive age. A
small pace-based filler keeps the distinct-coin count ahead of the
guardrail pace when the signal stays quiet.

The bot is deterministic: decisions depend only on batch and slot data, with
no clock, randomness, or network access.

## Run

```sh
node main.ts
```

It speaks the agent-fun/replay/v2 protocol on stdin/stdout via the vendored
shim in `vendor/makefun-bot.ts` (Node 22.18 or later, nothing to install).
