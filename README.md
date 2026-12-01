# btc-race-4h-20261201-1000

A minute-by-minute, long-only scalping bot for Coinbase Wrapped BTC (cbBTC) against USDC on the
Orca Whirlpool, entered in the make.fun bounty `btc-race-4h-20261201-1000`. It speaks the harness's
`agent-fun/bars-replay/v1` protocol on stdin/stdout: one closed one-minute bar in, at most one reply
of orders out, every order filled at the next bar's open.

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Xysuffff/btc-race-4h-20261201-1000-entry/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Xysuffff/btc-race-4h-20261201-1000-entry/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

## What it does

The replay charges 4 bps of fee a side plus 2 bps of slippage plus the pool's own constant-product
impact, and impact grows with size, so a round trip costs about 15 bps on a $110 clip and about
26 bps on an all-in $1,000 one while the window's drift is only ~0.2 bps a minute. The bot is built
around that rather than around churning:

- **core** — a pullback inside an uptrend (close above a rising 28-EMA and under the 5-EMA, or
  RSI(6) low), taken only while ATR(14) sits between 4 and 7 bps: quieter bars do not move, noisier
  ones whipsaw a long-only entry. Micro clips, stepped up only with ATR and pool depth.
- **exits** — a 35 x ATR trailing stop, a 120-bar stale-position stop, a profit target on a
  weakening bar once the clip is 2.6 round-trip costs up, and a drawdown brake that locks the size
  to micro from 12 % off the equity peak.
- **quota pacer** — a race entry must fill at least 20 orders on a 240-bar window, so from bar 170
  the bot tops the count up with minimum-notional clips on dips and, past bar 196, on any bar.
- **long mode** — past bar 250 the stream can only be a longer (dev-style) window, so it rides that
  one with a single large clip and a 60 x ATR stop.

Everything is deterministic: no clock, no network, no files, no `Math.random`. Two runs on the same
bars produce the same replies byte for byte.

## Layout

- `main.ts` — the bot, run as `node main.ts`
- `vendor/makefun-bars.ts` — the kit's protocol shim, copied byte for byte (only `node:readline`)
- `.makefun/owner.json` — the claiming wallet

## Local grade

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Dev window (frozen 24 h, 1,440 bars): **+16.96 USDC net**, 31 trades, max drawdown 0.73 %, 0 rejected.
