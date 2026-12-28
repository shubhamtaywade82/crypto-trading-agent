import type { Side } from '../../types.js';

export type AdditionPolicy = 'AVERAGING_ONLY' | 'PYRAMIDING_ONLY' | 'HYBRID_SELECTED';
export type AdditionMode = 'AVERAGING' | 'PYRAMIDING';
export type CampaignFillKind = 'ENTRY' | 'ADDITION' | 'PARTIAL_EXIT' | 'EXIT';

export type CampaignStatus =
  | 'SCANNING'
  | 'REGIME_VALIDATED'
  | 'ENTRY_PENDING'
  | 'OPEN_INITIAL'
  | 'ADDITION_PENDING'
  | 'PROFIT_MILESTONE'
  | 'PARTIAL_EXIT_PENDING'
  | 'RUNNER_ACTIVE'
  | 'EXIT_PENDING'
  | 'CLOSED'
  | 'CANCELLED';

/** Exchange-confirmed fill. Numeric quantities and prices stay as decimal strings at persistence boundaries. */
export interface CampaignFill {
  readonly fillId: string;
  readonly kind: CampaignFillKind;
  readonly side: Side;
  readonly price: string;
  readonly qty: string;
  readonly fee: string;
  readonly timestamp: number;
}

/** Settled funding event; negative amount means paid cost, positive means received credit. */
export interface CampaignFundingEvent {
  readonly fundingId: string;
  readonly amount: string;
  readonly timestamp: number;
}

export interface CampaignRecord {
  readonly campaignId: string;
  readonly symbol: string;
  readonly direction: Side;
  readonly additionPolicy: AdditionPolicy;
  readonly lockedAdditionMode: AdditionMode | null;
  readonly status: CampaignStatus;
  readonly allocatedCapital: string;
  readonly leverage: number;
  readonly weightedAverageEntry: string;
  readonly totalQty: string;
  readonly realizedQty: string;
  readonly remainingQty: string;
  readonly grossRealizedPnl: string;
  readonly totalFees: string;
  readonly totalFunding: string;
  readonly profitMilestoneReached: boolean;
  readonly fills: readonly CampaignFill[];
  readonly fundingEvents: readonly CampaignFundingEvent[];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt: number | null;
}

export interface HybridRegimeScore {
  readonly total: number;
  readonly bullScore: number;
  readonly bearScore: number;
  readonly missingComponents: readonly string[];
  readonly vetoes: readonly string[];
}

export interface HybridDecisionResult {
  readonly symbol: string;
  readonly decision: 'TRADE' | 'NO_TRADE';
  readonly direction: Side | null;
  readonly regime: string;
  readonly regimeScore: number;
  readonly directionalScore: number;
  readonly reasons: readonly string[];
  readonly timestamp: number;
}
