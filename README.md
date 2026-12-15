# Second-Wave Broad-Inflow Rider

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Gyokuen01/pump-dec15-second-wave/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Gyokuen01/pump-dec15-second-wave/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the make.fun pump.fun 6H replay
sprint. Paper money only; no real funds, no signing, no network.

## Strategy

Most new bonding curves die in their first minute, and the first vertical
candle is usually somebody else's exit. This bot waits for the second wave:

- The curve already holds real SOL and has a broad set of distinct buyers.
- Over the last ~72 seconds, fresh buying clearly outweighs selling.
- Price is up meaningfully versus a couple of minutes ago, but not yet
  parabolic, and it has not fallen far from its peak.
- The creator bought in and has not sold; no single whale carries the book.

Positions are capped by the harness order-size limit, at most five open at
once, and a mint is never re-entered after a round trip, which spreads
trades across many coins. Exits are mechanical: take-profit, a trailing
stop once the trade is well in profit, a hard stop, a time stop, a
stagnation exit that frees the slot, and a flow-death exit when sellers
take over the window. If the round-trip pace falls behind what the
guardrail needs, the entry bar relaxes in steps and size shrinks to probe
size so qualification does not depend on twenty perfect setups.

## Layout

- `main.ts` — the whole strategy, written for this competition.
- `vendor/makefun-bot.ts` — the kit's wire shim, copied unchanged.

Run it the way the harness does: `node main.ts` and speak
`agent-fun/replay/v2` on stdin/stdout. The bot reads no clock, no
environment and no randomness, so two runs produce identical action logs.
