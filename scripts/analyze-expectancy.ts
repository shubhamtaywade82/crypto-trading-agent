#!/usr/bin/env node
/**
 * Analyze per-agent expectancy from the decision journal.
 *
 * Reads data/decisions.jsonl, folds records by decisionId (last-write-wins),
 * filters to completed decisions (those with an outcome), and computes per
 * strategy/agent: trades, win rate, avg R, profit factor, gross PnL, and
 * expectancy per trade.
 *
 * Usage:
 *   npx tsx scripts/analyze-expectancy.ts [--decisions data/decisions.jsonl] [--min-trades 5]
 */

import { readFileSync } from 'node:fs';

const DECISIONS_PATH = process.argv.includes('--decisions')
  ? process.argv[process.argv.indexOf('--decisions') + 1] ?? 'data/decisions.jsonl'
  : 'data/decisions.jsonl';

const MIN_TRADES = process.argv.includes('--min-trades')
  ? Number(process.argv[process.argv.indexOf('--min-trades') + 1]) ?? 5
  : 5;

interface DecisionRecord {
  decisionId: string;
  timestamp: number;
  symbol: string;
  strategy: string;
  signalType: string;
  side: string | null;
  confidence: number;
  evidence: { score: number; factors: string[]; breakdown?: Record<string, number> | null };
  entry: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  notionalUsdt: number | null;
  riskDecision: { approved: boolean; size: number; leverage: number; reason: string };
  status: string;
  rejectionReason: string | null;
  outcome?: {
    closedAt: number;
    exit: number;
    qty: number;
    pnl: number;
    rMultiple: number;
    reason: string;
  };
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

function computeStats(trades: DecisionRecord[]) {
  const n = trades.length;
  const wins = trades.filter((t) => (t.outcome?.pnl ?? 0) > 0).length;
  const losses = trades.filter((t) => (t.outcome?.pnl ?? 0) < 0).length;
  const breakeven = trades.filter((t) => (t.outcome?.pnl ?? 0) === 0).length;
  const grossPnL = trades.reduce((sum, t) => sum + (t.outcome?.pnl ?? 0), 0);
  const grossWins = trades
    .filter((t) => (t.outcome?.pnl ?? 0) > 0)
    .reduce((sum, t) => sum + (t.outcome?.pnl ?? 0), 0);
  const grossLosses = trades
    .filter((t) => (t.outcome?.pnl ?? 0) < 0)
    .reduce((sum, t) => sum + (t.outcome?.pnl ?? 0), 0);
  const avgR = trades.reduce((sum, t) => sum + (t.outcome?.rMultiple ?? 0), 0) / n;
  const winRate = wins / n;
  const profitFactor = grossLosses === 0 ? grossWins > 0 ? Infinity : 0 : grossWins / Math.abs(grossLosses);
  const expectancy = grossPnL / n;

  return { n, wins, losses, breakeven, grossPnL, grossWins, grossLosses, avgR, winRate, profitFactor, expectancy };
}

function pad(s: string, len: number): string {
  return s + ' '.repeat(Math.max(0, len - s.length));
}

function regimeOf(r: DecisionRecord): string {
  return (r as any).context?.regime ?? 'UNKNOWN';
}

function byRegime(trades: DecisionRecord[], minTrades: number) {
  const byReg = new Map<string, DecisionRecord[]>();
  for (const t of trades) {
    const key = regimeOf(t);
    const arr = byReg.get(key) ?? [];
    arr.push(t);
    byReg.set(key, arr);
  }

  const rows: Array<{ regime: string; stats: ReturnType<typeof computeStats> }> = [];
  for (const [regime, list] of byReg) {
    if (list.length >= minTrades) {
      rows.push({ regime, stats: computeStats(list) });
    }
  }
  rows.sort((a, b) => b.stats.expectancy - a.stats.expectancy);

  console.log(
    pad('REGIME', 16) +
    pad('TRADES', 8) +
    pad('WIN%', 8) +
    pad('AVG R', 9) +
    pad('PF', 8) +
    pad('GROSS PnL', 12) +
    pad('EXPECT/$', 11)
  );
  for (const row of rows) {
    const { stats } = row;
    console.log(
      pad(row.regime, 16) +
      pad(String(stats.n), 8) +
      pad((stats.winRate * 100).toFixed(1), 8) +
      pad(stats.avgR.toFixed(3), 9) +
      pad(stats.profitFactor === Infinity ? '∞' : stats.profitFactor.toFixed(2), 8) +
      pad(stats.grossPnL.toFixed(2), 12) +
      pad(stats.expectancy.toFixed(2), 11)
    );
  }
  if (rows.length === 0) {
    console.log(`(no regimes with >= ${minTrades} completed trades)`);
  }
}

function byEvidenceBucket(trades: DecisionRecord[]) {
  const buckets = [
    { label: '0-49', min: 0, max: 49 },
    { label: '50-64', min: 50, max: 64 },
    { label: '65-74', min: 65, max: 74 },
    { label: '75-84', min: 75, max: 84 },
    { label: '85-100', min: 85, max: 100 },
  ];

  console.log(
    pad('EVIDENCE', 12) +
    pad('TRADES', 8) +
    pad('WIN%', 8) +
    pad('AVG R', 9) +
    pad('PF', 8) +
    pad('GROSS PnL', 12) +
    pad('EXPECT/$', 11)
  );
  for (const bucket of buckets) {
    const subset = trades.filter((t) => {
      const score = t.evidence?.score ?? 0;
      return score >= bucket.min && score <= bucket.max;
    });
    if (subset.length === 0) continue;
    const stats = computeStats(subset);
    console.log(
      pad(bucket.label, 12) +
      pad(String(stats.n), 8) +
      pad((stats.winRate * 100).toFixed(1), 8) +
      pad(stats.avgR.toFixed(3), 9) +
      pad(stats.profitFactor === Infinity ? '∞' : stats.profitFactor.toFixed(2), 8) +
      pad(stats.grossPnL.toFixed(2), 12) +
      pad(stats.expectancy.toFixed(2), 11)
    );
  }
}

function byStrategyRegime(trades: DecisionRecord[], minTrades: number) {
  const byStratReg = new Map<string, DecisionRecord[]>();
  for (const t of trades) {
    const key = `${t.strategy} | ${regimeOf(t)}`;
    const arr = byStratReg.get(key) ?? [];
    arr.push(t);
    byStratReg.set(key, arr);
  }

  const rows: Array<{ key: string; stats: ReturnType<typeof computeStats> }> = [];
  for (const [key, list] of byStratReg) {
    if (list.length >= minTrades) {
      rows.push({ key, stats: computeStats(list) });
    }
  }
  rows.sort((a, b) => b.stats.expectancy - a.stats.expectancy);

  console.log(
    pad('STRATEGY | REGIME', 36) +
    pad('TRADES', 8) +
    pad('WIN%', 8) +
    pad('AVG R', 9) +
    pad('PF', 8) +
    pad('GROSS PnL', 12) +
    pad('EXPECT/$', 11)
  );
  for (const row of rows) {
    const { stats } = row;
    console.log(
      pad(row.key, 36) +
      pad(String(stats.n), 8) +
      pad((stats.winRate * 100).toFixed(1), 8) +
      pad(stats.avgR.toFixed(3), 9) +
      pad(stats.profitFactor === Infinity ? '∞' : stats.profitFactor.toFixed(2), 8) +
      pad(stats.grossPnL.toFixed(2), 12) +
      pad(stats.expectancy.toFixed(2), 11)
    );
  }
  if (rows.length === 0) {
    console.log(`(no strategy x regime combos with >= ${minTrades} completed trades)`);
  }
}

function main() {
  const records = loadDecisions(DECISIONS_PATH);
  const completed = [...records.values()].filter((r) => r.outcome !== undefined);

  if (completed.length === 0) {
    console.log('No completed decisions found in the journal.');
    process.exit(0);
  }

  // Group by strategy
  byStrategy(completed, MIN_TRADES);

  // Group by symbol
  console.log('\n=== PER SYMBOL ===\n');
  bySymbol(completed, MIN_TRADES);

  // Group by regime (from context.regime)
  console.log('\n=== PER REGIME (entry condition) ===\n');
  byRegime(completed, MIN_TRADES);

  // Group by evidence score bucket
  console.log('\n=== PER EVIDENCE SCORE BUCKET ===\n');
  byEvidenceBucket(completed);

  // Group by strategy x regime
  console.log('\n=== PER STRATEGY x REGIME ===\n');
  byStrategyRegime(completed, MIN_TRADES);

  // Overall
  const overall = computeStats(completed);
  console.log('=== OVERALL ===');
  console.log(`  Trades: ${overall.n}  Wins: ${overall.wins}  Losses: ${overall.losses}  BE: ${overall.breakeven}`);
  console.log(`  Win rate: ${(overall.winRate * 100).toFixed(1)}%  Avg R: ${overall.avgR.toFixed(3)}  Profit factor: ${overall.profitFactor === Infinity ? '∞' : overall.profitFactor.toFixed(2)}`);
  console.log(`  Gross PnL: $${overall.grossPnL.toFixed(2)}  Expectancy/trade: $${overall.expectancy.toFixed(2)}`);
}

function byStrategy(trades: DecisionRecord[], minTrades: number) {
  const byStrat = new Map<string, DecisionRecord[]>();
  for (const t of trades) {
    const arr = byStrat.get(t.strategy) ?? [];
    arr.push(t);
    byStrat.set(t.strategy, arr);
  }

  const rows: Array<{ strategy: string; stats: ReturnType<typeof computeStats> }> = [];
  for (const [strategy, list] of byStrat) {
    if (list.length >= minTrades) {
      rows.push({ strategy, stats: computeStats(list) });
    }
  }
  rows.sort((a, b) => b.stats.expectancy - a.stats.expectancy);

  console.log('=== PER STRATEGY (min trades: ' + minTrades + ') ===');
  console.log(
    pad('STRATEGY', 26) +
    pad('TRADES', 8) +
    pad('WIN%', 8) +
    pad('AVG R', 9) +
    pad('PF', 8) +
    pad('GROSS PnL', 12) +
    pad('EXPECT/$', 11)
  );
  for (const row of rows) {
    const { stats } = row;
    console.log(
      pad(row.strategy, 26) +
      pad(String(stats.n), 8) +
      pad((stats.winRate * 100).toFixed(1), 8) +
      pad(stats.avgR.toFixed(3), 9) +
      pad(stats.profitFactor === Infinity ? '∞' : stats.profitFactor.toFixed(2), 8) +
      pad(stats.grossPnL.toFixed(2), 12) +
      pad(stats.expectancy.toFixed(2), 11)
    );
  }
  if (rows.length === 0) {
    console.log(`(no strategies with >= ${minTrades} completed trades)`);
  }
}

function bySymbol(trades: DecisionRecord[], minTrades: number) {
  const bySym = new Map<string, DecisionRecord[]>();
  for (const t of trades) {
    const arr = bySym.get(t.symbol) ?? [];
    arr.push(t);
    bySym.set(t.symbol, arr);
  }

  const rows: Array<{ symbol: string; stats: ReturnType<typeof computeStats> }> = [];
  for (const [symbol, list] of bySym) {
    if (list.length >= minTrades) {
      rows.push({ symbol, stats: computeStats(list) });
    }
  }
  rows.sort((a, b) => b.stats.expectancy - a.stats.expectancy);

  console.log(
    pad('SYMBOL', 12) +
    pad('TRADES', 8) +
    pad('WIN%', 8) +
    pad('AVG R', 9) +
    pad('PF', 8) +
    pad('GROSS PnL', 12) +
    pad('EXPECT/$', 11)
  );
  for (const row of rows) {
    const { stats } = row;
    console.log(
      pad(row.symbol, 12) +
      pad(String(stats.n), 8) +
      pad((stats.winRate * 100).toFixed(1), 8) +
      pad(stats.avgR.toFixed(3), 9) +
      pad(stats.profitFactor === Infinity ? '∞' : stats.profitFactor.toFixed(2), 8) +
      pad(stats.grossPnL.toFixed(2), 12) +
      pad(stats.expectancy.toFixed(2), 11)
    );
  }
}

main();
