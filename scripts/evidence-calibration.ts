#!/usr/bin/env node
/**
 * Evidence-score calibration diagnostic.
 *
 * Checks whether the evidence score (0-100) is monotonically related to
 * expectancy. A well-calibrated score should show higher expectancy at higher
 * scores. Non-monotonic regions (e.g. mid-scores performing worse than low or
 * high) indicate the scoring weights need adjustment — or that the score is
 * not predictive at all.
 *
 * Usage:
 *   npx tsx scripts/evidence-calibration.ts [--decisions data/decisions.jsonl] [--min-bucket 5]
 */

import { readFileSync } from 'node:fs';

const DECISIONS_PATH = process.argv.includes('--decisions')
  ? process.argv[process.argv.indexOf('--decisions') + 1] ?? 'data/decisions.jsonl'
  : 'data/decisions.jsonl';

const MIN_BUCKET = process.argv.includes('--min-bucket')
  ? Number(process.argv[process.argv.indexOf('--min-bucket') + 1]) ?? 5
  : 5;

interface DecisionRecord {
  decisionId: string;
  timestamp: number;
  strategy: string;
  symbol: string;
  confidence: number;
  evidence: { score: number; factors: string[]; breakdown?: { regime: number; structure: number; liquidity: number; location: number; derivatives: number; execution: number } | null };
  status: string;
  outcome?: { pnl: number; rMultiple: number };
}

function loadDecisions(path: string): Map<string, DecisionRecord> {
  const records = new Map<string, DecisionRecord>();
  try {
    const lines = readFileSync(path, 'utf-8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed.decisionId === 'string') {
          records.set(parsed.decisionId, parsed);
        }
      } catch {
        // Skip torn lines
      }
    }
  } catch (err) {
    console.error(`Cannot read ${path}: ${(err as Error).message}`);
    process.exit(1);
  }
  return records;
}

interface Bucket {
  label: string;
  min: number;
  max: number;
  trades: number;
  wins: number;
  avgR: number;
  netPnl: number;
  expectancy: number;
}

function computeBucket(records: DecisionRecord[], label: string, min: number, max: number): Bucket | null {
  const subset = records.filter((r) => r.evidence.score >= min && r.evidence.score <= max);
  if (subset.length === 0) return null;
  const trades = subset.length;
  const wins = subset.filter((r) => (r.outcome?.pnl ?? 0) > 0).length;
  const avgR = subset.reduce((sum, r) => sum + (r.outcome?.rMultiple ?? 0), 0) / trades;
  const netPnl = subset.reduce((sum, r) => sum + (r.outcome?.pnl ?? 0), 0);
  return { label, min, max, trades, wins, avgR, netPnl, expectancy: netPnl / trades };
}

function pad(s: string, len: number): string {
  return s + ' '.repeat(Math.max(0, len - s.length));
}

function main() {
  const records = [...loadDecisions(DECISIONS_PATH).values()].filter((r) => r.outcome !== undefined);
  if (records.length === 0) {
    console.log('No completed decisions found.');
    process.exit(0);
  }

  const bucketDefs = [
    { label: '0-49', min: 0, max: 49 },
    { label: '50-64', min: 50, max: 64 },
    { label: '65-74', min: 65, max: 74 },
    { label: '75-84', min: 75, max: 84 },
    { label: '85-100', min: 85, max: 100 },
  ];

  const buckets: Bucket[] = [];
  for (const def of bucketDefs) {
    const b = computeBucket(records, def.label, def.min, def.max);
    if (b && b.trades >= MIN_BUCKET) buckets.push(b);
  }

  console.log('=== EVIDENCE-SCORE CALIBRATION DIAGNOSTIC ===');
  console.log(`  ${records.length} completed trades, ${buckets.length} buckets with >= ${MIN_BUCKET} trades\n`);

  console.log(
    pad('BUCKET', 12) +
    pad('TRADES', 8) +
    pad('WIN%', 8) +
    pad('AVG R', 9) +
    pad('NET PnL', 12) +
    pad('EXPECT/$', 11)
  );
  for (const b of buckets) {
    console.log(
      pad(b.label, 12) +
      pad(String(b.trades), 8) +
      pad((b.wins / b.trades * 100).toFixed(1), 8) +
      pad(b.avgR.toFixed(3), 9) +
      pad(b.netPnl.toFixed(2), 12) +
      pad(b.expectancy.toFixed(2), 11)
    );
  }

  // Monotonicity check: expectancy should increase with score
  console.log('\n=== MONOTONICITY CHECK ===');
  let nonMonotonic = false;
  for (let i = 1; i < buckets.length; i++) {
    const prev = buckets[i - 1];
    const curr = buckets[i];
    if (curr.expectancy < prev.expectancy) {
      console.log(`  ⚠️  NON-MONOTONIC: ${curr.label} (${curr.expectancy.toFixed(2)}) < ${prev.label} (${prev.expectancy.toFixed(2)})`);
      nonMonotonic = true;
    }
  }
  if (!nonMonotonic && buckets.length >= 2) {
    console.log('  ✅ Expectancy increases monotonically with evidence score (well-calibrated)');
  } else if (buckets.length < 2) {
    console.log('  ⚠️  Not enough buckets to assess monotonicity');
  }

  // Factor-level analysis: which evidence breakdown factors predict profitability?
  const withBreakdown = records.filter((r) => r.evidence.breakdown !== null);
  if (withBreakdown.length > 0) {
    console.log('\n=== FACTOR-LEVEL EXPECTANCY (regime, structure, liquidity, location, derivatives, execution) ===');
    const factors = ['regime', 'structure', 'liquidity', 'location', 'derivatives', 'execution'] as const;
    for (const factor of factors) {
      const scores = withBreakdown.map((r) => r.evidence.breakdown![factor]);
      const uniqueScores = [...new Set(scores)].sort((a, b) => a - b);
      if (uniqueScores.length < 2) continue;
      console.log(`\n  ${factor.toUpperCase()}:`);
      for (const score of uniqueScores) {
        const subset = withBreakdown.filter((r) => r.evidence.breakdown![factor] === score);
        if (subset.length < MIN_BUCKET) continue;
        const n = subset.length;
        const wins = subset.filter((r) => (r.outcome?.pnl ?? 0) > 0).length;
        const avgR = subset.reduce((sum, r) => sum + (r.outcome?.rMultiple ?? 0), 0) / n;
        const netPnl = subset.reduce((sum, r) => sum + (r.outcome?.pnl ?? 0), 0);
        console.log(`    ${String(score).padStart(3)}  n=${String(n).padStart(4)}  win ${(wins / n * 100).toFixed(0).padStart(3)}%  avg R ${avgR.toFixed(3).padStart(7)}  net $${netPnl.toFixed(2).padStart(8)}`);
      }
    }
  }

  console.log('\n=== RECOMMENDATION ===');
  if (nonMonotonic) {
    console.log('  The evidence score is NOT monotonically related to expectancy.');
    console.log('  Mid-range scores may be overvalued; do not use the score as a probability.');
    console.log('  Consider recalibrating weights using more data, or replacing the score with');
    console.log('  a per-regime/per-strategy expectancy lookup until the score is predictive.');
  } else if (buckets.length >= 2) {
    console.log('  The evidence score is monotonically related to expectancy (well-calibrated).');
  }
}

main();
