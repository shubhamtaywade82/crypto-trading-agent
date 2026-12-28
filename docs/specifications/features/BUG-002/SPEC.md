# BUG-002: Wire Real HYBRID-TREND E1-E5 Campaign Loop, Resting Limit Fills, 15m Confirmation & 4H Warmup

## Overview
Fixes the backtest wiring gap discovered on the first E1-E5 run (`64 trades, PF 0.63, -18.28%` identical across E1-E4). Previously, `scripts/hybrid-trend-backtest.ts` ran `ReplayService` with `defaultReplayAgents()` (legacy fleet), ignored `limitOrder`/`bracketLiquidation`/`hybridExperiment`, hardcoded `confirmed15m: true`, starved `4H EMA200` inside an 18-day holdout slice, and left `manifest.series` empty.

## Problem
`scripts/hybrid-trend-backtest.ts` reported identical E1-E4 results because `HYBRID-TREND` was never actually executed, resting limit orders / campaign additions / 10% milestone / 80-20 runner / 5% emergency exit were never driven in replay, `confirmed15m` was hardcoded `true`, and `4H EMA200` lacked pre-window warmup history.

## Reuse Decisions
| Capability | Decision | Evidence |
| --- | --- | --- |
| Closed-bar causal data feed | reuse | src/backtesting/MarketDataFeed.ts:24-87 |
| Market state & hybrid regime | reuse | src/market/MarketStateBuilder.ts:33-112 |
| Point-in-time derivatives helper | reuse | src/backtesting/ReplayService.ts:420-452 (`pointInTimeDerivatives`) |
| Resting limit fills & bracket liq | reuse | src/backtesting/ExecutionSimulator.ts:67-115 (`evaluateRestingLimitFill`, `evaluateExit`) |
| Strategy, accounting, risk & milestone | reuse | src/strategy/hybrid-trend/*, src/position/CampaignAccounting.ts, src/risk/CampaignRiskEvaluator.ts |
| Metrics computation | reuse | src/backtesting/BacktestMetrics.ts (`computeMetrics`) |
| Hybrid campaign replay runner | new | src/backtesting/HybridTrendReplay.ts (wires existing components into E1-E5 loop without bloating ReplayService.ts) |
| Real 15m confirmation | extend | src/strategy/hybrid-trend/HybridTrendStrategy.ts (replace hardcoded `confirmed15m: true`) |
| Backtest CLI | extend | scripts/hybrid-trend-backtest.ts (use `runHybridTrendReplay`, pre-window warmup, per-symbol slices, dataset hashes) |

## Scope
### In Scope
- Add pure `is15mConfirmed(candles15m, direction, level)` helper and use it in `HybridTrendStrategy.ts` (replacing hardcoded `confirmed15m: true`).
- Create `src/backtesting/HybridTrendReplay.ts` driving the real `HYBRID-TREND` campaign loop (`E1`–`E5`):
  - `E1`: no additions (`maxAdditions: 0`), `E2`: `AVERAGING_ONLY`, `E3`: `PYRAMIDING_ONLY`, `E4`: `HYBRID_SELECTED`, `E5`: `HYBRID_SELECTED` with `derivatives: undefined`.
  - Uses `MarketDataFeed`, `MarketStateBuilder`, `pointInTimeDerivatives`, `evaluateTrendEntry`, `evaluateAddition`, `evaluateCampaignRisk` (5x isolated, 1% campaign / 1.5% portfolio risk, `REPLAY_MAINTENANCE_TIERS`, 5% emergency exit), `evaluateRestingLimitFill` + TTL expiry, `applyFill`/`applyFunding`/`computeNetPnl`, and `evaluateMilestoneStep` (`10%` net PnL on fixed `C`, `80%` partial exit, monotonic `1h` ATR runner).
  - Supports `evalStartMs` / `evalEndMs` so full pre-window history warms up `4H EMA200` before scoring trades strictly inside the split window.
  - Reports per-symbol stats, fill rate, additions executed, milestones hit, emergency exits, funding drag, and trade count.
- Update `scripts/hybrid-trend-backtest.ts` to run `runHybridTrendReplay` with full causal warmup before each split, print per-symbol tables, and populate `manifest.series` with SHA-256 hashes.
- Update `src/backtesting/ReplayService.ts` only if needed for clean reuse (keep legacy default replay untouched).
- Regression tests in `tests/hybridTrendReplay.test.ts` proving E1–E5 actually execute `HYBRID-TREND`, differ meaningfully under synthetic add/milestone scenarios, respect 4H warmup, enforce resting limit TTL expiry, and reject unconfirmed `15m` candles.

### Out of Scope
- Curve-fitting or parameter optimization against the holdout split.
- Enabling `MODE=live`.

## Functional Requirements
- REQ-001: `is15mConfirmed` shall return `false` when closed `15m` history is insufficient or does not confirm the trade direction, replacing hardcoded `confirmed15m: true`.
- REQ-002: `runHybridTrendReplay` shall actually run `HYBRID-TREND` logic for `E1`–`E5` using resting limit orders with TTL expiry, maker/taker fees, funding settlements, bracket liquidation, 5% emergency exit, and the 10% net PnL + 80/20 runner milestone.
- REQ-003: `evalStartMs` / `evalEndMs` shall allow full causal pre-window warmup (`4H EMA200`) while admitting new entries only inside `[evalStartMs, evalEndMs)`.
- REQ-004: `scripts/hybrid-trend-backtest.ts` shall report per-symbol breakdown, limit fill rate, addition count, milestone count, emergency exits, and populate `manifest.series` with SHA-256 hashes.

## Acceptance Criteria
- ACC-001: `is15mConfirmed` rejects unconfirmed/missing `15m` candles and confirms valid directional reversals.
- ACC-002: `runHybridTrendReplay` executes resting limit fills, expires unfilled limits at TTL, triggers 10% milestone + 80/20 runner, triggers 5% emergency exit, and produces distinct behavior across `E1`–`E5`.
- ACC-003: Pre-window warmup allows `4H EMA200` to be populated at the start of `evalStartMs` with zero lookahead beyond `closeTime`.
- ACC-004: `npm run typecheck`, `npm run build`, and `npm test` pass cleanly via `kit verify`.
