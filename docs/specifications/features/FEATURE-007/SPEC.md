# FEATURE-007: Multi-Timeframe Indicators & 0-100 Scored Hybrid Regime Engine

## Overview
Stage 2 of `HYBRID-TREND`. Extends existing indicator and regime modules additively with `choppinessIndex(14)`, `atrRatio(100)`, standard `superTrend(10, 3)`, `ema9`, `ema21`, and `ema50SlopePct`, plus an explainable `0-100` `scoreHybridRegime` rubric and closed-1h `HybridRegimeTracker` with hysteresis and `HIGH_VOLATILITY` veto. Existing `classifyRegime` and `RegimeTracker` (`15m`/`1h`) remain completely unchanged.

## Problem
The existing `RegimeScoring.ts` scores `15m`/`1h` on a `0..1` scale without Choppiness Index, ATR expansion ratio, EMA9/EMA21 alignment, standard SuperTrend, 4H EMA50/EMA200 structure, or explicit `0-100` directional scoring and derivatives gating required by `HYBRID-TREND`.

## Reuse Decisions
| Capability | Decision | Evidence |
| --- | --- | --- |
| EMA, Wilder ATR, ADX, SMA | reuse | src/binance/indicators.ts:3-220 (`ema`, `wilderAtr`, `adx`, `sma`, `emaSlopePct`) |
| Choppiness Index, ATR ratio, standard SuperTrend | extend | src/binance/indicators.ts (no existing Choppiness or non-KMeans SuperTrend) |
| TimeframeState indicator bundle | extend | src/market/types.ts:10-27 (`TimeframeState`), src/market/RegimeEngine.ts:28-62 (`buildTimeframeState`) |
| Hysteresis & dwell pattern | extend | src/market/RegimeScoring.ts:86-142 (keep `RegimeTracker` intact; add `scoreHybridRegime` & `HybridRegimeTracker`) |
| Market state assembly | extend | src/market/MarketStateBuilder.ts:33-112 (attach optional `hybridRegime` from `tf1h` + `tf4h`) |
| Flow/derivatives types | reuse | src/market/MarketDataTypes.ts:5-17 (`DerivativesSnapshot`), src/market/FlowTracker.ts:5-17 (`FlowContext`) |

## Scope
### In Scope
- Add `choppinessIndex(candles, period = 14)`, `atrRatio(atrSeries, baselinePeriod = 100)`, and `superTrend(candles, period = 10, multiplier = 3)` to `src/binance/indicators.ts`.
- Add optional fields on `TimeframeState` (`ema9`, `ema21`, `ema50SlopePct`, `choppiness14`, `atrRatio`, `superTrend`) and optional `hybridRegime?: HybridRegimeSnapshot` on `MarketState` in `src/market/types.ts`.
- Populate the new optional `TimeframeState` fields in `src/market/RegimeEngine.ts`.
- Add `scoreHybridRegime` (100-point rubric, strict `0` for missing derivatives with `missingComponents[]`, separate `bullScore`/`bearScore`, `HIGH_VOLATILITY` veto) and `HybridRegimeTracker` (closed-1h bar idempotency, 2-bar entry/exit confirmation, hysteresis `enter >= 75`, `remain >= 65`, `exit < 60`) in `src/market/RegimeScoring.ts`.
- Attach `hybridRegime` in `src/market/MarketStateBuilder.ts` using `tf1h` + `tf4h` without altering legacy `regime`.
- Unit tests in `tests/hybridIndicators.test.ts` and `tests/hybridRegimeScoring.test.ts`.

### Out of Scope
- Entry signal generation, limit price logic, or addition policies (Stage 3 / `FEATURE-008`).
- Changes to `RiskAgent.ts`, `PositionManager.ts`, `ReplayService.ts`, or `Orchestrator.ts`.
- Changing legacy `classifyRegime` or `RegimeTracker` outputs.
- Fabricating missing CVD, OI, or taker flow data.

## Functional Requirements
- REQ-001: `choppinessIndex` shall return a value in `[0, 100]` for valid history (`>= period + 1` candles, `maxHigh > minLow`), else `null`.
- REQ-002: `atrRatio` shall divide the latest finite ATR by the mean of the last `baselinePeriod` finite ATR values, returning `null` if insufficient history or non-positive mean.
- REQ-003: `superTrend` shall compute a standard Wilder-ATR SuperTrend returning `{ line, direction }` or `null` on insufficient history.
- REQ-004: `buildTimeframeState` shall populate `ema9`, `ema21`, `ema50SlopePct`, `choppiness14`, `atrRatio`, and `superTrend` without changing existing fields.
- REQ-005: `scoreHybridRegime` shall score bullish and bearish directions separately out of 100 points across 4H EMA50/200 structure (20), 4H EMA50 slope (10), 1H ADX(14) (15), 1H Choppiness(14) (10), 1H ATR ratio (10), 1H EMA9/21 structure (10), 1H SuperTrend (10), and derivatives confirmation (15).
- REQ-006: Missing or stale derivatives/flow inputs shall score `0` points (strict) and be listed in `missingComponents`.
- REQ-007: `HybridRegimeTracker` shall be idempotent per closed `1h` bar timestamp, require `confirmBars` consecutive closed `1h` bars to enter/exit `TRENDING`, apply hysteresis (`enter >= 75`, `remain >= 65`, `exit < 60`), and flag `HIGH_VOLATILITY` veto when `atrPercentile >= 95` or `atrRatio >= 2.5`.
- REQ-008: `MarketStateBuilder` shall attach `hybridRegime` built from `tf1h` and `tf4h` while leaving `state.regime` unchanged.

## Acceptance Criteria
- ACC-001: `choppinessIndex`, `atrRatio`, and `superTrend` match deterministic reference scenarios and return `null` on insufficient or degenerate (flat) history.
- ACC-002: `buildTimeframeState` populates all 6 new optional fields accurately without altering existing fields.
- ACC-003: `scoreHybridRegime` produces exact piecewise scores, separates `bullScore`/`bearScore`, scores missing derivatives strictly as `0` with `missingComponents`, and flags `HIGH_VOLATILITY` vetoes.
- ACC-004: `HybridRegimeTracker` enforces 2-bar closed-1h confirmation, hysteresis bands, and idempotency on duplicate bar timestamps.
- ACC-005: `MarketStateBuilder` emits `hybridRegime` from `1h`/`4h` while preserving existing `regime` outputs.
- ACC-006: `npm run typecheck`, `npm run build`, and `npm test` pass cleanly via `kit verify`.
