import { createHash } from 'node:crypto';
import path from 'node:path';
import { ReplayService } from '../src/backtesting/ReplayService.js';
import { loadFunding, loadMetrics, type MetricsPoint } from '../src/backtesting/archiveDerivatives.js';
import { loadValidatedKlines, type KlineSource } from '../src/backtesting/klineLoader.js';
import { buildRunId, readCodeState, resolveResearchWindow, writeRunManifest } from '../src/backtesting/researchRun.js';
import type { HybridExperiment, ReplayData } from '../src/backtesting/types.js';
import type { NativeTimeframe } from '../src/market/MarketDataTypes.js';
import { orderSymbolsByPriority } from '../src/strategy/hybrid-trend/HybridTrendConfig.js';

const TIMEFRAMES: NativeTimeframe[] = ['15m', '1h', '4h'];
const PRIORITY_SYMBOLS = ['ETHUSDT', 'SOLUSDT'] as const;
const DEFAULT_EXPERIMENTS: HybridExperiment[] = ['E1', 'E2', 'E3', 'E4', 'E5'];

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] && !process.argv[index + 1]?.startsWith('--')
    ? process.argv[index + 1]!
    : fallback;
}

function splitChronological(data: ReplayData): { train: ReplayData; val: ReplayData; holdout: ReplayData } {
  const train: ReplayData = {};
  const val: ReplayData = {};
  const holdout: ReplayData = {};
  for (const [symbol, frames] of Object.entries(data)) {
    const c15 = frames['15m'] ?? [];
    const tEnd = Math.floor(c15.length * 0.6);
    const vEnd = Math.floor(c15.length * 0.8);
    const cutTimeT = c15[tEnd]?.openTime ?? 0;
    const cutTimeV = c15[vEnd]?.openTime ?? 0;
    train[symbol] = {};
    val[symbol] = {};
    holdout[symbol] = {};
    for (const tf of TIMEFRAMES) {
      const series = frames[tf] ?? [];
      train[symbol][tf] = series.filter((c) => c.openTime < cutTimeT);
      val[symbol][tf] = series.filter((c) => c.openTime >= cutTimeT && c.openTime < cutTimeV);
      holdout[symbol][tf] = series.filter((c) => c.openTime >= cutTimeV);
    }
  }
  return { train, val, holdout };
}

function hashJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

async function main(): Promise<void> {
  const requestedSymbols = arg('symbols', 'ETHUSDT,SOLUSDT').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  const symbols = orderSymbolsByPriority(requestedSymbols, PRIORITY_SYMBOLS);
  const days = Number(arg('days', '90'));
  const equity = Number(arg('equity', '10000'));
  const source = arg('source', 'archive') as KlineSource;
  const experiments = arg('experiments', DEFAULT_EXPERIMENTS.join(',')).split(',').map((e) => e.trim().toUpperCase()) as HybridExperiment[];

  const nowMs = Date.now();
  const window = resolveResearchWindow({ days, endDaysAgo: 0, source, nowMs });
  const data: ReplayData = {};
  const derivatives: Record<string, MetricsPoint[]> = {};
  const fundingSeries: Record<string, Array<{ time: number; rate: number }>> = {};

  for (const symbol of symbols) {
    data[symbol] = {};
    for (const tf of TIMEFRAMES) {
      const loaded = await loadValidatedKlines({ symbol, interval: tf, fromMs: window.fromMs, toMs: window.toMs, source });
      data[symbol][tf] = loaded.candles;
    }
    const metrics = await loadMetrics(symbol, window.fromMs, window.toMs).catch(() => ({ points: [], missing: ['unavailable'] }));
    derivatives[symbol] = metrics.points;
    const funding = await loadFunding(symbol, window.fromMs, window.toMs).catch(() => ({ points: [], missing: ['unavailable'] }));
    fundingSeries[symbol] = funding.points;
  }

  const splits = splitChronological(data);
  const results: Record<string, unknown> = {};
  for (const exp of experiments) {
    const svc = new ReplayService({
      config: {
        initialEquity: equity,
        warmupBars: 220,
        bracketLiquidation: true,
        hybridExperiment: exp,
        funding: { enabled: true, intervalHours: 8, rate: 0.0001, series: fundingSeries },
        derivatives: exp === 'E5' ? undefined : derivatives,
        limitOrder: { fillModel: 'resting', ttlBars: 4, postOnly: true, makerFeeBps: 2 },
      },
    });
    const holdoutResult = await svc.run(splits.holdout);
    results[exp] = {
      trades: holdoutResult.metrics.totalTrades,
      profitFactor: holdoutResult.metrics.profitFactor,
      netReturnPct: holdoutResult.metrics.netReturnPct,
      maxDrawdownPct: holdoutResult.metrics.maxDrawdownPct,
      liquidations: holdoutResult.metrics.liquidations,
      fundingPaid: holdoutResult.metrics.fundingPaid,
    };
  }

  const { commit, dirty } = readCodeState(process.cwd());
  const runId = buildRunId('hybrid-trend', `${symbols.join('-')}-${days}d`, nowMs);
  const manifestPath = writeRunManifest({
    schemaVersion: 1,
    runId,
    kind: 'backtest',
    createdAtIso: new Date(nowMs).toISOString(),
    codeCommit: commit,
    codeDirty: dirty,
    argv: process.argv.slice(2),
    window,
    series: [],
    summary: {
      symbols: symbols.join(','),
      prioritySymbols: PRIORITY_SYMBOLS.join(','),
      experimentsHash: hashJson({ symbols, days, equity, experiments }),
      holdoutResults: JSON.stringify(results),
    },
  }, path.resolve('data/research/runs'));
  console.log(JSON.stringify({ runId, manifestPath, symbols, results }, null, 2));
}

main().catch((err) => { console.error(err); process.exit(1); });
