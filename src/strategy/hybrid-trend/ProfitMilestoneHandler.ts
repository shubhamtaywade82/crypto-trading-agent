import { roundStopPrice } from '../../binance/symbolRules.js';
import { computeNetPnl, computePartialCloseQty } from '../../position/CampaignAccounting.js';
import type { LotRules } from '../../position/PositionManager.js';
import { dec } from '../../risk/primitives.js';
import type { CampaignRecord } from './types.js';

export type MilestoneAction =
  | { type: 'CANCEL_PENDING_ADDS' }
  | { type: 'PARTIAL_CLOSE'; qty: number }
  | { type: 'MOVE_STOP'; stop: number }
  | { type: 'EXIT_ALL'; reason: 'TRAILING_STOP' | 'TREND_REVERSAL' };

export interface MilestoneStepInput {
  campaign: CampaignRecord;
  markPrice: number;
  currentStop: number;
  targetNetReturnPct: number;
  partialClosePct: number;
  trailingAtrMultiple: number;
  atr1h: number | null;
  trendReversed?: boolean;
  lot: LotRules;
}

export interface MilestoneStepResult {
  campaign: CampaignRecord;
  actions: MilestoneAction[];
  targetRunnerQty: number | null;
}

function stepMilestoneTrigger(input: MilestoneStepInput): MilestoneStepResult {
  const { campaign, markPrice, targetNetReturnPct, partialClosePct, lot } = input;
  const targetProfit = dec(campaign.allocatedCapital).mul(dec(targetNetReturnPct)).div(100);
  if (computeNetPnl(campaign, markPrice).lt(targetProfit)) {
    return { campaign, actions: [], targetRunnerQty: null };
  }
  const closeQty = computePartialCloseQty({ remainingQty: campaign.remainingQty, closePct: partialClosePct, markPrice, lot });
  const actions: MilestoneAction[] = [{ type: 'CANCEL_PENDING_ADDS' }];
  let targetRunnerQty: number | null = null;
  if (closeQty !== null) {
    actions.push({ type: 'PARTIAL_CLOSE', qty: closeQty.toNumber() });
    targetRunnerQty = dec(campaign.remainingQty).minus(closeQty).toNumber();
  }
  return {
    campaign: { ...campaign, profitMilestoneReached: true, status: closeQty !== null ? 'PARTIAL_EXIT_PENDING' : 'RUNNER_ACTIVE' },
    actions,
    targetRunnerQty,
  };
}

function stepRunner(input: MilestoneStepInput): MilestoneStepResult {
  const { campaign, markPrice, currentStop, trailingAtrMultiple, atr1h, trendReversed } = input;
  const dir = campaign.direction === 'LONG' ? 1 : -1;
  const stopHit = currentStop > 0 && (markPrice - currentStop) * dir <= 0;
  if (trendReversed) {
    return { campaign: { ...campaign, status: 'EXIT_PENDING' }, actions: [{ type: 'EXIT_ALL', reason: 'TREND_REVERSAL' }], targetRunnerQty: null };
  }
  if (stopHit) {
    return { campaign: { ...campaign, status: 'EXIT_PENDING' }, actions: [{ type: 'EXIT_ALL', reason: 'TRAILING_STOP' }], targetRunnerQty: null };
  }
  if (atr1h === null || !(atr1h > 0)) return { campaign, actions: [], targetRunnerQty: null };
  const rawTrail = markPrice - dir * trailingAtrMultiple * atr1h;
  const nextStop = roundStopPrice(campaign.symbol, rawTrail, campaign.direction === 'LONG' ? 'SELL' : 'BUY');
  const tightens = !(currentStop > 0) || (nextStop - currentStop) * dir > 0;
  return {
    campaign,
    actions: tightens ? [{ type: 'MOVE_STOP', stop: nextStop }] : [],
    targetRunnerQty: null,
  };
}

/** Pure step evaluator for the irreversible 10% net PnL milestone and closed-1h ATR runner management. */
export function evaluateMilestoneStep(input: MilestoneStepInput): MilestoneStepResult {
  if (!input.campaign.profitMilestoneReached && input.campaign.status === 'OPEN_INITIAL') {
    return stepMilestoneTrigger(input);
  }
  if (input.campaign.status === 'RUNNER_ACTIVE') return stepRunner(input);
  return { campaign: input.campaign, actions: [], targetRunnerQty: null };
}

/** Reconciles an executed partial exit fill against the target runner qty, staying pending until fully reached. */
export function reconcilePartialClose(
  campaign: CampaignRecord,
  targetRunnerQty: number,
  _executedQty: number,
  now = Date.now(),
): { campaign: CampaignRecord; remainingToClose: number } {
  const remaining = dec(campaign.remainingQty);
  const target = dec(targetRunnerQty);
  const diff = remaining.minus(target);
  if (diff.lte(dec('1e-12'))) {
    return { campaign: { ...campaign, status: 'RUNNER_ACTIVE', updatedAt: now }, remainingToClose: 0 };
  }
  return { campaign: { ...campaign, status: 'PARTIAL_EXIT_PENDING', updatedAt: now }, remainingToClose: diff.toNumber() };
}
