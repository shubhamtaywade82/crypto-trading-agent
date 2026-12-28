import { BaseAgent, type MarketContext } from '../../agents/BaseAgent.js';
import type { BinanceService } from '../../binance/client.js';
import type { Signal } from '../../types.js';
import { DEFAULT_HYBRID_TREND_CONFIG, orderSymbolsByPriority, type HybridTrendConfig } from './HybridTrendConfig.js';
import { evaluateTrendEntry } from './TrendEntryEvaluator.js';
import type { HybridDecisionResult } from './types.js';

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
      const evaluation = evaluateTrendEntry({ state, config: this.cfg, confirmed15m: true, now: ts });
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
