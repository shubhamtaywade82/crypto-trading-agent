import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Candle } from '../src/types.js';
import type { TimeframeState } from '../src/market/types.js';
import { buildTimeframeState } from '../src/market/RegimeEngine.js';
import { HybridRegimeTracker, scoreHybridRegime } from '../src/market/RegimeScoring.js';
import { MarketStateBuilder } from '../src/market/MarketStateBuilder.js';

function makeTf(overrides: Partial<TimeframeState>): TimeframeState {
  return {
    timeframe: '1h',
    candleCount: 250,
    lastClose: 3000,
    ema9: 3010,
    ema20: 2990,
    ema21: 2985,
    ema50: 2900,
    ema200: 2700,
    emaSlopePct: 0.5,
    ema50SlopePct: 0.4,
    adx14: 32,
    atr14: 25,
    atrPercentile: 55,
    atrRatio: 1.2,
    choppiness14: 38,
    superTrend: { line: 2950, direction: 'BULLISH' },
    rsi14: 60,
    vwap: 2980,
    bollingerMiddle: 2990,
    bollingerUpper: 3050,
    bollingerLower: 2930,
    ...overrides,
  };
}

function makeCandles(count: number, start: number, step: number, intervalMs: number): Candle[] {
  return Array.from({ length: count }, (_, i) => {
    const base = start + i * step;
    return { openTime: 1_700_000_000_000 + i * intervalMs, open: base, high: base + 4, low: base - 2, close: base + 2, volume: 100 };
  });
}

describe('hybridRegimeScoring', () => {
  it('should populate all 6 new optional fields in buildTimeframeState without breaking existing fields', () => {
    const candles = makeCandles(220, 2000, 3, 3_600_000);
    const state = buildTimeframeState('1h', candles);
    assert.ok(state.ema9 !== null && state.ema9 !== undefined);
    assert.ok(state.ema21 !== null && state.ema21 !== undefined);
    assert.ok(state.ema50SlopePct !== null && state.ema50SlopePct !== undefined);
    assert.ok(state.choppiness14 !== null && state.choppiness14 !== undefined);
    assert.ok(state.atrRatio !== null && state.atrRatio !== undefined);
    assert.ok(state.superTrend !== null && state.superTrend !== undefined);
    assert.equal(state.superTrend?.direction, 'BULLISH');
    assert.ok(state.ema20 !== null && state.adx14 !== null);
  });

  it('should score missing derivatives strictly as 0 and tag missingComponents', () => {
    const tf1h = makeTf({ timeframe: '1h' });
    const tf4h = makeTf({ timeframe: '4h' });
    const noDeriv = scoreHybridRegime(tf1h, tf4h);
    // 20 + 10 + 15 + 10 + 10 + 10 + 10 = 85 (strict 0 for missing derivatives)
    assert.equal(noDeriv.bullScore, 85);
    assert.equal(noDeriv.bearScore, 0);
    assert.equal(noDeriv.total, 85);
    assert.equal(noDeriv.rawRegime, 'TRENDING_BULLISH');
    assert.ok(noDeriv.missingComponents.includes('derivatives'));

    const withBullDeriv = scoreHybridRegime(tf1h, tf4h, {
      derivatives: {
        asOf: 1000, openInterest: 1000, openInterestChangePct: 2.5,
        globalLongShortRatio: 1, topTraderAccountLongShortRatio: 1, topTraderPositionLongShortRatio: 1,
        takerBuySellRatio: 1.2, takerVolumeImbalance: 0.1, orderBookImbalance: 0.1, spreadBps: 1, basisPct: 0.01,
      },
      cvd: 50,
    });
    assert.equal(withBullDeriv.bullScore, 100);
    assert.equal(withBullDeriv.missingComponents.length, 0);
  });

  it('should separate bullish and bearish scores and veto HIGH_VOLATILITY', () => {
    const bear1h = makeTf({
      timeframe: '1h', lastClose: 2800, ema9: 2810, ema21: 2850, ema50: 2950, ema200: 3100,
      ema50SlopePct: -0.5, superTrend: { line: 2900, direction: 'BEARISH' },
    });
    const bear4h = makeTf({
      timeframe: '4h', lastClose: 2800, ema50: 2950, ema200: 3100, ema50SlopePct: -0.5,
    });
    const res = scoreHybridRegime(bear1h, bear4h);
    assert.equal(res.bearScore, 85);
    assert.equal(res.bullScore, 0);
    assert.equal(res.rawRegime, 'TRENDING_BEARISH');

    const highVol = scoreHybridRegime(makeTf({ atrPercentile: 96, atrRatio: 2.8 }), makeTf({ timeframe: '4h' }));
    assert.equal(highVol.rawRegime, 'HIGH_VOLATILITY');
    assert.ok(highVol.vetoes.includes('HIGH_VOLATILITY'));
  });

  it('should enforce 2-bar closed 1h confirmation, hysteresis, and idempotency', () => {
    const tracker = new HybridRegimeTracker({ entryThreshold: 75, remainThreshold: 65, exitThreshold: 60, confirmBars: 2 });
    const bull1h = makeTf({ timeframe: '1h' });
    const bull4h = makeTf({ timeframe: '4h' });
    const weak1h = makeTf({ timeframe: '1h', adx14: 12, choppiness14: 60, atrRatio: 0.7, ema9: 2980, ema21: 2990, superTrend: { line: 3020, direction: 'BEARISH' } });

    const s0 = tracker.update('ETHUSDT', 1000, weak1h, bull4h);
    assert.equal(s0.regime, 'RANGING');

    // First strong 1h bar -> pending, not yet TRENDING_BULLISH
    const s1 = tracker.update('ETHUSDT', 2000, bull1h, bull4h);
    assert.equal(s1.regime, 'RANGING');
    assert.equal(s1.pendingRegime, 'TRENDING_BULLISH');

    // Duplicate barTime must NOT advance dwell counter
    const s1Dup = tracker.update('ETHUSDT', 2000, bull1h, bull4h);
    assert.equal(s1Dup.regime, 'RANGING');
    assert.equal(s1Dup.pendingBars, 1);

    // Second consecutive strong 1h bar confirms TRENDING_BULLISH
    const s2 = tracker.update('ETHUSDT', 3000, bull1h, bull4h);
    assert.equal(s2.regime, 'TRENDING_BULLISH');
    assert.equal(s2.barsInRegime, 1);

    // Hysteresis: score 70 (>= remain 65) stays TRENDING_BULLISH
    const mid1h = makeTf({ timeframe: '1h', adx14: 22, choppiness14: 50, atrRatio: 0.9 }); // 20+10+8+6+5+10+10 = 69
    const s3 = tracker.update('ETHUSDT', 4000, mid1h, bull4h);
    assert.equal(s3.regime, 'TRENDING_BULLISH');

    // Two bars below exitThreshold (60) exits TRENDING_BULLISH
    const s4 = tracker.update('ETHUSDT', 5000, weak1h, bull4h);
    assert.equal(s4.regime, 'TRENDING_BULLISH');
    const s5 = tracker.update('ETHUSDT', 6000, weak1h, bull4h);
    assert.notEqual(s5.regime, 'TRENDING_BULLISH');
  });

  it('should attach hybridRegime in MarketStateBuilder while keeping legacy regime unchanged', () => {
    // Vary candle wicks slightly so atrPercentile sits near the middle instead of 100% (all identical TRs).
    const varied = (count: number, start: number, step: number, intervalMs: number): Candle[] =>
      Array.from({ length: count }, (_, i) => {
        const base = start + i * step;
        const wick = i % 3 === 0 ? 7 : i % 3 === 1 ? 4 : 5;
        return { openTime: 1_700_000_000_000 + i * intervalMs, open: base, high: base + wick, low: base - 2, close: base + 2, volume: 100 };
      });
    const c15 = varied(220, 2000, 1, 900_000);
    const c1h = varied(220, 2000, 3, 3_600_000);
    const c4h = varied(220, 2000, 10, 14_400_000);
    const builder = new MarketStateBuilder();
    const state = builder.build({
      symbol: 'ETHUSDT',
      candles: c15,
      candlesByTimeframe: { '15m': c15, '1h': c1h, '4h': c4h },
      mark: 2660,
      fundingRate: 0.0001,
    });
    assert.ok(state.hybridRegime !== undefined);
    assert.equal(state.hybridRegime?.regime, 'TRENDING_BULLISH');
    assert.equal(state.regime.regime, 'TREND_UP');
  });
});
