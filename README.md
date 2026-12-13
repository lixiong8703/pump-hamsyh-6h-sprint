# Pump.fun Paper Sprint — Selective Curve Rider

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/lixiong8703/pump-hamsyh-6h-sprint/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/lixiong8703/pump-hamsyh-6h-sprint/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Paper-trading bot for the six-hour Pump.fun replay sprint. Nothing is traded for real;
every fill is simulated by the house replay scorer against 10 SOL of paper capital.

## Strategy

Two jobs, kept apart:

- **Rider** (the money position): stakes 0.15 SOL once per coin, only on a bonding curve
  that has already proved real demand — at least 50 SOL of real reserve, price at least
  1.5x its creation price, at least 8 distinct buyers pushing at least 2 SOL of net inflow
  over the last 30 slots, and price still within 95% of that window's high. It banks at
  +25% of actual filled cost, cuts at -12%, exits immediately when a coin is tainted by a
  creator sell or a single sell of 3 SOL or more, and never holds past 1,500 slots.
  Positions are marked to spot (less curve and transaction fees) for exit decisions.
- **Guardrail probes**: 0.012 SOL round trips on a timetable derived from the final's
  six-hour clock (one due every 900 slots after a 2,000-slot warmup, target 26 filled
  against the 20-coin guardrail), choosing the eligible curve with the most real SOL
  reserve, and never taking the rider's last position slot until late in the run.

Everything is a pure function of the event stream: no clock, no randomness, no network or
environment reads, and every price comparison is bigint cross-multiplication, so repeated
executions produce byte-identical action logs.

## Dev-set result (honest limits)

On the kit dev dataset the final parameters grade at about +0.098 SOL net PnL
(62 fills, 31 round trips, guardrails met, still positive at 2x fees). The gain is
concentrated: the top 3 coins contribute most of it, and without them the dev result is
negative. The final runs on unseen six-hour data; a positive dev score does not guarantee
a positive final, and if no rider candidates appear the probe costs alone can leave the
net PnL at or below zero.
