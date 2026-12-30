# FEATURE-012: Paper & Shadow Orchestrator Integration for HYBRID-TREND

## Overview
Stage 7 of `HYBRID-TREND`. Wraps the strategy evaluators and `CampaignManager` in a thin `HybridTrendStrategy` `BaseAgent`, adds opt-in env configuration (`HYBRID_TREND=off` default; `shadow` and `paper` allowed; `live` refused without separate authorization), and adds minimal wiring into `CandidateFlow.ts` and `Orchestrator.ts` while preserving every existing safety gate.

## Problem
Without a `BaseAgent` wrapper, env config, and orchestrator wiring, `HYBRID-TREND` cannot run forward tests in `shadow` or `paper`/`paper_exchange` modes alongside the existing runtime safety controls.

## Reuse Decisions
| Capability | Decision | Evidence |
| --- | --- | --- |
| BaseAgent contract | reuse | src/agents/BaseAgent.ts:38-70 |
| Config schema & live guards | extend | src/config.ts:1-445 |
| Candidate flow routing | extend | src/decision/CandidateFlow.ts:18-30 |
| Runtime orchestration & safety | extend | src/runtime/Orchestrator.ts:100-1072 |
| Strategy evaluators & CampaignManager | reuse | src/strategy/hybrid-trend/*, src/position/CampaignManager.ts |

## Scope
### In Scope
- `src/strategy/hybrid-trend/HybridTrendStrategy.ts` — thin `BaseAgent` wrapper (`id = 'HYBRID-TREND'`) ordering candidate evaluation with `prioritySymbols` (`ETHUSDT`, `SOLUSDT`) first across the configured symbol universe.
- Env flags in `src/config.ts`: `HYBRID_TREND` (`off | shadow | paper`, default `off`), `HYBRID_SYMBOLS`, `HYBRID_PRIORITY_SYMBOLS` (default `ETHUSDT,SOLUSDT`), `HYBRID_ADDITION_POLICY`, `HYBRID_MAX_LEVERAGE` (max 5), `HYBRID_CAMPAIGN_RISK_PCT` (1.0), `HYBRID_PORTFOLIO_RISK_PCT` (1.5). Refuse enabling with `MODE=live` and `ALERT_ONLY=off` in `superRefine`.
- Minimal registration in `src/decision/CandidateFlow.ts` and opt-in wiring in `src/runtime/Orchestrator.ts` (shadow logs structured `HybridDecisionResult` JSON without submitting orders; paper executes through existing `RiskAgent`/kill-switch/safety/reconciliation).
- Tests in `tests/hybridTrendOrchestrator.test.ts`.

### Out of Scope
- Enabling `MODE=live` execution or modifying `strategyApprovals.json`.
- Removing or changing any existing strategy's default behavior.

## Functional Requirements
- REQ-001: `HYBRID_TREND` defaults to `off`, leaving existing runtime behavior completely unchanged.
- REQ-002: `config.ts` refuses `HYBRID_TREND=paper` when `MODE=live` and `ALERT_ONLY=off`.
- REQ-003: `HybridTrendStrategy` evaluates `prioritySymbols` (`ETHUSDT`, `SOLUSDT`) first, then remaining configured symbols.
- REQ-004: In `shadow` mode, `Orchestrator` emits structured `HybridDecisionResult` logs and places zero orders.
- REQ-005: In `paper` mode, all entries and additions pass kill-switch, market safety, `RiskAgent.gateCampaignAction`, and reconciliation.

## Acceptance Criteria
- ACC-001: Config defaults `HYBRID_TREND` to `off`, validates multi-symbol/priority settings, and refuses live activation.
- ACC-002: `HybridTrendStrategy` evaluates priority symbols first and emits deterministic signals or `NO_TRADE` logs.
- ACC-003: Shadow mode places zero orders while logging structured decisions; paper mode enforces all safety gates.
- ACC-004: `npm run typecheck`, `npm run build`, and `npm test` pass cleanly via `kit verify`.
