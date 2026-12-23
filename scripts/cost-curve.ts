#!/usr/bin/env node
/**
 * Cost-curve sensitivity analysis.
 *
 * Runs the full replay engine at several cost multipliers (0.5x to 3x the base
 * fees/spread/slippage) to find which setups are robust to execution-cost
 * changes. A setup that is profitable only at 0.5x costs is fragile; one that
 * stays profitable at 3x is robust.
 *
 * Usage:
 *   npx tsx scripts/cost-curve.ts [--symbols BTCUSDT,ETHUSDT,SOLUSDT] [--days 30] [--source api|archive] [--equity 1150]
 */

import { ReplayService } from '../src/backtesting/ReplayService.js';
import { loadValidatedKlines, type KlineSource } from '../src/backtesting/klineLoader.js';
import { resolveResearchWindow } from '../src/backtesting/researchRun.js';
import type { ReplayData } from '../src/backtesting/types.js';
import type { BacktestMetrics } from '../src/backtesting/BacktestMetrics.js';

const DEFAULT_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
const TIMEFRAMES = ['15m', '1h', '4h'] as const;
const MULTIPLIERS = [0.5, 1.0, 1.5, 2.0, 3.0];

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] && !process.argv[index + 1]?.startsWith('--')
    ? process.argv[index + 1]!
    : fallback;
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

interface CostResult {
  multiplier: number;
  takerFeeBps: number;
  spreadBps: number;
  slippageBps: number;
  trades: number;
  winRate: number;
  expectancyR: number | null;
  netPnl: number;
  profitFactor: number | null;
  maxDrawdownPct: number;
  byStrategy: Record<string, { trades: number; expectancyR: number | null; netPnl: number }>;
}

async function runAtCost(symbols: string[], data: ReplayData, multiplier: number, equity: number): Promise<CostResult> {
  const baseCosts = { takerFeeBps: 4, spreadBps: 2, slippageBps: 3 };
  const costs = {
    takerFeeBps: Math.round(baseCosts.takerFeeBps * multiplier),
    spreadBps: Math.round(baseCosts.spreadBps * multiplier),
    slippageBps: Math.round(baseCosts.slippageBps * multiplier),
  };

  const service = new ReplayService({
    config: {
      initialEquity: equity,
      warmupBars: 300,
      costs,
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
    multiplier,
    takerFeeBps: costs.takerFeeBps,
    spreadBps: costs.spreadBps,
    slippageBps: costs.slippageBps,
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
  const days = Number(arg('days', '30'));
  const source = arg('source', 'api') as KlineSource;
  const equity = Number(arg('equity', '1150'));

  if (!['api', 'archive'].includes(source)) throw new Error('--source must be api or archive');

  const runWindow = resolveResearchWindow({ days, endDaysAgo: 0, source, nowMs: Date.now() });
  console.log(`Cost-curve: ${resolvedSymbols.join(', ')} over ${runWindow.fromIso} -> ${runWindow.toIso} (${days} days, ${source})\n`);

  const data = await loadMultiSeries(resolvedSymbols, runWindow.fromMs, runWindow.toMs, source);

  const results: CostResult[] = [];
  for (const mult of MULTIPLIERS) {
    console.log(`--- ${mult}x costs (fee ${Math.round(4 * mult)}bps, spread ${Math.round(2 * mult)}bps, slip ${Math.round(3 * mult)}bps) ---`);
    const result = await runAtCost(resolvedSymbols, data, mult, equity);
    results.push(result);
    console.log(`  Trades: ${result.trades}  Win%: ${result.winRate}  E[R]: ${result.expectancyR?.toFixed(2) ?? '—'}  Net PnL: ${result.netPnl.toFixed(2)}  PF: ${result.profitFactor ?? '—'}  MaxDD: ${result.maxDrawdownPct}%\n`);
  }

  // Summary table
  console.log('=== COST-CURVE SUMMARY ===');
  console.log('  Mult'.padEnd(8) + 'Fee'.padEnd(6) + 'Sprd'.padEnd(6) + 'Slip'.padEnd(6) + 'Trades'.padEnd(8) + 'Win%'.padEnd(7) + 'E[R]'.padEnd(9) + 'Net PnL'.padEnd(12) + 'PF');
  for (const r of results) {
    console.log(
      `  ${r.multiplier.toFixed(1).padEnd(6)}` +
      `${String(r.takerFeeBps).padEnd(6)}` +
      `${String(r.spreadBps).padEnd(6)}` +
      `${String(r.slippageBps).padEnd(6)}` +
      `${String(r.trades).padEnd(8)}` +
      `${String(r.winRate).padEnd(7)}` +
      `${(r.expectancyR?.toFixed(2) ?? '—').padEnd(9)}` +
      `${r.netPnl.toFixed(2).padEnd(12)}` +
      `${r.profitFactor?.toFixed(2) ?? '—'}`
    );
  }

  // Robustness assessment
  const profitableAtBase = results.find((r) => r.multiplier === 1.0)?.expectancyR ?? 0;
  const profitableAt3x = results.find((r) => r.multiplier === 3.0)?.expectancyR ?? 0;
  console.log(`\n  Base (1.0x) E[R]: ${profitableAtBase.toFixed(2)}`);
  console.log(`  3.0x E[R]: ${profitableAt3x.toFixed(2)}`);
  if (profitableAt3x > 0) {
    console.log('  ✅ Robust: profitable even at 3x costs');
  } else if (profitableAtBase > 0) {
    console.log('  ⚠️  Fragile: profitable at base costs but not at 3x — execution-sensitive');
  } else {
    console.log('  ❌ Not profitable at any cost level');
  }

  // Per-strategy cost sensitivity
  const allStrategies = new Set<string>();
  for (const r of results) for (const s of Object.keys(r.byStrategy)) allStrategies.add(s);

  console.log('\n=== PER-STRATEGY COST SENSITIVITY ===');
  for (const strat of [...allStrategies].sort()) {
    const stratResults = results.map((r) => r.byStrategy[strat]);
    const baseExp = stratResults.find((_, i) => results[i].multiplier === 1.0)?.expectancyR;
    const highExp = stratResults.find((_, i) => results[i].multiplier === 3.0)?.expectancyR;
    const baseTrades = stratResults.find((_, i) => results[i].multiplier === 1.0)?.trades ?? 0;
    console.log(
      `  ${strat.padEnd(22)} base E[R] ${(baseExp?.toFixed(2) ?? '—').padEnd(8)}  3x E[R] ${(highExp?.toFixed(2) ?? '—').padEnd(8)}  trades ${baseTrades}  ${highExp !== null && highExp > 0 ? '✅ robust' : baseExp !== null && baseExp > 0 ? '⚠️ fragile' : '❌ losing'}`
    );
  }
}

main().catch((err) => {
  console.error(`Cost-curve failed: ${(err as Error).message}`);
  process.exit(1);
});
