import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { MarketState, TimeframeState } from '../src/market/types.js';
import { DEFAULT_HYBRID_TREND_CONFIG } from '../src/strategy/hybrid-trend/HybridTrendConfig.js';
import { evaluateTrendEntry } from '../src/strategy/hybrid-trend/TrendEntryEvaluator.js';

function makeTf(overrides: Partial<TimeframeState> = {}): TimeframeState {
  return {
    timeframe: '1h', candleCount: 250, lastClose: 3000, ema9: 3010, ema20: 2990, ema21: 2980,
    ema50: 2900, ema200: 2700, emaSlopePct: 0.5, ema50SlopePct: 0.4, adx14: 32, atr14: 20,
    atrPercentile: 50, atrRatio: 1.2, choppiness14: 38, superTrend: { line: 2940, direction: 'BULLISH' },
    rsi14: 58, vwap: 2975, bollingerMiddle: 2980, bollingerUpper: 3040, bollingerLower: 2920,
    ...overrides,
  };
}

function makeState(overrides: Partial<MarketState> = {}): MarketState {
  return {
    version: 1,
    symbol: 'ETHUSDT',
    generatedAt: 10_000,
    mark: 2985,
    fundingRate: 0.0001,
    regime: { regime: 'TREND_UP', trendDirection: 'BULLISH', trendStrength: 0.8, volatility: 'MEDIUM', volatilityPercentile: 50, adx14: 32, emaSlopePct: 0.5 },
    hybridRegime: {
      regime: 'TRENDING_BULLISH', rawRegime: 'TRENDING_BULLISH', score: 85, bullScore: 85, bearScore: 0,
      barsInRegime: 3, pendingRegime: null, pendingBars: 0, missingComponents: ['derivatives'], vetoes: [], barTime: 9_000,
    },
    timeframes: {
      '15m': makeTf({ timeframe: '15m', atr14: 10 }),
      '1h': makeTf({ timeframe: '1h', atr14: 20 }),
      '4h': makeTf({ timeframe: '4h', ema50: 2900, ema200: 2700, lastClose: 2985 }),
    },
    htfStructure: { timeframe: '1h', trend: 'BULLISH', swingHighs: [], swingLows: [], lastBreak: null, protectedHigh: { index: 1, time: 1, price: 3080, type: 'HIGH' }, protectedLow: { index: 1, time: 1, price: 2920, type: 'LOW' } },
    ltfStructure: { timeframe: '15m', trend: 'BULLISH', swingHighs: [], swingLows: [], lastBreak: null, protectedHigh: { index: 1, time: 1, price: 3030, type: 'HIGH' }, protectedLow: { index: 1, time: 1, price: 2950, type: 'LOW' } },
    liquidity: { htf: { timeframe: '1h', pools: [], latestSweeps: [], recentSweeps: [] }, ltf: { timeframe: '15m', pools: [], latestSweeps: [], recentSweeps: [] } },
    zones: [],
    zoneLedger: [],
    pricing: { high: 3100, low: 2800, equilibrium: 2950, positionPct: 60, premium: true, discount: false },
    meanReversion: { mean: null, vwap: null, zscore: null, rsi14: null, bollingerMiddle: null, bollingerUpper: null, bollingerLower: null, deviationPct: null },
    ...overrides,
  };
}

describe('TrendEntryEvaluator', () => {
  it('should emit tick-rounded LONG limit entry and structural stop on valid trending setup', () => {
    const res = evaluateTrendEntry({ state: makeState(), config: DEFAULT_HYBRID_TREND_CONFIG, confirmed15m: true, stopAtrMultiple: 1.0, now: 10_000 });
    assert.equal(res.decision.decision, 'TRADE');
    assert.equal(res.decision.direction, 'LONG');
    assert.equal(res.levelSource, 'EMA21');
    assert.equal(res.entryPrice, 2980);
    // protectedLow (2950) - 1.0 * 15m ATR (10) = 2940
    assert.equal(res.stopPrice, 2940);
  });

  it('should emit SHORT limit entry using fresh supply zone when EMA21 is absent', () => {
    const state = makeState({
      symbol: 'SOLUSDT',
      mark: 150,
      hybridRegime: {
        regime: 'TRENDING_BEARISH', rawRegime: 'TRENDING_BEARISH', score: 82, bullScore: 0, bearScore: 82,
        barsInRegime: 2, pendingRegime: null, pendingBars: 0, missingComponents: [], vetoes: [], barTime: 9_000,
      },
      timeframes: {
        '15m': makeTf({ timeframe: '15m', atr14: 1, ema21: null, vwap: null }),
        '1h': makeTf({ timeframe: '1h', ema21: null, vwap: null, superTrend: { line: 155, direction: 'BEARISH' } }),
        '4h': makeTf({ timeframe: '4h', ema50: 160, ema200: 180, lastClose: 150, ema50SlopePct: -0.4 }),
      },
      ltfStructure: { timeframe: '15m', trend: 'BEARISH', swingHighs: [], swingLows: [], lastBreak: null, protectedHigh: { index: 1, time: 1, price: 156, type: 'HIGH' }, protectedLow: null },
      zoneLedger: [{
        type: 'SUPPLY', timeframe: '1h', high: 154, low: 151.5, originTime: 100, causedBreak: 'BOS', displacementAtr: 2,
        touches: 0, fresh: true, strength: 1, state: 'FRESH', testedAt: null, mitigatedAt: null, invalidatedAt: null,
        invalidatedIndex: null, expiredAt: null, breakIndex: 1, breakTime: 100, ageBars: 5,
      }],
    });
    const res = evaluateTrendEntry({ state, config: DEFAULT_HYBRID_TREND_CONFIG, confirmed15m: true, stopAtrMultiple: 1.0, now: 10_000 });
    assert.equal(res.decision.decision, 'TRADE');
    assert.equal(res.decision.direction, 'SHORT');
    assert.equal(res.levelSource, 'ZONE');
    assert.equal(res.entryPrice, 151.5);
    assert.equal(res.stopPrice, 157);
  });

  it('should return NO_TRADE with deterministic reasons on missing regime, veto, low score, or no 15m confirmation', () => {
    const noRegime = evaluateTrendEntry({ state: makeState({ hybridRegime: undefined }), config: DEFAULT_HYBRID_TREND_CONFIG, confirmed15m: true });
    assert.equal(noRegime.decision.decision, 'NO_TRADE');
    assert.ok(noRegime.decision.reasons.includes('REGIME_UNAVAILABLE'));

    const vetoed = evaluateTrendEntry({
      state: makeState({ hybridRegime: { ...makeState().hybridRegime!, vetoes: ['HIGH_VOLATILITY'] } }),
      config: DEFAULT_HYBRID_TREND_CONFIG, confirmed15m: true,
    });
    assert.ok(vetoed.decision.reasons.includes('HIGH_VOLATILITY'));

    const lowScore = evaluateTrendEntry({
      state: makeState({ hybridRegime: { ...makeState().hybridRegime!, score: 68, bullScore: 68 } }),
      config: DEFAULT_HYBRID_TREND_CONFIG, confirmed15m: true,
    });
    assert.ok(lowScore.decision.reasons.includes('REGIME_SCORE_BELOW_THRESHOLD'));

    const unconfirmed = evaluateTrendEntry({ state: makeState(), config: DEFAULT_HYBRID_TREND_CONFIG, confirmed15m: false });
    assert.ok(unconfirmed.decision.reasons.includes('NO_15M_CONFIRMATION'));
  });
});
