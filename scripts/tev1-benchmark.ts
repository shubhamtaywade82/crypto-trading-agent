#!/usr/bin/env node
/**
 * Tev1 decision-intelligence benchmark.
 *
 * Joins the Tev1 audit trail (data/tev1-decisions.jsonl) with the decision
 * journal (data/decisions.jsonl) to measure:
 *   - False approvals: gate=PASS but the trade lost (or was never executed)
 *   - Missed opportunities: gate=BLOCK but the trade would have won
 *   - Gate impact on net expectancy: would enabling the gate have helped?
 *
 * Run after collecting 30+ days of shadow data. The gate is refused in live
 * mode until this benchmark shows out-of-sample improvement.
 *
 * Usage:
 *   npx tsx scripts/tev1-benchmark.ts [--tev1 data/tev1-decisions.jsonl] [--decisions data/decisions.jsonl]
 */

import { readFileSync } from 'node:fs';

const TEV1_PATH = process.argv.includes('--tev1')
  ? process.argv[process.argv.indexOf('--tev1') + 1] ?? 'data/tev1-decisions.jsonl'
  : 'data/tev1-decisions.jsonl';

const DECISIONS_PATH = process.argv.includes('--decisions')
  ? process.argv[process.argv.indexOf('--decisions') + 1] ?? 'data/decisions.jsonl'
  : 'data/decisions.jsonl';

interface Tev1Audit {
  auditId: string;
  timestamp: number;
  decisionId: string;
  symbol: string;
  model: string;
  mode: string;
  latencyMs: number;
  error: string | null;
  verdict: {
    gate: 'PASS' | 'BLOCK';
    action: string;
    enforced: boolean;
    choice: string;
    confidence: number | null;
    reason: string;
  };
  evaluation: {
    ok: boolean;
    tradeDecision: string | null;
    primaryWeakness: string | null;
    mtfAlignment: number | null;
    invalidReasons: string[];
  };
}

interface DecisionRecord {
  decisionId: string;
  timestamp: number;
  symbol: string;
  strategy: string;
  status: string;
  rejectionReason: string | null;
  outcome?: { pnl: number; rMultiple: number; reason: string };
}

function loadJsonl<T>(path: string): T[] {
  const out: T[] = [];
  try {
    const lines = readFileSync(path, 'utf-8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try { out.push(JSON.parse(trimmed)); } catch { /* skip torn */ }
    }
  } catch (err) {
    console.error(`Cannot read ${path}: ${(err as Error).message}`);
    process.exit(1);
  }
  return out;
}

function pad(s: string, len: number): string {
  return s + ' '.repeat(Math.max(0, len - s.length));
}

function main() {
  const audits = loadJsonl<Tev1Audit>(TEV1_PATH);
  const decisions = loadJsonl<DecisionRecord>(DECISIONS_PATH);
  const decisionMap = new Map(decisions.map((d) => [d.decisionId, d]));

  if (audits.length === 0) {
    console.log('No Tev1 audit records found. Run TEV1_GATE=shadow first.');
    process.exit(0);
  }

  console.log(`Tev1 audit records: ${audits.length}`);
  console.log(`Decision journal records: ${decisions.length}\n`);

  // Join audits to decisions
  const joined: Array<{ audit: Tev1Audit; decision: DecisionRecord | undefined }> = audits.map((a) => ({
    audit: a,
    decision: decisionMap.get(a.decisionId),
  }));

  const withDecision = joined.filter((j) => j.decision !== undefined);
  const withoutDecision = joined.filter((j) => j.decision === undefined);

  console.log(`Joined to decisions: ${withDecision.length} / ${audits.length}`);
  if (withoutDecision.length > 0) {
    console.log(`  ${withoutDecision.length} audit(s) have no matching decision (decision may have been refused before reaching Tev1, or decisionId mismatch)\n`);
  }

  // Error breakdown
  const errors = audits.filter((a) => a.error !== null);
  console.log(`=== ERRORS ===`);
  console.log(`  Total errors: ${errors.length} / ${audits.length} (${(errors.length / audits.length * 100).toFixed(0)}%)`);
  const errorTypes = new Map<string, number>();
  for (const e of errors) {
    const key = e.error?.includes('404') ? 'model not found (404)' : e.error?.includes('timed out') ? 'timeout' : e.error?.includes('no response') ? 'no response' : (e.error ?? 'unknown');
    errorTypes.set(key, (errorTypes.get(key) ?? 0) + 1);
  }
  for (const [key, n] of errorTypes) {
    console.log(`    ${key}: ${n}`);
  }

  // Gate distribution
  const passCount = audits.filter((a) => a.verdict.gate === 'PASS').length;
  const blockCount = audits.filter((a) => a.verdict.gate === 'BLOCK').length;
  console.log(`\n=== GATE DISTRIBUTION ===`);
  console.log(`  PASS: ${passCount} (${(passCount / audits.length * 100).toFixed(0)}%)`);
  console.log(`  BLOCK: ${blockCount} (${(blockCount / audits.length * 100).toFixed(0)}%)`);

  // Choice distribution
  const choices = new Map<string, number>();
  for (const a of audits) {
    choices.set(a.verdict.choice, (choices.get(a.verdict.choice) ?? 0) + 1);
  }
  console.log(`\n=== CHOICE DISTRIBUTION ===`);
  for (const [choice, n] of choices) {
    console.log(`  ${choice}: ${n}`);
  }

  // Confusion matrix: gate decision vs. actual outcome
  const withOutcome = withDecision.filter((j) => j.decision!.outcome !== undefined);
  if (withOutcome.length === 0) {
    console.log('\n=== OUTCOME ANALYSIS ===');
    console.log('  No joined decisions have realized outcomes yet.');
    console.log('  Re-run this benchmark after positions have closed and outcomes are recorded.');
    return;
  }

  console.log(`\n=== OUTCOME ANALYSIS (${withOutcome.length} trades with realized outcomes) ===`);

  let falseApprovals = 0;
  let trueApprovals = 0;
  let falseBlocks = 0;
  let trueBlocks = 0;
  let passPnl = 0;
  let blockPnl = 0;

  for (const { audit, decision } of withOutcome) {
    const pnl = decision!.outcome!.pnl;
    const gate = audit.verdict.gate;
    if (gate === 'PASS') {
      if (pnl > 0) { trueApprovals++; } else { falseApprovals++; }
      passPnl += pnl;
    } else {
      if (pnl > 0) { falseBlocks++; } else { trueBlocks++; }
      blockPnl += pnl;
    }
  }

  console.log(`  Gate=PASS: ${trueApprovals} wins, ${falseApprovals} losses (net PnL: $${passPnl.toFixed(2)})`);
  console.log(`  Gate=BLOCK: ${falseBlocks} wins missed, ${trueBlocks} losses avoided (net PnL: $${blockPnl.toFixed(2)})`);

  // Gate impact simulation
  console.log('\n=== GATE IMPACT SIMULATION ===');
  console.log('  If TEV1_GATE=on (BLOCK verdicts refuse the candidate):');
  const baselinePnl = passPnl + blockPnl;
  const gatedPnl = passPnl; // only PASS trades execute
  const avoidedLosses = withOutcome.filter((j) => j.audit.verdict.gate === 'BLOCK' && (j.decision!.outcome!.pnl ?? 0) < 0)
    .reduce((sum, j) => sum + (j.decision!.outcome!.pnl ?? 0), 0);
  const missedWins = withOutcome.filter((j) => j.audit.verdict.gate === 'BLOCK' && (j.decision!.outcome!.pnl ?? 0) > 0)
    .reduce((sum, j) => sum + (j.decision!.outcome!.pnl ?? 0), 0);

  console.log(`  Baseline (gate off): all trades execute → $${baselinePnl.toFixed(2)}`);
  console.log(`  Gated (gate on): only PASS trades execute → $${gatedPnl.toFixed(2)}`);
  console.log(`  Avoided losses: $${Math.abs(avoidedLosses).toFixed(2)}`);
  console.log(`  Missed wins: $${missedWins.toFixed(2)}`);
  console.log(`  Net gate impact: $${(gatedPnl - baselinePnl).toFixed(2)}`);

  if (gatedPnl > baselinePnl) {
    console.log('  ✅ Gate would have IMPROVED net PnL — consider enabling after more data');
  } else {
    console.log('  ❌ Gate would have REDUCED net PnL — keep in shadow mode');
  }

  // Confidence calibration
  const withConf = withOutcome.filter((j) => j.audit.verdict.confidence !== null);
  if (withConf.length > 0) {
    console.log('\n=== CONFIDENCE CALIBRATION ===');
    console.log(`  Trades with confidence: ${withConf.length}`);
    const buckets = [
      { label: '<0.4', min: 0, max: 0.4 },
      { label: '0.4-0.6', min: 0.4, max: 0.6 },
      { label: '0.6-0.8', min: 0.6, max: 0.8 },
      { label: '0.8-1.0', min: 0.8, max: 1.0 },
    ];
    for (const b of buckets) {
      const subset = withConf.filter((j) => {
        const c = j.audit.verdict.confidence!;
        return c >= b.min && c < b.max;
      });
      if (subset.length === 0) continue;
      const wins = subset.filter((j) => (j.decision!.outcome!.pnl ?? 0) > 0).length;
      const avgConf = subset.reduce((sum, j) => sum + j.audit.verdict.confidence!, 0) / subset.length;
      const actualWinRate = wins / subset.length;
      console.log(`  ${b.label}: n=${subset.length} avg conf ${(avgConf * 100).toFixed(0)}% actual win ${(actualWinRate * 100).toFixed(0)}% ${Math.abs(avgConf - actualWinRate) > 0.15 ? '⚠️ miscalibrated' : '✅ calibrated'}`);
    }
  }

  console.log('\n=== RECOMMENDATION ===');
  if (withOutcome.length < 30) {
    console.log(`  Only ${withOutcome.length} trades with outcomes — need 30+ for reliable benchmark.`);
    console.log('  Keep TEV1_GATE=shadow and collect more data.');
  } else if (gatedPnl > baselinePnl) {
    console.log('  Gate shows positive impact. Consider TEV1_GATE=on in paper mode first.');
  } else {
    console.log('  Gate shows negative or neutral impact. Keep in shadow mode.');
    console.log('  The Tev1 model may need retraining or the policy thresholds need adjustment.');
  }
}

main();
