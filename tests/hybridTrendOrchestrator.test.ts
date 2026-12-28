import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { BinanceService } from '../src/binance/client.js';
import type { MarketContext } from '../src/agents/BaseAgent.js';
import type { MarketState, TimeframeState } from '../src/market/types.js';
import { EnvSchema, config } from '../src/config.js';
import { HYBRID_AGENT_ID } from '../src/decision/CandidateFlow.js';
import { parseHybridTrendConfig } from '../src/strategy/hybrid-trend/HybridTrendConfig.js';
import { HybridTrendStrategy } from '../src/strategy/hybrid-trend/HybridTrendStrategy.js';
import type { HybridDecisionResult } from '../src/strategy/hybrid-trend/types.js';

function makeTf(overrides: Partial<TimeframeState> = {}): TimeframeState {
  return {
    timeframe: '1h', candleCount: 250, lastClose: 3000, ema9: 3010, ema20: 2990, ema21: 2980,
    ema50: 2900, ema200: 2700, emaSlopePct: 0.5, ema50SlopePct: 0.4, adx14: 32, atr14: 20,
    atrPercentile: 50, atrRatio: 1.2, choppiness14: 38, superTrend: { line: 2940, direction: 'BULLISH' },
    rsi14: 58, vwap: 2975, bollingerMiddle: 2980, bollingerUpper: 3040, bollingerLower: 2920,
    ...overrides,
  };
}

function makeState(symbol: string, score = 85): MarketState {
  return {
    version: 1, symbol, generatedAt: 10_000, mark: 2985, fundingRate: 0.0001,
    regime: { regime: 'TREND_UP', trendDirection: 'BULLISH', trendStrength: 0.8, volatility: 'MEDIUM', volatilityPercentile: 50, adx14: 32, emaSlopePct: 0.5 },
    hybridRegime: {
      regime: score >= 75 ? 'TRENDING_BULLISH' : 'UNCERTAIN', rawRegime: score >= 75 ? 'TRENDING_BULLISH' : 'UNCERTAIN',
      score, bullScore: score, bearScore: 0, barsInRegime: 3, pendingRegime: null, pendingBars: 0,
      missingComponents: ['derivatives'], vetoes: [], barTime: 9_000,
    },
    timeframes: {
      '15m': makeTf({ timeframe: '15m', atr14: 10 }),
      '1h': makeTf({ timeframe: '1h', atr14: 20 }),
      '4h': makeTf({ timeframe: '4h', ema50: 2900, ema200: 2700, lastClose: 2985 }),
    },
    htfStructure: { timeframe: '1h', trend: 'BULLISH', swingHighs: [], swingLows: [], lastBreak: null, protectedHigh: null, protectedLow: { index: 1, time: 1, price: 2920, type: 'LOW' } },
    ltfStructure: { timeframe: '15m', trend: 'BULLISH', swingHighs: [], swingLows: [], lastBreak: null, protectedHigh: null, protectedLow: { index: 1, time: 1, price: 2950, type: 'LOW' } },
    liquidity: { htf: { timeframe: '1h', pools: [], latestSweeps: [], recentSweeps: [] }, ltf: { timeframe: '15m', pools: [], latestSweeps: [], recentSweeps: [] } },
    zones: [], zoneLedger: [],
    pricing: { high: 3100, low: 2800, equilibrium: 2950, positionPct: 60, premium: true, discount: false },
    meanReversion: { mean: null, vwap: null, zscore: null, rsi14: null, bollingerMiddle: null, bollingerUpper: null, bollingerLower: null, deviationPct: null },
  };
}

describe('HybridTrendStrategy & config integration', () => {
  it('should default HYBRID_TREND to off, validate multi-symbol priority, and refuse live activation', () => {
    assert.equal(config.hybridTrend.mode, 'off');
    assert.equal(HYBRID_AGENT_ID, 'HYBRID-TREND');
    const parsed = EnvSchema.parse({ HYBRID_TREND: 'shadow', HYBRID_SYMBOLS: 'BTCUSDT,SOLUSDT,ETHUSDT' });
    assert.equal(parsed.HYBRID_TREND, 'shadow');
    assert.equal(parsed.HYBRID_PRIORITY_SYMBOLS, 'ETHUSDT,SOLUSDT');
    assert.throws(() => EnvSchema.parse({ MODE: 'live', ALERT_ONLY: 'off', HYBRID_TREND: 'paper' }));
    assert.throws(() => EnvSchema.parse({ HYBRID_MAX_LEVERAGE: 6 }));
  });

  it('should evaluate priority symbols (ETHUSDT, SOLUSDT) before others and emit zero orders in shadow mode', async () => {
    const logged: HybridDecisionResult[] = [];
    const strategy = new HybridTrendStrategy({} as BinanceService, {
      mode: 'shadow',
      config: parseHybridTrendConfig({ symbols: ['BTCUSDT', 'AVAXUSDT', 'SOLUSDT', 'ETHUSDT'], prioritySymbols: ['ETHUSDT', 'SOLUSDT'] }),
      onDecision: (res) => logged.push(res),
    });
    const bull15m = [{ openTime: 9_000, open: 2975, high: 2990, low: 2972, close: 2985, volume: 100 }];
    const ctx: MarketContext = {
      candles: { BTCUSDT: bull15m, AVAXUSDT: bull15m, SOLUSDT: bull15m, ETHUSDT: bull15m },
      funding: {}, marks: { BTCUSDT: 60000, AVAXUSDT: 30, SOLUSDT: 150, ETHUSDT: 2985 },
      spot: {}, equity: 10_000,
      marketState: {
        BTCUSDT: makeState('BTCUSDT', 85),
        AVAXUSDT: makeState('AVAXUSDT', 60),
        SOLUSDT: makeState('SOLUSDT', 85),
        ETHUSDT: makeState('ETHUSDT', 85),
      },
    };
    const signals = await strategy.run(ctx);
    assert.equal(signals.length, 0); // shadow places ZERO orders
    assert.deepEqual(logged.map((d) => d.symbol), ['ETHUSDT', 'SOLUSDT', 'BTCUSDT', 'AVAXUSDT']);
    assert.equal(logged[0]?.decision, 'TRADE');
    assert.equal(logged[3]?.decision, 'NO_TRADE');
  });

  it('should emit OPEN_LONG signal in paper mode for eligible symbols in priority order', async () => {
    const strategy = new HybridTrendStrategy({} as BinanceService, {
      mode: 'paper',
      config: parseHybridTrendConfig({ symbols: ['BTCUSDT', 'ETHUSDT'], prioritySymbols: ['ETHUSDT', 'SOLUSDT'] }),
    });
    const bull15m = [{ openTime: 9_000, open: 2975, high: 2990, low: 2972, close: 2985, volume: 100 }];
    const ctx: MarketContext = {
      candles: { BTCUSDT: bull15m, ETHUSDT: bull15m },
      funding: {}, marks: { BTCUSDT: 60000, ETHUSDT: 2985 },
      spot: {}, equity: 10_000,
      marketState: { BTCUSDT: makeState('BTCUSDT', 60), ETHUSDT: makeState('ETHUSDT', 85) },
    };
    const signals = await strategy.run(ctx);
    assert.equal(signals.length, 1);
    assert.equal(signals[0]?.agent, 'HYBRID-TREND');
    assert.equal(signals[0]?.symbol, 'ETHUSDT');
    assert.equal(signals[0]?.type, 'OPEN_LONG');
    assert.equal(signals[0]?.entry, 2980);
    assert.equal(signals[0]?.stopLoss, 2940);
  });
});
