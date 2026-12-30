# FEATURE-009: Campaign Risk Evaluator & Dynamic Mark Price Liquidation Protection

## Overview
Stage 4 of `HYBRID-TREND`. Adds `CampaignRiskEvaluator` enforcing 5x isolated leverage, aggregate campaign risk (`<= 1%` equity), combined multi-symbol portfolio risk (`<= 1.5%` equity, replacing the `0.7` binary correlation veto for `HYBRID-TREND`), live maintenance brackets, and dynamic Mark Price liquidation-distance tiers (`15%` warn / `10%` critical / `5%` emergency exit — never add), wired through `RiskAgent`.

## Problem
`RiskAgent` gates single `OPEN_*` entries only, uses a `0.7` binary correlation veto that blocks ETH/SOL-like pairs, and does not evaluate aggregate stop risk across campaign fills or enforce `15%/10%/5%` dynamic Mark Price liquidation protection.

## Reuse Decisions
| Capability | Decision | Evidence |
| --- | --- | --- |
| Liquidation price & leverage brackets | reuse | src/risk/liquidation.ts:55-114 (`isolatedLiquidationPrice`, `stopClearsLiquidation`, `safestLeverage`, `REPLAY_MAINTENANCE_TIERS`) |
| Risk gating outer authority | extend | src/agents/RiskAgent.ts:98-220 (preserve kill-switch, market safety, HWM, approvals) |
| Portfolio risk primitives | reuse | src/risk/riskEngine.ts:103-112 (`openRiskOf`) |
| Decimal campaign accounting | reuse | src/position/CampaignAccounting.ts |
| Campaign risk & liq distance tiers | new | No existing aggregate multi-fill campaign risk evaluator |

## Scope
### In Scope
- `src/risk/CampaignRiskEvaluator.ts` — pure validator returning `{ approved, liqTier, liqDistancePct, liqPrice, reasons }` with deterministic reason codes.
- Minimal `gateCampaignAction()` method on `src/agents/RiskAgent.ts` preserving kill-switch, safety, drawdown HWM, and approval checks, and applying the `1.5%` portfolio planned-risk cap instead of the `0.7` correlation veto for `HYBRID-TREND`.
- Unit and invariant tests in `tests/campaignRiskEvaluator.test.ts`.

### Out of Scope
- `10%` profit milestone and `80/20` partial exit/runner (Stage 5 / `FEATURE-010`).
- Backtesting harness (Stage 6 / `FEATURE-011`) and `Orchestrator.ts` wiring (Stage 7 / `FEATURE-012`).

## Functional Requirements
- REQ-001: Reject any action with `leverage > 5`, `marginType !== 'ISOLATED'`, missing/stale Mark Price, or empty maintenance tiers.
- REQ-002: Reject initial entries and additions where aggregate planned loss at the common protective stop (existing fills + proposed fill + estimated fees/funding/slippage) exceeds `maxTradeRiskPct` (`1.0%`) of equity.
- REQ-003: Reject actions where combined planned risk across all active `HYBRID-TREND` campaigns exceeds `maxPortfolioRiskPct` (`1.5%`) of equity, without applying the `0.7` binary correlation veto.
- REQ-004: Reject additions when committed + reserved margin exceeds `allocatedCapital` or when protective stop fails `stopClearsLiquidation`.
- REQ-005: Classify Mark Price liquidation distance into `NORMAL` (`> 15%`), `WARNING` (`10-15%`, blocks additions), `CRITICAL` (`5-10%`, reduce/eval exit), and `EMERGENCY` (`<= 5%`, mandatory exit, never add).

## Acceptance Criteria
- ACC-001: Enforces 5x isolated cap, missing-tier/stale-mark rejection, aggregate `1.0%` campaign risk, `1.5%` portfolio risk, and `allocatedCapital` bound with deterministic reason codes.
- ACC-002: Liquidation distance tiers (`NORMAL`/`WARNING`/`CRITICAL`/`EMERGENCY`) correctly block additions at `<= 15%` and trigger emergency exit at `<= 5%` without averaging.
- ACC-003: `RiskAgent.gateCampaignAction` preserves kill-switch, safety, HWM, and approval checks and bypasses only the `0.7` correlation veto for `HYBRID-TREND`.
- ACC-004: `npm run typecheck`, `npm run build`, and `npm test` pass cleanly via `kit verify`.
