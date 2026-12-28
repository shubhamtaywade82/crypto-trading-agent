import { BaseAgent, type MarketContext } from '../../agents/BaseAgent.js';
import type { BinanceService } from '../../binance/client.js';
import type { Candle, Side, Signal } from '../../types.js';
import { DEFAULT_HYBRID_TREND_CONFIG, orderSymbolsByPriority, type HybridTrendConfig } from './HybridTrendConfig.js';
import { evaluateTrendEntry } from './TrendEntryEvaluator.js';
import type { HybridDecisionResult } from './types.js';

/** Confirms entry on the latest closed 15m candle: directional close reclaiming EMA21 (or prior candle extreme). */
export function is15mConfirmed(candles15m: readonly Candle[] | undefined, direction: Side, level?: number | null): boolean {
  if (!candles15m || candles15m.length === 0) return false;
  const last = candles15m[candles15m.length - 1]!;
  const bullish = last.close > last.open;
  const bearish = last.close < last.open;
  if (typeof level === 'number' && Number.isFinite(level) && level > 0) {
    return direction === 'LONG' ? bullish && last.close >= level : bearish && last.close <= level;
  }
  if (candles15m.length < 2) return direction === 'LONG' ? bullish : bearish;
  const prev = candles15m[candles15m.length - 2]!;
  return direction === 'LONG' ? bullish && last.close > prev.high : bearish && last.close < prev.low;
}

export type HybridRunMode = 'off' | 'shadow' | 'paper';

export interface HybridTrendStrategyOptions {
  mode?: HybridRunMode;
  config?: HybridTrendConfig;
  onDecision?: (result: HybridDecisionResult) => void;
  now?: () => number;
}

/**
 * Multi-symbol HYBRID-TREND BaseAgent wrapper. Evaluates priority symbols (ETHUSDT, SOLUSDT)
 * before remaining configured symbols. Shadow mode logs decisions and emits zero orders.
 */
export class HybridTrendStrategy extends BaseAgent {
  readonly id = 'HYBRID-TREND' as const;
  readonly strategy = 'hybrid_trend_5x_isolated';
  readonly mode: HybridRunMode;
  readonly cfg: HybridTrendConfig;
  private readonly onDecision?: (result: HybridDecisionResult) => void;
  private readonly now: () => number;

  constructor(binance: BinanceService, options: HybridTrendStrategyOptions = {}) {
    super(binance);
    this.mode = options.mode ?? 'off';
    this.cfg = options.config ?? DEFAULT_HYBRID_TREND_CONFIG;
    this.onDecision = options.onDecision;
    this.now = options.now ?? Date.now;
  }

  protected async analyze(ctx: MarketContext): Promise<Signal[]> {
    if (this.mode === 'off') return [];
    const ordered = orderSymbolsByPriority(this.cfg.symbols, this.cfg.prioritySymbols);
    const signals: Signal[] = [];
    const ts = this.now();

    for (const symbol of ordered) {
      const state = ctx.marketState?.[symbol];
      const expectedDir: Side = state?.hybridRegime?.regime === 'TRENDING_BEARISH' ? 'SHORT' : 'LONG';
      const confirmed15m = is15mConfirmed(ctx.candles[symbol], expectedDir, state?.timeframes['15m'].ema21);
      const evaluation = evaluateTrendEntry({ state, config: this.cfg, confirmed15m, now: ts });
      this.onDecision?.(evaluation.decision);
      if (this.mode !== 'paper' || evaluation.decision.decision !== 'TRADE') continue;
      if (evaluation.entryPrice === null || evaluation.stopPrice === null || evaluation.decision.direction === null) continue;
      signals.push(this.signal({
        symbol,
        type: evaluation.decision.direction === 'LONG' ? 'OPEN_LONG' : 'OPEN_SHORT',
        confidence: evaluation.decision.regimeScore / 100,
        entry: evaluation.entryPrice,
        stopLoss: evaluation.stopPrice,
        reason: `HYBRID-TREND ${evaluation.decision.reasons.join(',')} score=${evaluation.decision.regimeScore}`,
        ts,
      }));
    }
    return signals;
  }
}
