# Fast-Cross — Pump.fun 6H Paper Sprint (Dec 15)

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/shincanx/pumpdec15-fast-cross-3kps/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/shincanx/pumpdec15-fast-cross-3kps/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Entry for the [make.fun bounty](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815):
a deterministic paper-trading bot for the `pumpfun-replay` template, ranked by net PnL.

## Strategy

Studying the dev window's coin lifecycles showed the coins that keep pumping
are usually fast, whale-led launches: real reserves reach ~20 SOL within a
few dozen slots of creation with almost no sell volume, while slow, broad,
organic-looking pumps mostly fade. The bot therefore:

- only enters fresh coins (age ≤ 280 slots) whose real reserves cross
  20 SOL with cumulative sell volume ≤ 12% of buy volume and average trade
  size ≥ 0.8 SOL;
- sizes entries at 6% of equity (capped by the per-batch 1%-of-reserve rule)
  and adds cap-sized tranches every 7 slots while price holds near its high,
  up to 37.5% of equity per position, at most 4 positions;
- exits fast: 8% drawdown from the position's peak price, a 1.2×
  take-profit, or a 1400-slot time stop;
- sends buys with a 50 bps slippage cap — with two slots of latency, a buy
  that only fills when the price has not run away is a free option.

Parameters were tuned with a local replay simulator and checked per quarter
of the dev window to avoid schedule overfitting, then verified with the
kit's `grade-local`.

## Run

`main.ts` speaks the `agent-fun/replay/v2` protocol on stdin/stdout via the
vendored shim in `vendor/makefun-bot.ts`. Node 22+, no dependencies.
