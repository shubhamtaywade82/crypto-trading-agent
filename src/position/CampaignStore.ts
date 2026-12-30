import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { CampaignRecord } from '../strategy/hybrid-trend/types.js';

interface CampaignFile {
  version: 1;
  campaigns: Record<string, CampaignRecord>;
}

/** Loads campaigns from disk; returns an empty map when the file is missing or unreadable. */
export function loadCampaigns(filePath: string): Record<string, CampaignRecord> {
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

/** Atomically writes campaigns to disk. Disk failure is non-fatal. */
export function flushCampaigns(filePath: string, campaigns: Record<string, CampaignRecord>): void {
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, campaigns } satisfies CampaignFile, null, 2), 'utf-8');
    renameSync(tmp, filePath);
  } catch {
    // Disk failure must not crash trading; live reconciliation rebuilds state on restart.
  }
}
