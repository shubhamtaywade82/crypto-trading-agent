# FEATURE-006: Hybrid Trend Domain Types, Multi-Symbol Config & Decimal Campaign Accounting

## Overview
Foundational Stage 1 slice for the `HYBRID-TREND` 5x isolated multi-timeframe futures strategy. Registers the distinct `HYBRID-TREND` agent identity, defines typed domain and Zod-validated multi-symbol configuration (any configured USDⓈ-M perpetual, prioritizing `ETHUSDT` and `SOLUSDT`), and implements pure `Decimal.js` campaign accounting for fills, funding, net PnL, dynamic 10% milestone target pricing, partial-close rounding, and deterministic restart reconstruction.

## Problem
The repository currently lacks a multi-symbol campaign configuration honoring `ETHUSDT`/`SOLUSDT` priority ordering and a fill-idempotent, `Decimal.js`-exact campaign accounting module capable of tracking weighted average entry, fees, funding, dynamic net-return milestones, and restart reconstruction across multiple additions and partial exits.

## Reuse Decisions
| Capability | Decision | Evidence |
| --- | --- | --- |
| Decimal arithmetic & step rounding | reuse | src/risk/primitives.ts:1-19 (`dec`, `floorToStep`, precision 40) |
| LotRules contract | reuse | src/position/PositionManager.ts:68 (`LotRules`) |
| AgentId union | extend | src/types.ts:7-25 (`AgentId`) |
| Schema validation | reuse | package.json (`zod` ^3.23.0) |
| Campaign domain types & config | new | No existing campaign config or multi-symbol priority ordering exists |
| Decimal campaign accounting | new | Existing `PaperEngine` / `PortfolioSimulator` use floating-point snapshots without fill-idempotent ledgers |

## Scope
### In Scope
- Extend `AgentId` in `src/types.ts` with `'HYBRID-TREND'`.
- Create `src/strategy/hybrid-trend/types.ts` with minimal typed contracts (`AdditionPolicy`, `CampaignState`, `CampaignFill`, `CampaignFundingEvent`, `CampaignRecord`, `HybridRegimeScore`, `HybridDecisionResult`).
- Create `src/strategy/hybrid-trend/HybridTrendConfig.ts` with Zod-validated config supporting any configured USDⓈ-M symbol universe while prioritizing `ETHUSDT` and `SOLUSDT` first (`orderSymbolsByPriority`).
- Create `src/position/CampaignAccounting.ts` using `dec` and `floorToStep` from `src/risk/primitives.ts` and `LotRules` from `src/position/PositionManager.ts` for weighted average entry, idempotent fill/funding ledger updates, long/short gross & net PnL, dynamic 10% net-return target price, step-rounded partial-close quantities, and deterministic replay reconstruction.
- Unit and invariant tests in `tests/hybridTrendConfig.test.ts` and `tests/campaignAccounting.test.ts`.

### Out of Scope
- Modifying `PositionManager.ts`, `PositionDriver.ts`, `RiskAgent.ts`, `ReplayService.ts`, or `Orchestrator.ts` (Stages 2–7).
- Indicator calculations and 0–100 regime scoring (Stage 2 / `FEATURE-007`).
- Live order execution or exchange API calls.
- Enabling `HYBRID-TREND` by default in runtime config.

## Functional Requirements
- REQ-001: `AgentId` shall include `'HYBRID-TREND'` without breaking existing consumers.
- REQ-002: `HybridTrendConfig` shall validate any non-empty USDⓈ-M symbol list with Zod, default `prioritySymbols` to `['ETHUSDT', 'SOLUSDT']`, enforce `maxLeverage <= 5`, `marginMode === 'ISOLATED'`, `maxAdditions <= 2`, `exitThreshold < remainThreshold <= entryThreshold`, and `partialClosePct + runnerPct === 100`.
- REQ-003: `orderSymbolsByPriority` shall return candidate symbols with priority symbols first (preserving priority order) followed by remaining symbols without duplicates.
- REQ-004: `applyFill` shall be idempotent by `fillId`, compute `weightedAverageEntry` strictly from actual filled quantities using `Decimal`, accumulate fees, book realized PnL on reductions, and update `totalQty`, `realizedQty`, `remainingQty`.
- REQ-005: `applyFunding` shall be idempotent by `fundingId` and preserve signed funding (`negative` = paid cost, `positive` = received credit).
- REQ-006: `computeNetPnl` shall return `grossRealizedPnl + grossUnrealizedPnl - totalFees + totalFunding` for both `LONG` and `SHORT`.
- REQ-007: `computeMilestoneTargetPrice` shall solve the dynamic price reaching `targetNetReturnPct` of fixed `allocatedCapital`, accounting for realized PnL, accumulated fees, funding, and optional estimated remaining costs.
- REQ-008: `computePartialCloseQty` shall floor to `lot.step`, reject below `minQty` / `minNotional`, and reject when the runner remainder falls below `minQty` / `minNotional`.
- REQ-009: `reconstructCampaign` shall produce identical state when replaying the same fill and funding sequence in order, including duplicate events.

## Acceptance Criteria
- ACC-001: `HybridTrendConfig` accepts valid multi-symbol configs including non-ETH/SOL pairs, orders `ETHUSDT` and `SOLUSDT` first via `orderSymbolsByPriority`, and rejects invalid leverage (> 5), cross margin, bad threshold ordering, or `partialClosePct + runnerPct !== 100`.
- ACC-002: `applyFill` matches exact `Decimal` weighted average entry for multi-fill longs and shorts, handles partial fills immediately, and ignores duplicate `fillId` events without double-counting quantity, fees, or realized PnL.
- ACC-003: `applyFunding` records funding once per `fundingId` and `computeNetPnl` reflects fees and funding accurately for both `LONG` and `SHORT`.
- ACC-004: `computeMilestoneTargetPrice` returns a price at which `computeNetPnl` meets `allocatedCapital * targetNetReturnPct / 100` (within `1e-8`) after extra estimated costs.
- ACC-005: `computePartialCloseQty` enforces step-size flooring, `minQty`, `minNotional`, and runner-remainder constraints.
- ACC-006: `reconstructCampaign` yields byte-for-byte identical numeric outputs on restart replay even when duplicate fills and funding events are present.
- ACC-007: `npm run typecheck`, `npm run build`, and `npm test` pass cleanly via `kit verify`.
