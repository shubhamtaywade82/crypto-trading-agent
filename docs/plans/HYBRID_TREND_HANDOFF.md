# HYBRID-TREND Handoff & Resume Guide

> Repo-local state for continuing `HYBRID-TREND` across sessions or AI providers without losing context.

## Branch & Baseline
- **Branch:** `feat/hybrid-trend` (branched from `origin/main` at `1b27b6f7`, PR #85).
- **Local `main` note:** preserves earlier local commit `92d93378` (`chore(deps): resolve audit vulns and upgrade zod to v4`); do not drop it.
- **Dependencies:** `origin/main` pins `zod@^3.23.0` (`npm ci` already run).
- **Tooling:** `KIT_HOST=<host> kit ...`, `npm run typecheck`, `npm run build`, `npm test` (`tsx --test tests/*.test.ts`).

## Locked User Decisions (Do Not Re-Ask)
1. **Multi-symbol universe:** NOT limited to `ETHUSDT`/`SOLUSDT`. Support any configured USDⓈ-M perpetual universe, with `prioritySymbols: ['ETHUSDT', 'SOLUSDT']` evaluated and allocated risk budget first.
2. **Strategy identity:** `'HYBRID-TREND'` in `AgentId` (`src/types.ts`). Off by default (`HYBRID_TREND=off`). Paper / `paper_exchange` / shadow / backtest only — never enable `MODE=live` automatically.
3. **Missing derivatives in 0–100 regime score:** Score the 15 derivatives points as **`0` (strict)** and tag `missingComponents[]`. Never fabricate or substitute favorable values.
4. **Correlation gate:** Enforce the **`1.5%` combined portfolio planned-risk cap** across active campaigns instead of `RiskAgent`'s `CORRELATION_THRESHOLD = 0.7` binary veto for `HYBRID-TREND`.
5. **Allocated campaign capital (`C`) for 10% net PnL milestone:** **Fixed at campaign init** (reserved capital for initial entry + up to 2 adds).
6. **Liquidation rule:** `5%` Mark Price liquidation distance is an **emergency reduce/exit**, never an averaging trigger. Additions happen only at predefined technical levels while the HTF thesis remains intact (max 2 adds total per campaign; `HYBRID_SELECTED` locks on first add).
7. **Reuse boundaries:** Target the **main USDⓈ-M path** (`src/market`, `src/position`, `src/risk`, `src/backtesting`, `src/runtime/Orchestrator.ts`). Do NOT build in `src/core` (separate paper-only core).

## Stage Checklist
- [x] **Stage 0** — Discovery, Reuse Decisions, branch `feat/hybrid-trend`, baseline `kit verify` (`run-1798437783789` PASSED)
- [x] **Stage 1 (`FEATURE-006`)** — `AgentId` `'HYBRID-TREND'`, domain types, Zod multi-symbol config, pure `Decimal.js` `CampaignAccounting`. Committed & pushed on PR #86 (`0b872df1`).
- [x] **Stage 2 (`FEATURE-007`)** — Indicators (`choppinessIndex`, `atrRatio`, standard `superTrend`, `ema9`/`ema21`/`ema50SlopePct`) + additive `0–100` `HybridRegimeTracker` (`1h`/`4h` closed bars, strict `0` missing derivatives, legacy `regime` untouched). `kit verify` PASSED (96.3s). *Note: check `git status` — commit if not yet committed.*
- [ ] **Stage 3 (`FEATURE-008`)** — `TrendEntryEvaluator`, `AdditionEvaluator`, `CampaignManager` state machine + `data/hybrid-campaigns.json` persistence, `PositionManager.isStale()` campaign hook.
- [ ] **Stage 4 (`FEATURE-009`)** — `CampaignRiskEvaluator` (5x isolated, `1%` campaign / `1.5%` portfolio risk, live brackets, `15%/10%/5%` Mark Price tiers) + `RiskAgent` integration.
- [ ] **Stage 5 (`FEATURE-010`)** — `ProfitMilestoneHandler` (`10%` net PnL on fixed `C`, one-time irreversible trigger → cancel pending adds → `80%` reduce-only → `20%` ATR/structure runner) + `PositionDriver` delegation.
- [ ] **Stage 6 (`FEATURE-011`)** — Backtesting integration (`archiveDerivatives` point-in-time, resting limit fill/expiry model, `isolatedLiquidationPrice` tiers in `ExecutionSimulator`, campaign-aware `PortfolioSimulator`) + `scripts/hybrid-trend-backtest.ts` E1–E5 across chronological 60/20/20 splits & stress tests.
- [ ] **Stage 7 (`FEATURE-012`)** — `HybridTrendStrategy` `BaseAgent` wrapper, `config.ts` (`HYBRID_TREND=off` default, live refused without separate approval), `CandidateFlow.ts` & minimal `Orchestrator.ts` wiring.

## Optional Separate Bug Noted
- `src/binance/paperEngine.ts` (`flushSync`): omits `fundingSlot` on shutdown (track as separate `BUG-NNN`).

## Copy-Paste Resume Prompt for a New Session / Provider
```text
Continue implementing the HYBRID-TREND strategy on branch feat/hybrid-trend in this repo.
Read docs/plans/HYBRID_TREND_HANDOFF.md first, then run `git status -sb` and `git log -3 --oneline`.
Check the Stage Checklist and continue from the first unchecked stage using agentic-sdlc-kit
(validate SPEC.md and plan.json, ask me to clear `kit elicit <ID> --exempt` if blocked by host
identity, then run strict RED -> GREEN -> REFACTOR TDD and `kit feature <ID> verify`).
Respect all Locked User Decisions in the handoff file, keep functions <= 30 lines / files <= 300 lines,
use Decimal.js from src/risk/primitives.ts for campaign money math, and ask before committing.
```
