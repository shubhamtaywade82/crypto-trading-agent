# FEATURE-008: Hybrid Trend Entry, Addition Policy & Deterministic Campaign Manager

## Overview
Stage 3 of `HYBRID-TREND`. Implements the pure `TrendEntryEvaluator` (limit pullback entries with `15m` confirmation and structural invalidation stop), `AdditionEvaluator` (`AVERAGING` at validated technical levels while thesis intact, `PYRAMIDING` on winning continuation), the deterministic `CampaignManager` state machine with atomic persistence (`data/hybrid-campaigns.json`), and a minimal `PositionManager.isStale()` exemption so approved campaign scale-ins do not wipe position-manager state.

## Problem
Existing strategies emit single-shot entries without a campaign lifecycle, `HYBRID_SELECTED` addition lock, max-2 addition cap, pending-order mutex, or `CLOSED`-requires-zero-qty invariant. Moreover, `PositionManager.isStale()` treats any quantity increase or weighted-entry drift as an external mutation and resets state.

## Reuse Decisions
| Capability | Decision | Evidence |
| --- | --- | --- |
| Decimal campaign accounting & reconstruction | reuse | src/position/CampaignAccounting.ts:1-175 |
| Domain types & multi-symbol config | reuse | src/strategy/hybrid-trend/types.ts:1-74, src/strategy/hybrid-trend/HybridTrendConfig.ts:1-74 |
| Hybrid regime snapshot & 4H/1H indicators | reuse | src/market/types.ts (`hybridRegime`, `zoneLedger`, `ltfStructure`, `htfStructure`) |
| Tick rounding | reuse | src/binance/symbolRules.ts:74-86 (`roundPrice`, `roundStopPrice`) |
| Atomic JSON persistence pattern | reuse | src/position/PositionManagerStore.ts:80-95 |
| Position manager stale check | extend | src/position/PositionManager.ts:118-124 (`isStale`) |
| Entry & addition evaluators + CampaignManager | new | No existing campaign state machine or hybrid addition lock |

## Scope
### In Scope
- `src/strategy/hybrid-trend/TrendEntryEvaluator.ts` — pure entry evaluation returning structured `HybridDecisionResult` + planned limit/stop/zone metadata or `NO_TRADE` with machine-readable reason codes.
- `src/strategy/hybrid-trend/AdditionEvaluator.ts` — pure Mode A (`AVERAGING`) and Mode B (`PYRAMIDING`) evaluators; never approves averaging from liquidation proximity.
- `src/position/CampaignManager.ts` — deterministic state machine, `HYBRID_SELECTED` lock on first addition, max-2 total additions, `ADDITION_PENDING` mutex, irreversible `PROFIT_MILESTONE`, `RUNNER_ACTIVE` blocks additions, `CLOSED` requires `remainingQty == 0`, atomic JSON persistence (`data/hybrid-campaigns.json`).
- Minimal optional parameter on `isStale()` in `src/position/PositionManager.ts` to exempt reconciled campaign-managed positions from stale reset.
- Unit tests in `tests/hybridTrendStrategy.test.ts` and `tests/hybridAdditionPolicy.test.ts`.

### Out of Scope
- Aggregate campaign risk evaluation, maintenance brackets, and `5%` liquidation emergency exit (Stage 4 / `FEATURE-009`).
- `10%` net PnL milestone trigger and `80/20` partial exit/runner execution (Stage 5 / `FEATURE-010`).
- Backtesting integration (Stage 6 / `FEATURE-011`) and `Orchestrator.ts` wiring (Stage 7 / `FEATURE-012`).

## Functional Requirements
- REQ-001: `evaluateTrendEntry` shall return `NO_TRADE` with explicit reason codes when `hybridRegime` is missing, vetoed, below threshold (`score < 75` or directional `< 65`), 4H/1H SuperTrend disagree, or no valid pullback level / `15m` confirmation exists.
- REQ-002: `evaluateTrendEntry` shall compute a tick-rounded limit price (1H EMA21, fresh `zoneLedger` zone edge, or VWAP confluence) and structural invalidation stop (`swingLow - k * ATR` for LONG, `swingHigh + k * ATR` for SHORT).
- REQ-003: `evaluateAddition` shall allow `AVERAGING` only when the 4H thesis remains intact, regime has not invalidated, price hits a validated technical level, and total additions `< maxAdditions` (never from liquidation proximity).
- REQ-004: `evaluateAddition` shall allow `PYRAMIDING` only when the existing position has positive unrealized PnL, 1H regime remains eligible, a continuation breakout retest is confirmed, and total additions `< maxAdditions`.
- REQ-005: `CampaignManager` shall enforce valid state transitions, lock `lockedAdditionMode` once on the first addition in `HYBRID_SELECTED`, block concurrent additions during `ADDITION_PENDING`, block all additions after `PROFIT_MILESTONE` or in `RUNNER_ACTIVE`/`EXIT_PENDING`, and forbid `CLOSED` while `remainingQty > 0`.
- REQ-006: `CampaignManager` shall persist and reload campaigns atomically so restart reconstruction preserves identical state.
- REQ-007: `PositionManager.isStale` shall return `false` when explicitly told the position is reconciled under an active campaign on the same side.

## Acceptance Criteria
- ACC-001: `evaluateTrendEntry` emits valid tick-rounded `LIMIT` entry and structural stop on aligned trending setups, and returns `NO_TRADE` with deterministic reason codes on missing data, vetoes, low scores, or missing confirmation.
- ACC-002: `evaluateAddition` approves valid `AVERAGING` / `PYRAMIDING` setups and rejects invalid thesis, unprofitable pyramid, liquidation-driven averaging, and additions beyond `maxAdditions`.
- ACC-003: `CampaignManager` enforces the state machine, `HYBRID_SELECTED` lock, `ADDITION_PENDING` mutex, irreversible `PROFIT_MILESTONE`, `CLOSED`-requires-zero-qty invariant, and atomic restart reload.
- ACC-004: `isStale` respects reconciled same-side campaign positions without altering behavior for non-campaign positions.
- ACC-005: `npm run typecheck`, `npm run build`, and `npm test` pass cleanly via `kit verify`.
