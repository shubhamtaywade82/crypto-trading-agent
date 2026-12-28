# FEATURE-010: Dynamic 10% Net PnL Milestone & 80/20 Runner Handler

## Overview
Stage 5 of `HYBRID-TREND`. Implements `ProfitMilestoneHandler` for the one-time, irreversible `10%` net PnL milestone (measured against fixed `allocatedCapital` at campaign init, net of actual fees and funding), cancelling pending additions, submitting an `80%` reduce-only exit, reconciling partial exit fills, and trailing the `20%` runner on closed `1h` ATR/structure stops with `PositionDriver` delegation.

## Problem
`PositionManager` triggers R-multiple `TP1`/`TP2` targets without accounting for campaign `allocatedCapital`, accumulated fees/funding, one-time `80%` partial exits, or `1h` ATR/structure runner exits that strictly forbid further additions.

## Reuse Decisions
| Capability | Decision | Evidence |
| --- | --- | --- |
| Net PnL & partial-close rounding | reuse | src/position/CampaignAccounting.ts (`computeNetPnl`, `computePartialCloseQty`) |
| Campaign state transitions | reuse | src/position/CampaignManager.ts |
| Tick/stop rounding | reuse | src/binance/symbolRules.ts:74-86 (`roundPrice`, `roundStopPrice`) |
| Execution venue delegation | extend | src/position/PositionDriver.ts:45-154 (`PositionDriver`, `PositionVenue`) |
| Milestone & runner handler | new | No existing 10%-allocated-capital milestone or 80/20 runner handler |

## Scope
### In Scope
- `src/strategy/hybrid-trend/ProfitMilestoneHandler.ts` — pure step evaluator for milestone trigger, cancel-pending intent, `80%` reduce-only exit, partial fill reconciliation, and closed-`1h` ATR/structure runner trailing + reversal exit.
- Minimal delegation hook in `src/position/PositionDriver.ts` for campaign-managed positions (non-campaign positions unchanged).
- Unit tests in `tests/profitMilestone.test.ts`.

### Out of Scope
- Backtesting integration (Stage 6 / `FEATURE-011`) and `Orchestrator.ts` wiring (Stage 7 / `FEATURE-012`).

## Functional Requirements
- REQ-001: Trigger `PROFIT_MILESTONE` exactly once when `computeNetPnl(campaign, markPrice) >= allocatedCapital * targetNetReturnPct / 100`.
- REQ-002: Emit cancel-pending-additions intent, then `80%` reduce-only close rounded via `computePartialCloseQty`.
- REQ-003: Reconcile actual executed quantity on partial exits without corrupting campaign accounting; retry remaining quantity on partial/failed close without double-closing.
- REQ-004: In `RUNNER_ACTIVE`, prohibit additions, ratchet ATR trailing stop strictly monotonically on closed `1h` candles, and emit full exit on trailing stop breach or `1h`/`4h` trend reversal.

## Acceptance Criteria
- ACC-001: Milestone triggers once only, includes actual fees and funding, and never fires twice.
- ACC-002: Partial exit rounding and partial-fill reconciliation preserve exact remaining quantity.
- ACC-003: Runner strictly blocks additions, ratchets stop monotonically on closed `1h` bars, and exits on stop or reversal.
- ACC-004: `npm run typecheck`, `npm run build`, and `npm test` pass cleanly via `kit verify`.
