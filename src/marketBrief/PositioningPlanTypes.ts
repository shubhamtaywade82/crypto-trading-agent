import type { SetupKind, SetupState } from '../decision/SetupTypes.js';
import type { ContractSpec } from '../risk/contractSpec.js';
import type { RiskLimits } from '../risk/riskConfig.js';
import type { DataQualityReport, MarketBias, MarketBriefDecision } from './types.js';

/**
 * Positioning plan: a human-readable, risk-quantified execution plan derived from the
 * deterministic setup pipeline. `BUY_LONG`/`SELL_SHORT` mean the decision gate qualified the
 * candidate setup; `STAND_ASIDE` means a setup may exist but the gate (or data quality) blocked it.
 */
export type PlanAction = 'BUY_LONG' | 'SELL_SHORT' | 'STAND_ASIDE';

/**
 * Sizing inputs handed to `sizePosition()`. All fields are passed through unchanged; the builder
 * picks the conservative worst-case entry price from the setup's entry zone (worst fill in the zone
 * maximizes risk per unit) so the published size never understates risk.
 */
export interface PlanSizingInputs {
  readonly equity: number;
  readonly availableMargin: number;
  /** Cap on leverage requested from the sizer; clamped by limits and spec inside sizePosition(). */
  readonly requestedLeverage: number;
  /** Per-8h funding rate; when omitted, MarketBriefService fills it from the derivatives snapshot. */
  readonly fundingRate?: number;
  /** Expected holding time in 8h funding periods (default 3, matching the sizer). */
  readonly fundingPeriods?: number;
  readonly spec: ContractSpec;
  readonly limits: RiskLimits;
  /** Circuit-breaker budget scaling (NORMAL=1); defaults to 1. */
  readonly circuitMultiplier?: number;
  /** Extra budget scaling (volatility, setup score); capped at 1 inside the sizer. */
  readonly riskMultiplier?: number;
}

/** Execution levels and economics of the candidate setup. Present whenever a setup exists, even when the gate says stand aside. */
export interface PositioningPlanExecution {
  readonly setupId: string;
  readonly kind: SetupKind;
  readonly state: Exclude<SetupState, 'NO_TRADE' | 'INVALIDATED'>;
  readonly direction: 'LONG' | 'SHORT';
  readonly entryLow: number;
  readonly entryHigh: number;
  readonly stopLoss: number;
  readonly takeProfit1: number;
  readonly takeProfit2?: number;
  /** Price-only R:R to TP1 from the worst-case fill in the entry zone. */
  readonly grossRewardRisk: number;
  /** TP1 R:R after round-trip fees, slippage and worst-case funding. */
  readonly costAdjustedRewardRisk: number;
  /** Round-trip cost expressed in multiples of the stop distance. */
  readonly costInR: number;
  /** Win rate the TP1 bracket needs just to break even after costs. */
  readonly breakevenWinRate: number;
  readonly trigger: string;
  readonly invalidation: string;
  readonly flowHypothesis: string;
  /** Ledger-stamped thesis expiry (ms epoch); null when no lifecycle is attached. */
  readonly thesisExpiresAt: number | null;
  /** Whether price is inside, ahead of, or past the entry zone at plan time. */
  readonly entryState: 'WAITING_ENTRY' | 'IN_ENTRY_ZONE' | 'ENTRY_MISSED' | null;
  /** Expected move window in minutes, from the setup engine's timing model. */
  readonly expectedMoveWindow: { readonly minMinutes: number; readonly maxMinutes: number } | null;
}

/** Position sizing derived from `sizePosition()`. Null when no sizing inputs were provided. */
export interface PositioningPlanRisk {
  readonly sized: boolean;
  /** Sizer rejection reason; present only when `sized` is false. */
  readonly rejection?: string;
  /** Equity the sizing ran against (USD). */
  readonly equity: number;
  /** Risk budget implied by equity x limits x circuit multiplier (USD). */
  readonly riskBudget: number;
  /** Effective percent of equity at risk (limits pct x circuit x multiplier). */
  readonly riskBudgetPct: number;
  readonly quantity: number;
  readonly notional: number;
  readonly marginRequired: number;
  readonly leverage: number;
  /** Loss at stop including fees, slippage and funding (USD). */
  readonly riskAmount: number;
  readonly riskAmountPct: number;
  /** Per-unit loss at stop including round-trip fees and funding. */
  readonly effectiveRiskPerUnit: number;
  readonly feePerUnit: number;
  readonly fundingPerUnit: number;
  readonly warnings: readonly string[];
}

export interface PositioningPlan {
  readonly schemaVersion: 1;
  readonly planId: string;
  readonly symbol: string;
  readonly generatedAt: number;
  readonly action: PlanAction;
  readonly bias: MarketBias;
  readonly dataQuality: DataQualityReport;
  /** Snapshot mark at plan time; null when the setup map could not be built. */
  readonly mark: number | null;
  /** Deterministic decision the plan was built on. */
  readonly decision: MarketBriefDecision;
  readonly execution: PositioningPlanExecution | null;
  readonly risk: PositioningPlanRisk | null;
  /** Deterministic management rules derived from the plan's own facts. */
  readonly managementRules: readonly string[];
  /** Why the gate says stand aside; empty when the plan is actionable. */
  readonly noTradeReasons: readonly string[];
  /** Caveats that are neither trade reasons nor rejections (e.g. sizing skipped). */
  readonly notes: readonly string[];
  /** Human-readable plain-text rendering of the whole plan. */
  readonly narrative: string;
}
