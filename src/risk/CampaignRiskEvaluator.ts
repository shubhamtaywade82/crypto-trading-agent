import { isolatedLiquidationPrice, stopClearsLiquidation, type MaintenanceTier } from './liquidation.js';
import { dec } from './primitives.js';
import type { CampaignRecord } from '../strategy/hybrid-trend/types.js';
import type { Side } from '../types.js';

export type LiquidationTier = 'NORMAL' | 'WARNING' | 'CRITICAL' | 'EMERGENCY';

export interface CampaignRiskInput {
  campaign: CampaignRecord;
  action: 'ENTRY' | 'ADDITION';
  equity: number;
  markPrice: number | null;
  entryPrice: number;
  qty: number;
  stopPrice: number;
  leverage: number;
  marginType: 'ISOLATED' | 'CROSS';
  tiers: readonly MaintenanceTier[] | undefined;
  otherPortfolioRiskUsd: number;
  maxTradeRiskPct?: number;
  maxPortfolioRiskPct?: number;
  estimatedExtraCostsUsd?: number;
  atr?: number;
  minLiqClearanceAtr?: number;
  warningDistancePct?: number;
  criticalDistancePct?: number;
  emergencyDistancePct?: number;
}

export interface CampaignRiskVerdict {
  approved: boolean;
  liqTier: LiquidationTier;
  liqDistancePct: number | null;
  liqPrice: number | null;
  campaignRiskUsd: number;
  portfolioRiskUsd: number;
  reasons: string[];
}

const DEFAULT_MAX_LEVERAGE = 5;
const DEFAULT_TRADE_RISK_PCT = 1.0;
const DEFAULT_PORTFOLIO_RISK_PCT = 1.5;
const DEFAULT_LIQ_THRESHOLDS = { warning: 15, critical: 10, emergency: 5 };

/** Percentage distance from Mark Price to liquidation price (> 0 means safe side). */
export function liquidationDistancePct(side: Side, markPrice: number, liqPrice: number): number | null {
  if (!(markPrice > 0) || !Number.isFinite(liqPrice) || liqPrice < 0) return null;
  const dist = side === 'LONG' ? ((markPrice - liqPrice) / markPrice) * 100 : ((liqPrice - markPrice) / markPrice) * 100;
  return Number.isFinite(dist) ? dist : null;
}

export function classifyLiquidationTier(
  distancePct: number | null,
  thresholds = DEFAULT_LIQ_THRESHOLDS,
): LiquidationTier {
  if (distancePct === null || distancePct <= thresholds.emergency) return 'EMERGENCY';
  if (distancePct <= thresholds.critical) return 'CRITICAL';
  if (distancePct <= thresholds.warning) return 'WARNING';
  return 'NORMAL';
}

function projectedPosition(input: CampaignRiskInput): { totalQty: number; avgEntry: number } {
  const existingQty = dec(input.campaign.remainingQty);
  const existingAvg = dec(input.campaign.weightedAverageEntry);
  const addQty = dec(input.qty);
  const totalQty = existingQty.plus(addQty);
  const avgEntry = totalQty.gt(0)
    ? existingQty.mul(existingAvg).plus(addQty.mul(dec(input.entryPrice))).div(totalQty)
    : dec(0);
  return { totalQty: totalQty.toNumber(), avgEntry: avgEntry.toNumber() };
}

function computeAggregateRisk(input: CampaignRiskInput, totalQty: number, avgEntry: number): number {
  const dir = input.campaign.direction === 'LONG' ? 1 : -1;
  const grossLoss = Math.max(0, (avgEntry - input.stopPrice) * dir * totalQty);
  return dec(grossLoss).plus(dec(input.estimatedExtraCostsUsd ?? 0)).toNumber();
}

function validateStructure(input: CampaignRiskInput, avgEntry: number, totalQty: number): string[] {
  const reasons: string[] = [];
  if (input.leverage > DEFAULT_MAX_LEVERAGE || input.leverage < 1) reasons.push('LEVERAGE_EXCEEDS_MAX');
  if (input.marginType !== 'ISOLATED') reasons.push('MARGIN_NOT_ISOLATED');
  if (!input.tiers || input.tiers.length === 0) reasons.push('MAINTENANCE_TIERS_MISSING');
  if (input.markPrice === null || !(input.markPrice > 0)) reasons.push('MARK_PRICE_UNAVAILABLE');
  if (!(input.qty > 0) || !(input.entryPrice > 0) || !(input.stopPrice > 0)) reasons.push('INVALID_ORDER_PARAMS');
  const marginRequired = (avgEntry * totalQty) / Math.max(1, input.leverage);
  if (marginRequired > dec(input.campaign.allocatedCapital).toNumber() + 1e-9) reasons.push('EXCEEDS_ALLOCATED_CAPITAL');
  const wrongStop = input.campaign.direction === 'LONG' ? input.stopPrice >= avgEntry : input.stopPrice <= avgEntry;
  if (wrongStop) reasons.push('STOP_ON_WRONG_SIDE');
  return reasons;
}

/** Pure aggregate campaign risk gate enforcing 5x isolated caps, portfolio risk, and dynamic Mark Price liquidation tiers. */
export function evaluateCampaignRisk(input: CampaignRiskInput): CampaignRiskVerdict {
  const { totalQty, avgEntry } = projectedPosition(input);
  const reasons = validateStructure(input, avgEntry, totalQty);
  const campaignRiskUsd = computeAggregateRisk(input, totalQty, avgEntry);
  const portfolioRiskUsd = dec(input.otherPortfolioRiskUsd).plus(dec(campaignRiskUsd)).toNumber();

  if (campaignRiskUsd > (input.equity * (input.maxTradeRiskPct ?? DEFAULT_TRADE_RISK_PCT)) / 100 + 1e-9) {
    reasons.push('CAMPAIGN_RISK_EXCEEDED');
  }
  if (portfolioRiskUsd > (input.equity * (input.maxPortfolioRiskPct ?? DEFAULT_PORTFOLIO_RISK_PCT)) / 100 + 1e-9) {
    reasons.push('PORTFOLIO_RISK_EXCEEDED');
  }

  const liqPrice = input.tiers && input.tiers.length > 0 && avgEntry > 0 && totalQty > 0
    ? isolatedLiquidationPrice({ side: input.campaign.direction, entry: avgEntry, qty: totalQty, leverage: input.leverage, tiers: input.tiers })
    : null;
  const dist = liqPrice !== null && input.markPrice !== null && input.markPrice > 0
    ? liquidationDistancePct(input.campaign.direction, input.markPrice, liqPrice)
    : null;
  const thresholds = {
    warning: input.warningDistancePct ?? DEFAULT_LIQ_THRESHOLDS.warning,
    critical: input.criticalDistancePct ?? DEFAULT_LIQ_THRESHOLDS.critical,
    emergency: input.emergencyDistancePct ?? DEFAULT_LIQ_THRESHOLDS.emergency,
  };
  const liqTier = classifyLiquidationTier(dist, thresholds);
  const clearance = (input.minLiqClearanceAtr ?? 0) * (input.atr ?? 0);
  if (liqPrice === null) reasons.push('LIQUIDATION_UNAVAILABLE');
  else if (!stopClearsLiquidation(input.campaign.direction, input.stopPrice, liqPrice, clearance)) reasons.push('STOP_INSIDE_LIQUIDATION');
  if (liqTier === 'EMERGENCY') reasons.push('LIQUIDATION_EMERGENCY');
  else if (liqTier === 'CRITICAL') reasons.push('LIQUIDATION_CRITICAL');
  else if (liqTier === 'WARNING' && input.action === 'ADDITION') reasons.push('LIQUIDATION_WARNING_BLOCKS_ADD');

  return { approved: reasons.length === 0, liqTier, liqDistancePct: dist, liqPrice, campaignRiskUsd, portfolioRiskUsd, reasons };
}
