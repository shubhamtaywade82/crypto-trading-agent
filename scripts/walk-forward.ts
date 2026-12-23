#!/usr/bin/env node
/**
 * Walk-forward validation for entry parameters.
 *
 * Splits the available historical window into N chronological folds and runs the
 * full replay engine on each, reporting per-fold metrics. A strategy/parameter set
 * is considered robust only if it is consistently profitable across folds; a
 * single profitable fold amid losses indicates overfitting.
 *
 * Usage:
 *   npx tsx scripts/walk-forward.ts [--symbols BTCUSDT,ETHUSDT,SOLUSDT] [--days 120] [--folds 4] [--source api|archive] [--equity 1150]
 */

import { ReplayService } from '../src/backtesting/ReplayService.js';
import { loadValidatedKlines, type KlineSource } from '../src/backtesting/klineLoader.js';
import { resolveResearchWindow } from '../src/backtesting/researchRun.js';
import type { ReplayData } from '../src/backtesting/types.js';
import type { BacktestMetrics } from '../src/backtesting/BacktestMetrics.js';

const DEFAULT_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
const TIMEFRAMES = ['15m', '1h', '4h'] as const;

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] && !process.argv[index + 1]?.startsWith('--')
    ? process.argv[index + 1]!
    : fallback;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

async function loadMultiSeries(symbols: string[], fromMs: number, toMs: number, source: KlineSource): Promise<ReplayData> {
  const data: ReplayData = {};
  for (const sym of symbols) {
    data[sym] = {};
    for (const timeframe of TIMEFRAMES) {
      const loaded = await loadValidatedKlines({ symbol: sym, interval: timeframe, fromMs, toMs, source });
      (data[sym] as any)[timeframe] = loaded.candles;
    }
  }
  return data;
}

interface FoldResult {
  fold: number;
  fromIso: string;
  toIso: string;
  trades: number;
  winRate: number;
  expectancyR: number | null;
  netPnl: number;
  profitFactor: number | null;
  maxDrawdownPct: number;
  byStrategy: Record<string, { trades: number; expectancyR: number | null; netPnl: number }>;
}

async function runFold(symbols: string[], days: number, endDaysAgo: number, source: KlineSource, equity: number): Promise<FoldResult> {
  const runWindow = resolveResearchWindow({ days, endDaysAgo, source, nowMs: Date.now() });
  const { fromMs, toMs } = runWindow;
  const data = await loadMultiSeries(symbols, fromMs, toMs, source);

  const service = new ReplayService({
    config: {
      initialEquity: equity,
      warmupBars: 300,
      funding: { enabled: true, intervalHours: 8, rate: 0.0001 },
    },
  });

  const result = await service.run(data);
  const m = result.metrics;

  const byStrategy: Record<string, { trades: number; expectancyR: number | null; netPnl: number }> = {};
  for (const [key, s] of Object.entries(m.byStrategy)) {
    byStrategy[key] = { trades: s.trades, expectancyR: s.expectancyR, netPnl: s.netPnl };
  }

  return {
    fold: 0,
    fromIso: runWindow.fromIso,
    toIso: runWindow.toIso,
    trades: m.totalTrades,
    winRate: m.winRatePct,
    expectancyR: m.expectancyR,
    netPnl: m.netPnl,
    profitFactor: m.profitFactor,
    maxDrawdownPct: m.maxDrawdownPct,
    byStrategy,
  };
}

async function main() {
  const symbols = arg('symbols', '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  const resolvedSymbols = symbols.length > 0 ? symbols : DEFAULT_SYMBOLS;
  const totalDays = Number(arg('days', '120'));
  const folds = Number(arg('folds', '4'));
  const source = arg('source', 'api') as KlineSource;
  const equity = Number(arg('equity', '1150'));

  if (!['api', 'archive'].includes(source)) throw new Error('--source must be api or archive');

  const foldDays = Math.floor(totalDays / folds);
  if (foldDays < 7) throw new Error(`Each fold must be at least 7 days; ${totalDays} days / ${folds} folds = ${foldDays} days per fold`);

  console.log(`Walk-forward: ${resolvedSymbols.join(', ')} over ${totalDays} days in ${folds} folds of ${foldDays} days each (${source})\n`);

  const foldResults: FoldResult[] = [];

  for (let i = 0; i < folds; i++) {
    // Fold 0 is the oldest (furthest in the past), fold N-1 is the most recent
    const endDaysAgo = (folds - 1 - i) * foldDays;
    console.log(`--- Fold ${i + 1}/${folds}: endDaysAgo=${endDaysAgo} ---`);
    try {
      const result = await runFold(resolvedSymbols, foldDays, endDaysAgo, source, equity);
      result.fold = i + 1;
      foldResults.push(result);
      console.log(`  Trades: ${result.trades}  Win%: ${result.winRate}  E[R]: ${result.expectancyR?.toFixed(2) ?? '—'}  Net PnL: ${result.netPnl.toFixed(2)}  PF: ${result.profitFactor ?? '—'}  MaxDD: ${result.maxDrawdownPct}%\n`);
    } catch (err) {
      console.error(`  Fold ${i + 1} failed: ${(err as Error).message}\n`);
    }
  }

  // Summary table
  console.log('\n=== WALK-FORWARD SUMMARY ===');
  console.log('  Fold'.padEnd(8) + 'Trades'.padEnd(8) + 'Win%'.padEnd(7) + 'E[R]'.padEnd(9) + 'Net PnL'.padEnd(12) + 'PF'.padEnd(8) + 'MaxDD%');
  for (const r of foldResults) {
    console.log(
      `  ${String(r.fold).padEnd(6)}` +
      `${String(r.trades).padEnd(8)}` +
      `${String(r.winRate).padEnd(7)}` +
      `${(r.expectancyR?.toFixed(2) ?? '—').padEnd(9)}` +
      `${r.netPnl.toFixed(2).padEnd(12)}` +
      `${(r.profitFactor?.toFixed(2) ?? '—').padEnd(8)}` +
      `${r.maxDrawdownPct}`
    );
  }

  // Stability assessment
  const profitableFolds = foldResults.filter((r) => (r.expectancyR ?? 0) > 0).length;
  const totalFolds = foldResults.length;
  console.log(`\n  Profitable folds: ${profitableFolds}/${totalFolds}`);
  if (profitableFolds === totalFolds) {
    console.log('  ✅ All folds profitable — parameters appear stable');
  } else if (profitableFolds >= Math.ceil(totalFolds / 2)) {
    console.log('  ⚠️  Mixed results — some folds profitable, parameters may be overfit');
  } else {
    console.log('  ❌ Most folds unprofitable — parameters likely overfit or strategy has no edge');
  }

  // Per-strategy stability
  const allStrategies = new Set<string>();
  for (const r of foldResults) for (const s of Object.keys(r.byStrategy)) allStrategies.add(s);

  console.log('\n=== PER-STRATEGY STABILITY ===');
  for (const strat of [...allStrategies].sort()) {
    const stratFolds = foldResults.map((r) => r.byStrategy[strat]);
    const profitable = stratFolds.filter((s) => s && (s.expectancyR ?? 0) > 0).length;
    const totalTrades = stratFolds.reduce((sum, s) => sum + (s?.trades ?? 0), 0);
    const avgExp = stratFolds.filter((s) => s?.expectancyR !== null).map((s) => s!.expectancyR!);
    const meanExp = avgExp.length > 0 ? avgExp.reduce((a, b) => a + b, 0) / avgExp.length : null;
    console.log(
      `  ${strat.padEnd(22)} profitable ${profitable}/${totalFolds}  trades ${String(totalTrades).padEnd(6)}  avg E[R] ${(meanExp?.toFixed(2) ?? '—')}`
    );
  }
}

main().catch((err) => {
  console.error(`Walk-forward failed: ${(err as Error).message}`);
  process.exit(1);
});
