import { createHash } from 'node:crypto';
import path from 'node:path';
import { runHybridTrendReplay } from '../src/backtesting/HybridTrendReplay.js';
import { loadFunding, loadMetrics, type MetricsPoint } from '../src/backtesting/archiveDerivatives.js';
import { loadValidatedKlines, type KlineSource } from '../src/backtesting/klineLoader.js';
import { buildRunId, describeSeries, readCodeState, resolveResearchWindow, writeRunManifest, type SeriesRecord } from '../src/backtesting/researchRun.js';
import type { HybridExperiment, ReplayData } from '../src/backtesting/types.js';
import type { NativeTimeframe } from '../src/market/MarketDataTypes.js';
import { orderSymbolsByPriority, parseHybridTrendConfig } from '../src/strategy/hybrid-trend/HybridTrendConfig.js';

const TIMEFRAMES: NativeTimeframe[] = ['15m', '1h', '4h'];
const PRIORITY_SYMBOLS = ['ETHUSDT', 'SOLUSDT'] as const;
const DEFAULT_EXPERIMENTS: HybridExperiment[] = ['E1', 'E2', 'E3', 'E4', 'E5'];
const WARMUP_4H_DAYS = 45; // >= 250 closed 4H bars before the scored window so EMA200 is always populated

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] && !process.argv[index + 1]?.startsWith('--')
    ? process.argv[index + 1]!
    : fallback;
}

function hashJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

function resolveSplits(data: ReplayData, anchorSymbol: string, evalFromMs: number, evalToMs: number) {
  const bars = (data[anchorSymbol]?.['15m'] ?? []).filter((c) => c.openTime >= evalFromMs && c.openTime < evalToMs);
  const tEnd = bars[Math.floor(bars.length * 0.6)]?.openTime ?? evalFromMs;
  const vEnd = bars[Math.floor(bars.length * 0.8)]?.openTime ?? evalToMs;
  return {
    train: { start: evalFromMs, end: tEnd },
    val: { start: tEnd, end: vEnd },
    holdout: { start: vEnd, end: evalToMs },
  };
}

async function main(): Promise<void> {
  const requestedSymbols = arg('symbols', 'ETHUSDT,SOLUSDT').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  const symbols = orderSymbolsByPriority(requestedSymbols, PRIORITY_SYMBOLS);
  const days = Number(arg('days', '180'));
  const equity = Number(arg('equity', '10000'));
  const source = arg('source', 'archive') as KlineSource;
  const splitName = arg('split', 'holdout') as 'train' | 'val' | 'holdout' | 'full';
  const ttlBars = Number(arg('ttl', '8'));
  const allocFraction = Number(arg('alloc', '0.2'));
  const riskFracArg = arg('initial-risk-fraction', '');
  const initialRiskFraction = riskFracArg ? Number(riskFracArg) : undefined;
  const experiments = arg('experiments', DEFAULT_EXPERIMENTS.join(',')).split(',').map((e) => e.trim().toUpperCase()) as HybridExperiment[];

  const log = (msg: string): void => {
    const ts = new Date().toISOString().slice(11, 19);
    process.stderr.write(`[${ts}] ${msg}\n`);
  };

  const nowMs = Date.now();
  const evalWindow = resolveResearchWindow({ days, endDaysAgo: 0, source, nowMs });
  const loadFromMs = evalWindow.fromMs - WARMUP_4H_DAYS * 86_400_000;
  log(`hybrid-trend-backtest starting | symbols=${symbols.join(',')} | days=${days} (+${WARMUP_4H_DAYS}d warmup) | split=${splitName} | ttl=${ttlBars} | experiments=${experiments.join(',')} | source=${source}`);
  const data: ReplayData = {};
  const series: SeriesRecord[] = [];
  const derivatives: Record<string, MetricsPoint[]> = {};
  const fundingSeries: Record<string, Array<{ time: number; rate: number }>> = {};

  for (const symbol of symbols) {
    data[symbol] = {};
    const tSym = Date.now();
    for (const tf of TIMEFRAMES) {
      log(`[load] ${symbol} ${tf}...`);
      const loaded = await loadValidatedKlines({ symbol, interval: tf, fromMs: loadFromMs, toMs: evalWindow.toMs, source });
      data[symbol][tf] = loaded.candles;
      series.push(describeSeries({ symbol, interval: tf, source, window: loaded.window, candles: loaded.candles }));
    }
    log(`[load] ${symbol} derivatives metrics (5m)...`);
    const metrics = await loadMetrics(symbol, loadFromMs, evalWindow.toMs).catch(() => ({ points: [], missing: ['unavailable'] }));
    derivatives[symbol] = metrics.points;
    log(`[load] ${symbol} funding rates...`);
    const funding = await loadFunding(symbol, loadFromMs, evalWindow.toMs).catch(() => ({ points: [], missing: ['unavailable'] }));
    fundingSeries[symbol] = funding.points;
    log(`[load] ${symbol} ready in ${((Date.now() - tSym) / 1000).toFixed(1)}s | 15m=${data[symbol]['15m']?.length ?? 0} 1h=${data[symbol]['1h']?.length ?? 0} 4h=${data[symbol]['4h']?.length ?? 0} metrics=${metrics.points.length} funding=${funding.points.length}`);
  }

  const splits = resolveSplits(data, symbols[0]!, evalWindow.fromMs, evalWindow.toMs);
  const target = splitName === 'full' ? { start: evalWindow.fromMs, end: evalWindow.toMs } : splits[splitName];
  const hybridConfig = parseHybridTrendConfig({ symbols, prioritySymbols: [...PRIORITY_SYMBOLS] });
  const results: Record<string, unknown> = {};
  log(`[eval] window=${new Date(target.start).toISOString().slice(0, 10)} -> ${new Date(target.end).toISOString().slice(0, 10)} | running ${experiments.length} experiment(s)`);

  for (const exp of experiments) {
    const tExp = Date.now();
    log(`[${exp}] started...`);
    const out = runHybridTrendReplay(data, {
      initialEquity: equity,
      experiment: exp,
      hybridConfig,
      costs: { takerFeeBps: 4, spreadBps: 2, slippageBps: 3 },
      makerFeeBps: 2,
      limitTtlBars: ttlBars,
      allocationFraction: allocFraction,
      ...(initialRiskFraction === undefined ? {} : { initialRiskFraction }),
      postOnly: true,
      funding: { enabled: true, intervalHours: 8, rate: 0.0001, series: fundingSeries },
      derivatives: exp === 'E5' ? undefined : derivatives,
      historyBars: 300,
      evalStartMs: target.start,
      evalEndMs: target.end,
      onProgress: log,
    });
    log(`[${exp}] done in ${((Date.now() - tExp) / 1000).toFixed(1)}s | trades=${out.metrics.totalTrades} win=${out.metrics.winRatePct}% PF=${out.metrics.profitFactor ?? 'n/a'} ret=${out.metrics.netReturnPct}% DD=${out.metrics.maxDrawdownPct}% adds=${out.stats.additionsFilled} fill=${out.stats.fillRatePct}%`);
    results[exp] = {
      trades: out.metrics.totalTrades,
      winRatePct: out.metrics.winRatePct,
      profitFactor: out.metrics.profitFactor,
      netReturnPct: out.metrics.netReturnPct,
      maxDrawdownPct: out.metrics.maxDrawdownPct,
      liquidations: out.metrics.liquidations,
      ...out.stats,
      bySymbol: out.metrics.bySymbol,
    };
  }

  const { commit, dirty } = readCodeState(process.cwd());
  const runId = buildRunId('hybrid-trend', `${symbols.join('-')}-${days}d-${splitName}`, nowMs);
  const manifestPath = writeRunManifest({
    schemaVersion: 1,
    runId,
    kind: 'backtest',
    createdAtIso: new Date(nowMs).toISOString(),
    codeCommit: commit,
    codeDirty: dirty,
    argv: process.argv.slice(2),
    window: evalWindow,
    series,
    summary: {
      symbols: symbols.join(','),
      prioritySymbols: PRIORITY_SYMBOLS.join(','),
      split: splitName,
      ttlBars,
      allocFraction,
      initialRiskFraction: initialRiskFraction ?? 'auto (1.0 E1, 0.5 E2-E5)',
      experimentsHash: hashJson({ symbols, days, equity, experiments, splitName, ttlBars, allocFraction, initialRiskFraction }),
      results: JSON.stringify(results),
    },
  }, path.resolve('data/research/runs'));
  console.log(JSON.stringify({ runId, manifestPath, symbols, split: splitName, target, results }, null, 2));
}

main().catch((err) => { console.error(err); process.exit(1); });
