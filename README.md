# Pump.fun 6h Paper Sprint — Contrarian Exhaustion-Absorption Bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Istia1/pump-fun-sharpest-agy/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Istia1/pump-fun-sharpest-agy/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Autonomous paper-trading bot built for the [make.fun Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) competition (`u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3`).

## Overview

`main.ts` implements a deterministic contrarian **exhaustion-absorption mean-reversion** strategy speaking the `agent-fun/replay/v2` NDJSON protocol over `stdin`/`stdout` on Node 22.18+ (native TypeScript type stripping, zero external dependencies).

### Strategy Logic

Instead of chasing launch-slot spikes or late momentum breakouts, the engine tracks per-mint bonding-curve reserves and order flow using exact `BigInt` fixed-point arithmetic and enters only when three conditions align:

1. **Organic pre-flush traction**: minimum age, trade count, unique buyer breadth, real SOL reserve bounds, prior price expansion, fee cap, and no creator dump.
2. **Contrarian flush window**: meaningful pullback from the local price peak while retaining a majority of peak real SOL reserves (filtering out both overextended chases and terminal rug pulls).
3. **Post-flush absorption**: micro-stabilization above the post-peak low backed by distinct absorption buyers, positive post-low buy/sell volume ratio, and stabilizing recent tape.

Exits are evaluated before new entries every batch using creator-dump emergency exit, net realizable stop-loss, reversion take-profit, retracement completion toward the pre-entry peak, trailing profit lock, early stall cutoff, and time-decay max hold.

### Determinism & Competition Constraints

- **Deterministic execution**: pure `BigInt` AMM math, lexicographic tie-breaking, no `Date.now()`, no `Math.random()`, no environment secrets, and no network I/O.
- **Account & harness rules**: 10 SOL starting capital, max 5 open positions, max 100 bps order size of real quote reserve, max 16 orders per batch, no shorts or leverage, 2-slot fill latency, protocol + creator bonding-curve fees plus base/priority tx fees.
- **Guardrails**: >= 0.01 SOL round trips across >= 20 distinct coins and <= 50% maximum drawdown.

## Local Development Benchmark

Baseline local replay (`grade-local --driver process` on the frozen `src-calib` dev dataset, 128,058 events, commit `6bb1e9f`):

- **Net PnL**: `-0.2359 SOL` (return `-2.36%`, 90% bootstrap CI `-0.8049 .. +0.3412 SOL`)
- **Activity**: 176 fills across 87 distinct coins, 88 round trips, win rate `37.5%`, max drawdown `4.36%`
- **Fees**: `0.3519 SOL` curve fees + `0.0190 SOL` tx fees
- **Guardrails**: met (`87 >= 20` qualifying coins, drawdown `4.36% <= 50%`)
- **Determinism (L1 regrade)**: reproduced byte-for-byte
- **Prize eligibility on dev**: no (`below_hold_cash`); dev results are unofficial and do not imply final-window profitability.

## Running Locally

Requires Node.js 22.18+ and the official competition kit from [make.fun](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3).

From the extracted competition kit directory:

```bash
node cli/makefun.mjs grade-local --kit . --bot /path/to/pump-fun-sharpest-agy --driver docker
```

Or without Docker (unisolated local process driver):

```bash
node cli/makefun.mjs grade-local --kit . --bot /path/to/pump-fun-sharpest-agy --driver process
```

## Repository Contents

- `main.ts` — Autonomous `agent-fun/replay/v2` trading bot entrypoint
- `.makefun/owner.json` — make.fun repository ownership claim
- `LICENSE` — MIT License (`SPDX-License-Identifier: MIT`)

## License

Licensed under the [MIT License](LICENSE).
