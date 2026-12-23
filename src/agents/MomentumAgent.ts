import { BaseAgent, type MarketContext } from './BaseAgent.js';
import type { Signal, Candle } from '../types.js';
import type { MarketRegime } from '../market/types.js';
import { ema, atr, rsi } from '../binance/indicators.js';
import { config } from '../config.js';

// The EMA seeds on its first value, so a longer history would shift the crossover points
const MOMENTUM_WINDOW = 60;

/** Regimes in which momentum trading is allowed. Mean reversion and range-bound
 *  regimes are hostile to breakout momentum; high volatility breaks EMA relationships. */
const ALLOWED_REGIMES: ReadonlySet<MarketRegime> = new Set(['TREND_UP', 'TREND_DOWN']);

export class MomentumAgent extends BaseAgent {
  readonly id = 'MOMENTUM-γ' as const;
  readonly strategy = 'atr_volatility_momentum';
  private lastHandledOpenTime = new Map<string, number>();

  protected async analyze(ctx: MarketContext): Promise<Signal[]> {
    const signals: Signal[] = [];
    for (const symbol of config.symbols) {
      if ((ctx.positions ?? []).some((p) => p.symbol === symbol)) continue;
      const signal = this.evaluateSymbol(symbol, ctx);
      if (signal) signals.push(signal);
    }
    return signals;
  }

  private evaluateSymbol(symbol: string, ctx: MarketContext): Signal | null {
    const raw = ctx.candles[symbol] ?? [];
    const closed = raw.slice(0, -1);
    const lastClosed = closed.at(-1);
    if (!lastClosed || this.lastHandledOpenTime.get(symbol) === lastClosed.openTime) return null;

    const regime = ctx.marketState?.[symbol]?.regime;
    if (!regime || !ALLOWED_REGIMES.has(regime.regime)) return null;

    const candles = closed.slice(-MOMENTUM_WINDOW);
    if (candles.length < MOMENTUM_WINDOW) return null;

    const closes = candles.map((c: Candle) => c.close);
    const ema50 = ema(closes, 50);
    const price = lastClosed.close;
    const atr14 = atr(candles, 14);
    const currentRsi = rsi(closes, 14).at(-1) ?? 50;

    const prevPrice = closes[closes.length - 2];
    const prevEma = ema50[ema50.length - 2];

    // Long: price crosses above EMA50 in an uptrend regime
    const crossedUp = prevPrice <= prevEma && price > ema50[ema50.length - 1];
    // Short: price crosses below EMA50 in a downtrend regime
    const crossedDown = prevPrice >= prevEma && price < ema50[ema50.length - 1];

    const isLong = regime.trendDirection === 'BULLISH' && regime.regime === 'TREND_UP';
    const isShort = regime.trendDirection === 'BEARISH' && regime.regime === 'TREND_DOWN';

    const crossed = isLong ? crossedUp : isShort ? crossedDown : false;
    if (!crossed || atr14 <= 0 || currentRsi >= 75) return null;

    this.lastHandledOpenTime.set(symbol, lastClosed.openTime);
    const type = isLong ? 'OPEN_LONG' : 'OPEN_SHORT';
    const stopLoss = isLong ? price - atr14 * 2.5 : price + atr14 * 2.5;
    const takeProfit = isLong ? price + atr14 * 5 : price - atr14 * 5;

    return this.signal({
      symbol,
      type,
      confidence: currentRsi > 50 ? 0.75 : 0.65,
      entry: price,
      stopLoss,
      takeProfit,
      reason: `EMA50 cross ${isLong ? 'up' : 'down'} + ATR (${atr14.toFixed(2)}) RSI=${currentRsi.toFixed(0)} regime=${regime.regime}`,
      ts: lastClosed.openTime,
    });
  }
}
