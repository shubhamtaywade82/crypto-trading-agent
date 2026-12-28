import type { Decimal } from 'decimal.js';
import { dec, floorToStep } from '../risk/primitives.js';
import type { LotRules } from './PositionManager.js';
import type {
  AdditionPolicy,
  CampaignFill,
  CampaignFundingEvent,
  CampaignRecord,
} from '../strategy/hybrid-trend/types.js';
import type { Side } from '../types.js';

export interface CreateCampaignInput {
  campaignId: string;
  symbol: string;
  direction: Side;
  additionPolicy: AdditionPolicy;
  allocatedCapital: string;
  leverage: number;
  createdAt: number;
}

export interface PartialCloseInput {
  remainingQty: Decimal.Value;
  closePct: Decimal.Value;
  markPrice: Decimal.Value;
  lot: LotRules;
}

const directionSign = (side: Side): 1 | -1 => (side === 'LONG' ? 1 : -1);

function assertPositive(value: Decimal, label: string): void {
  if (!value.isFinite() || value.lte(0)) {
    throw new Error(`Invalid ${label}: expected positive decimal, got ${value.toString()}`);
  }
}

export function createEmptyCampaign(input: CreateCampaignInput): CampaignRecord {
  return {
    ...input,
    lockedAdditionMode: null,
    status: 'SCANNING',
    weightedAverageEntry: '0',
    totalQty: '0',
    realizedQty: '0',
    remainingQty: '0',
    grossRealizedPnl: '0',
    totalFees: '0',
    totalFunding: '0',
    profitMilestoneReached: false,
    fills: [],
    fundingEvents: [],
    updatedAt: input.createdAt,
    closedAt: null,
  };
}

function applyOpeningFill(campaign: CampaignRecord, fill: CampaignFill): CampaignRecord {
  const qty = dec(fill.qty);
  const price = dec(fill.price);
  const fee = dec(fill.fee);
  const prevRemaining = dec(campaign.remainingQty);
  const prevAvg = dec(campaign.weightedAverageEntry);
  const newRemaining = prevRemaining.plus(qty);
  const newAvg = prevRemaining.mul(prevAvg).plus(qty.mul(price)).div(newRemaining);

  return {
    ...campaign,
    weightedAverageEntry: newAvg.toString(),
    totalQty: dec(campaign.totalQty).plus(qty).toString(),
    remainingQty: newRemaining.toString(),
    totalFees: dec(campaign.totalFees).plus(fee).toString(),
    fills: [...campaign.fills, fill],
    updatedAt: Math.max(campaign.updatedAt, fill.timestamp),
  };
}

function applyClosingFill(campaign: CampaignRecord, fill: CampaignFill): CampaignRecord {
  const qty = dec(fill.qty);
  const price = dec(fill.price);
  const fee = dec(fill.fee);
  const prevRemaining = dec(campaign.remainingQty);
  if (qty.gt(prevRemaining)) {
    throw new Error(`Close fill ${fill.fillId} qty ${qty.toString()} exceeds remaining ${prevRemaining.toString()}`);
  }
  const dir = directionSign(campaign.direction);
  const grossPnl = price.minus(dec(campaign.weightedAverageEntry)).mul(qty).mul(dir);

  return {
    ...campaign,
    realizedQty: dec(campaign.realizedQty).plus(qty).toString(),
    remainingQty: prevRemaining.minus(qty).toString(),
    grossRealizedPnl: dec(campaign.grossRealizedPnl).plus(grossPnl).toString(),
    totalFees: dec(campaign.totalFees).plus(fee).toString(),
    fills: [...campaign.fills, fill],
    updatedAt: Math.max(campaign.updatedAt, fill.timestamp),
  };
}

/** Applies one exchange-confirmed fill idempotently using exact Decimal arithmetic. */
export function applyFill(campaign: CampaignRecord, fill: CampaignFill): CampaignRecord {
  if (campaign.fills.some((existing) => existing.fillId === fill.fillId)) return campaign;
  assertPositive(dec(fill.qty), 'fill qty');
  assertPositive(dec(fill.price), 'fill price');
  if (fill.kind === 'ENTRY' || fill.kind === 'ADDITION') return applyOpeningFill(campaign, fill);
  return applyClosingFill(campaign, fill);
}

/** Applies one settled funding event idempotently (negative = paid cost, positive = received credit). */
export function applyFunding(campaign: CampaignRecord, event: CampaignFundingEvent): CampaignRecord {
  if (campaign.fundingEvents.some((existing) => existing.fundingId === event.fundingId)) return campaign;
  return {
    ...campaign,
    totalFunding: dec(campaign.totalFunding).plus(dec(event.amount)).toString(),
    fundingEvents: [...campaign.fundingEvents, event],
    updatedAt: Math.max(campaign.updatedAt, event.timestamp),
  };
}

/** Net campaign PnL = gross realized + gross unrealized - fees + signed funding. */
export function computeNetPnl(campaign: CampaignRecord, markPrice: Decimal.Value): Decimal {
  const dir = directionSign(campaign.direction);
  const remaining = dec(campaign.remainingQty);
  const unrealized = remaining.gt(0)
    ? dec(markPrice).minus(dec(campaign.weightedAverageEntry)).mul(remaining).mul(dir)
    : dec(0);
  return dec(campaign.grossRealizedPnl).plus(unrealized).minus(dec(campaign.totalFees)).plus(dec(campaign.totalFunding));
}

/** Solves the mark price where net PnL (less estimated extra costs) reaches targetNetReturnPct of allocated capital. */
export function computeMilestoneTargetPrice(
  campaign: CampaignRecord,
  targetNetReturnPct: Decimal.Value,
  estimatedExtraCosts: Decimal.Value = 0,
): Decimal | null {
  const remaining = dec(campaign.remainingQty);
  if (remaining.lte(0)) return null;
  const targetNet = dec(campaign.allocatedCapital).mul(dec(targetNetReturnPct)).div(100);
  const neededUnrealized = targetNet
    .minus(dec(campaign.grossRealizedPnl))
    .plus(dec(campaign.totalFees))
    .minus(dec(campaign.totalFunding))
    .plus(dec(estimatedExtraCosts));
  const dir = directionSign(campaign.direction);
  return dec(campaign.weightedAverageEntry).plus(neededUnrealized.div(remaining).mul(dir));
}

/** Returns step-floored partial close qty if both the close leg and runner remainder satisfy exchange minimums. */
export function computePartialCloseQty(input: PartialCloseInput): Decimal | null {
  const remaining = dec(input.remainingQty);
  const mark = dec(input.markPrice);
  if (remaining.lte(0) || mark.lte(0)) return null;
  const qty = floorToStep(remaining.mul(dec(input.closePct)).div(100), dec(input.lot.step));
  if (qty.lte(0) || qty.lt(dec(input.lot.minQty))) return null;
  if (qty.mul(mark).lt(dec(input.lot.minNotional))) return null;
  const left = remaining.minus(qty);
  if (left.lt(dec(input.lot.minQty)) || left.mul(mark).lt(dec(input.lot.minNotional))) return null;
  return qty;
}

/** Replays fills and funding chronologically onto a clean base snapshot for deterministic restart recovery. */
export function reconstructCampaign(
  base: CampaignRecord,
  fills: readonly CampaignFill[],
  fundingEvents: readonly CampaignFundingEvent[],
): CampaignRecord {
  const sortedFills = [...fills].sort((a, b) => a.timestamp - b.timestamp);
  const sortedFunding = [...fundingEvents].sort((a, b) => a.timestamp - b.timestamp);
  let state = createEmptyCampaign({
    campaignId: base.campaignId,
    symbol: base.symbol,
    direction: base.direction,
    additionPolicy: base.additionPolicy,
    allocatedCapital: base.allocatedCapital,
    leverage: base.leverage,
    createdAt: base.createdAt,
  });
  for (const fill of sortedFills) state = applyFill(state, fill);
  for (const event of sortedFunding) state = applyFunding(state, event);
  return state;
}
