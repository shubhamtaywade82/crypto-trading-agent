# FEATURE-011: Hybrid Trend Backtesting Integration & E1-E5 Experiment Harness

## Overview
Stage 6 of `HYBRID-TREND`. Extends existing `ReplayService`, `PortfolioSimulator`, and `ExecutionSimulator` (no second simulator) with point-in-time `archiveDerivatives` snapshots, resting limit order fill/expiry simulation, bracket-aware `isolatedLiquidationPrice`, campaign-preserving fills, and `scripts/hybrid-trend-backtest.ts` running E1-E5 across chronological 60/20/20 splits for `ETHUSDT`, `SOLUSDT`, and any additional configured symbols.

## Problem
`ReplayService` hardcodes `derivatives: null`, fills orders at next bar open instead of resting limits, uses flat `0.005` MMR in `ExecutionSimulator`, resets `pos.pm = null` on `scaleIn`, and lacks an E1-E5 experiment matrix to validate averaging/pyramiding/derivatives filters out-of-sample.

## Reuse Decisions
| Capability | Decision | Evidence |
| --- | --- | --- |
| Full-system causal replay | extend | src/backtesting/ReplayService.ts:98-439 |
| Multi-symbol portfolio simulator | extend | src/backtesting/PortfolioSimulator.ts:69-354 |
| Execution & liquidation simulator | extend | src/backtesting/ExecutionSimulator.ts:19-103 (`liquidationPrice`, `evaluateExit`) |
| Historical funding & 5m metrics archive | reuse | src/backtesting/archiveDerivatives.ts:60-85 (`loadFunding`, `loadMetrics`) |
| Bracket-aware liquidation math | reuse | src/risk/liquidation.ts:20-70 (`REPLAY_MAINTENANCE_TIERS`, `isolatedLiquidationPrice`) |
| Campaign accounting/manager/milestone | reuse | src/position/CampaignAccounting.ts, src/position/CampaignManager.ts, src/strategy/hybrid-trend/ProfitMilestoneHandler.ts |
| Experiment CLI script | new | scripts/hybrid-trend-backtest.ts |

## Scope
### In Scope
- Extend `src/backtesting/types.ts` with optional `derivatives`, `mark`, `limitOrder`, and `hybridExperiment` (`E1`–`E5`).
- Extend `src/backtesting/ExecutionSimulator.ts` with `isolatedLiquidationPrice` + `REPLAY_MAINTENANCE_TIERS` and conservative `evaluateRestingLimitFill()`.
- Extend `src/backtesting/PortfolioSimulator.ts` to preserve `CampaignRecord` state across approved additions, funding, 10% milestone, 80/20 runner, and 5% emergency exit.
- Extend `src/backtesting/ReplayService.ts` to pass point-in-time `DerivativesSnapshot` (`time <= closeTime`, else `null`) and support resting limit TTL/expiry + E1–E5 variants.
- Add `scripts/hybrid-trend-backtest.ts` (chronological 60/20/20 split, multi-symbol with ETH/SOL priority, manifests with config/dataset hashes & commit SHA, per-symbol and pooled metrics).
- Integration tests in `tests/hybridTrendReplay.test.ts`.

### Out of Scope
- Live exchange execution or `Orchestrator.ts` wiring (Stage 7 / `FEATURE-012`).
- Optimizing parameters against the untouched 20% holdout split.

## Functional Requirements
- REQ-001: Replay shall never expose future bars or future derivatives points (`point.time <= closeTime`).
- REQ-002: Resting limit orders shall fill only when executable prices reach the limit before TTL expiration, with maker/taker fees and conservative same-bar stop-before-target resolution.
- REQ-003: `ExecutionSimulator` liquidation checks shall use `isolatedLiquidationPrice` and `REPLAY_MAINTENANCE_TIERS` when bracket mode is enabled.
- REQ-004: Experiments `E1` (no adds), `E2` (averaging only), `E3` (pyramiding only), `E4` (hybrid selected), and `E5` (hybrid without derivatives filter) shall share identical campaign/risk/accounting code.
- REQ-005: `scripts/hybrid-trend-backtest.ts` shall support arbitrary `--symbols` (defaulting to `ETHUSDT,SOLUSDT` priority plus optional broader universe) and record commit SHA, config hash, and dataset hashes.

## Acceptance Criteria
- ACC-001: No-lookahead test confirms future bars and derivatives are invisible to decision logic.
- ACC-002: Resting limit fill, non-fill expiry, gap-through stop, and same-bar conservative ordering tests pass.
- ACC-003: E1–E5 produce deterministic outputs sharing one simulator and enforce the `1.5%` combined portfolio risk cap.
- ACC-004: `npm run typecheck`, `npm run build`, and `npm test` pass cleanly via `kit verify`.
