import { dec } from '../../risk/primitives.js';
import type { MarketState } from '../../market/types.js';
import type { AdditionMode, CampaignRecord } from './types.js';

export interface AdditionInput {
  campaign: CampaignRecord;
  state: MarketState | undefined;
  mode: AdditionMode;
  maxAdditions: number;
  technicalLevelConfirmed: boolean;
  breakoutConfirmed?: boolean;
  markPrice: number;
  remainThreshold?: number;
}

export interface AdditionEvaluation {
  approved: boolean;
  mode: AdditionMode;
  reasons: string[];
}

const DEFAULT_REMAIN_THRESHOLD = 65;

export function countAdditions(campaign: CampaignRecord): number {
  return campaign.fills.filter((f) => f.kind === 'ADDITION').length;
}

function checkCommonGuards(input: AdditionInput): string[] {
  const { campaign, state, mode, maxAdditions } = input;
  const reasons: string[] = [];
  if (campaign.profitMilestoneReached) reasons.push('PROFIT_MILESTONE_REACHED');
  if (campaign.status === 'ADDITION_PENDING') reasons.push('ADDITION_ALREADY_PENDING');
  if (campaign.status === 'RUNNER_ACTIVE' || campaign.status === 'EXIT_PENDING' || campaign.status === 'CLOSED') {
    reasons.push('CAMPAIGN_DISALLOWS_ADDITIONS');
  }
  if (countAdditions(campaign) >= maxAdditions) reasons.push('MAX_ADDITIONS_REACHED');
  if (campaign.additionPolicy === 'AVERAGING_ONLY' && mode !== 'AVERAGING') reasons.push('POLICY_MISMATCH');
  if (campaign.additionPolicy === 'PYRAMIDING_ONLY' && mode !== 'PYRAMIDING') reasons.push('POLICY_MISMATCH');
  if (campaign.lockedAdditionMode !== null && campaign.lockedAdditionMode !== mode) reasons.push('LOCKED_MODE_MISMATCH');
  if (!state?.hybridRegime) reasons.push('REGIME_UNAVAILABLE');
  else if (state.hybridRegime.vetoes.length > 0) reasons.push(...state.hybridRegime.vetoes);
  return reasons;
}

function checkAveraging(input: AdditionInput): string[] {
  const reasons: string[] = [];
  if (!input.technicalLevelConfirmed) reasons.push('NO_TECHNICAL_LEVEL');
  const tf4h = input.state?.timeframes['4h'];
  const dir = input.campaign.direction;
  const htfIntact = tf4h?.ema50 !== null && tf4h?.ema50 !== undefined && tf4h.ema200 !== null && tf4h.ema200 !== undefined
    && (dir === 'LONG' ? tf4h.ema50 > tf4h.ema200 && tf4h.lastClose > tf4h.ema200 : tf4h.ema50 < tf4h.ema200 && tf4h.lastClose < tf4h.ema200);
  if (!htfIntact) reasons.push('HTF_THESIS_INVALIDATED');
  return reasons;
}

function checkPyramiding(input: AdditionInput): string[] {
  const reasons: string[] = [];
  const dir = input.campaign.direction === 'LONG' ? 1 : -1;
  const avgEntry = dec(input.campaign.weightedAverageEntry);
  const isProfitable = dec(input.markPrice).minus(avgEntry).mul(dir).gt(0);
  if (!isProfitable) reasons.push('POSITION_NOT_PROFITABLE');
  if (!input.breakoutConfirmed) reasons.push('BREAKOUT_NOT_CONFIRMED');
  const score = input.state?.hybridRegime?.score ?? 0;
  if (score < (input.remainThreshold ?? DEFAULT_REMAIN_THRESHOLD)) reasons.push('REGIME_SCORE_BELOW_THRESHOLD');
  return reasons;
}

/** Pure evaluator for Mode A (technical averaging) and Mode B (profitable pyramiding). */
export function evaluateAddition(input: AdditionInput): AdditionEvaluation {
  const reasons = [
    ...checkCommonGuards(input),
    ...(input.mode === 'AVERAGING' ? checkAveraging(input) : checkPyramiding(input)),
  ];
  return { approved: reasons.length === 0, mode: input.mode, reasons };
}
