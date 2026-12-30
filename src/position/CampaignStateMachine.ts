import type { CampaignRecord, CampaignStatus } from '../strategy/hybrid-trend/types.js';

/** Valid state transitions for the campaign lifecycle. */
export const ALLOWED_TRANSITIONS: Record<CampaignStatus, readonly CampaignStatus[]> = {
  SCANNING: ['REGIME_VALIDATED', 'CANCELLED'],
  REGIME_VALIDATED: ['ENTRY_PENDING', 'SCANNING', 'CANCELLED'],
  ENTRY_PENDING: ['OPEN_INITIAL', 'CANCELLED'],
  OPEN_INITIAL: ['ADDITION_PENDING', 'PROFIT_MILESTONE', 'EXIT_PENDING'],
  ADDITION_PENDING: ['OPEN_INITIAL', 'EXIT_PENDING'],
  PROFIT_MILESTONE: ['PARTIAL_EXIT_PENDING', 'EXIT_PENDING'],
  PARTIAL_EXIT_PENDING: ['RUNNER_ACTIVE', 'EXIT_PENDING'],
  RUNNER_ACTIVE: ['EXIT_PENDING'],
  EXIT_PENDING: ['CLOSED'],
  CLOSED: [],
  CANCELLED: [],
};

/** Returns true when the transition from `from` to `to` is valid. */
export function canTransition(from: CampaignStatus, to: CampaignStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/** Validates a transition and throws if invalid. */
export function validateTransition(campaignId: string, from: CampaignStatus, to: CampaignStatus): void {
  if (!canTransition(from, to)) {
    throw new Error(`Invalid campaign transition ${from} -> ${to} for ${campaignId}`);
  }
}
