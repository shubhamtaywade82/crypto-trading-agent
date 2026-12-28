import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dec } from '../risk/primitives.js';
import { countAdditions } from '../strategy/hybrid-trend/AdditionEvaluator.js';
import { applyFill, applyFunding } from './CampaignAccounting.js';
import type {
  AdditionMode,
  CampaignFill,
  CampaignFundingEvent,
  CampaignRecord,
  CampaignStatus,
} from '../strategy/hybrid-trend/types.js';

interface CampaignFile {
  version: 1;
  campaigns: Record<string, CampaignRecord>;
}

const ALLOWED_TRANSITIONS: Record<CampaignStatus, readonly CampaignStatus[]> = {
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

function loadCampaigns(filePath: string): Record<string, CampaignRecord> {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as Partial<CampaignFile>;
    if (parsed.version === 1 && parsed.campaigns && typeof parsed.campaigns === 'object') {
      return parsed.campaigns;
    }
  } catch {
    // Missing or unreadable store starts empty; live reconciliation rebuilds active state.
  }
  return {};
}

/** Deterministic campaign lifecycle manager with atomic JSON persistence. */
export class CampaignManager {
  private readonly campaigns: Record<string, CampaignRecord>;

  constructor(private readonly filePath = path.resolve('data/hybrid-campaigns.json')) {
    this.campaigns = loadCampaigns(filePath);
  }

  get(campaignId: string): CampaignRecord | undefined {
    return this.campaigns[campaignId];
  }

  activeBySymbol(symbol: string): CampaignRecord | undefined {
    const upper = symbol.toUpperCase();
    return Object.values(this.campaigns).find((c) => c.symbol === upper && c.status !== 'CLOSED' && c.status !== 'CANCELLED');
  }

  all(): CampaignRecord[] {
    return Object.values(this.campaigns);
  }

  save(campaign: CampaignRecord): CampaignRecord {
    this.campaigns[campaign.campaignId] = campaign;
    this.flush();
    return campaign;
  }

  transition(campaignId: string, next: CampaignStatus, now = Date.now()): CampaignRecord {
    const current = this.require(campaignId);
    if (!ALLOWED_TRANSITIONS[current.status].includes(next)) {
      throw new Error(`Invalid campaign transition ${current.status} -> ${next} for ${campaignId}`);
    }
    if (next === 'CLOSED' && dec(current.remainingQty).gt(0)) {
      throw new Error(`Cannot close campaign ${campaignId} while remainingQty is ${current.remainingQty}`);
    }
    return this.save({
      ...current,
      status: next,
      updatedAt: now,
      closedAt: next === 'CLOSED' || next === 'CANCELLED' ? now : current.closedAt,
    });
  }

  beginAddition(campaignId: string, mode: AdditionMode, maxAdditions = 2, now = Date.now()): CampaignRecord {
    const current = this.require(campaignId);
    if (current.status !== 'OPEN_INITIAL') {
      throw new Error(`Cannot begin addition in state ${current.status} for ${campaignId}`);
    }
    if (current.profitMilestoneReached) {
      throw new Error(`Cannot add after profit milestone for ${campaignId}`);
    }
    if (countAdditions(current) >= maxAdditions) {
      throw new Error(`Max additions (${maxAdditions}) reached for ${campaignId}`);
    }
    if (current.lockedAdditionMode !== null && current.lockedAdditionMode !== mode) {
      throw new Error(`Addition mode locked to ${current.lockedAdditionMode}; cannot switch to ${mode}`);
    }
    if (current.additionPolicy === 'AVERAGING_ONLY' && mode !== 'AVERAGING') throw new Error('Policy restricts to AVERAGING');
    if (current.additionPolicy === 'PYRAMIDING_ONLY' && mode !== 'PYRAMIDING') throw new Error('Policy restricts to PYRAMIDING');
    return this.save({ ...current, status: 'ADDITION_PENDING', lockedAdditionMode: mode, updatedAt: now });
  }

  recordFill(campaignId: string, fill: CampaignFill): CampaignRecord {
    const updated = applyFill(this.require(campaignId), fill);
    const status = this.statusAfterFill(updated, fill.kind);
    return this.save({ ...updated, status });
  }

  recordFunding(campaignId: string, event: CampaignFundingEvent): CampaignRecord {
    return this.save(applyFunding(this.require(campaignId), event));
  }

  markProfitMilestone(campaignId: string, now = Date.now()): CampaignRecord {
    const current = this.require(campaignId);
    if (current.profitMilestoneReached) return current;
    if (current.status !== 'OPEN_INITIAL') {
      throw new Error(`Cannot mark profit milestone in state ${current.status} for ${campaignId}`);
    }
    return this.save({ ...current, status: 'PROFIT_MILESTONE', profitMilestoneReached: true, updatedAt: now });
  }

  flush(): void {
    try {
      mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 1, campaigns: this.campaigns } satisfies CampaignFile, null, 2), 'utf-8');
      renameSync(tmp, this.filePath);
    } catch {
      // Disk failure must not crash trading; live reconciliation rebuilds state on restart.
    }
  }

  private statusAfterFill(campaign: CampaignRecord, kind: CampaignFill['kind']): CampaignStatus {
    if (kind === 'ENTRY' && campaign.status === 'ENTRY_PENDING') return 'OPEN_INITIAL';
    if (kind === 'ADDITION' && campaign.status === 'ADDITION_PENDING') return 'OPEN_INITIAL';
    return campaign.status;
  }

  private require(campaignId: string): CampaignRecord {
    const found = this.campaigns[campaignId];
    if (!found) throw new Error(`Unknown campaign ${campaignId}`);
    return found;
  }
}
