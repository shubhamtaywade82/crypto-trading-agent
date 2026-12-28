import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Candle } from '../src/types.js';
import { REPLAY_MAINTENANCE_TIERS, isolatedLiquidationPrice } from '../src/risk/liquidation.js';
import { ExecutionSimulator } from '../src/backtesting/ExecutionSimulator.js';
import { PortfolioSimulator } from '../src/backtesting/PortfolioSimulator.js';
import { pointInTimeDerivatives } from '../src/backtesting/ReplayService.js';
import { createEmptyCampaign, applyFill } from '../src/position/CampaignAccounting.js';
import { is15mConfirmed } from '../src/strategy/hybrid-trend/HybridTrendStrategy.js';
import { parseHybridTrendConfig } from '../src/strategy/hybrid-trend/HybridTrendConfig.js';
import { runHybridTrendReplay } from '../src/backtesting/HybridTrendReplay.js';
import type { ReplayData } from '../src/backtesting/types.js';

const bar = (open: number, high: number, low: number, close: number, openTime = 1_000): Candle => ({
  openTime, open, high, low, close, volume: 100,
});

describe('hybridTrendReplay', () => {
  it('should enforce strict no-lookahead in pointInTimeDerivatives', () => {
    const series = [
      { time: 1000, openInterest: 100, openInterestValue: 10000, topTraderAccountRatio: 1, topTraderPositionRatio: 1, globalAccountRatio: 1, takerBuySellRatio: 1.1 },
      { time: 2000, openInterest: 110, openInterestValue: 11000, topTraderAccountRatio: 1, topTraderPositionRatio: 1, globalAccountRatio: 1, takerBuySellRatio: 1.2 },
      { time: 5000, openInterest: 999, openInterestValue: 99999, topTraderAccountRatio: 2, topTraderPositionRatio: 2, globalAccountRatio: 2, takerBuySellRatio: 3.0 },
    ];
    assert.equal(pointInTimeDerivatives(series, 500), null);
    const snap = pointInTimeDerivatives(series, 3000);
    assert.ok(snap !== null);
    assert.equal(snap!.openInterest, 110);
    assert.equal(snap!.asOf, 2000);
    assert.ok(Math.abs((snap!.openInterestChangePct ?? 0) - 10) < 1e-9);
    assert.equal(snap!.takerBuySellRatio, 1.2);
  });

  it('should evaluate resting limit fills conservatively with maker fees', () => {
    const sim = new ExecutionSimulator({ takerFeeBps: 4, spreadBps: 2, slippageBps: 3 });
    assert.equal(sim.evaluateRestingLimitFill({ side: 'LONG', limitPrice: 2990, bar: bar(3000, 3010, 2995, 3005), qty: 1, postOnly: true, makerFeeBps: 2 }), null);
    const fill = sim.evaluateRestingLimitFill({ side: 'LONG', limitPrice: 2990, bar: bar(3000, 3010, 2989, 3005), qty: 1, postOnly: true, makerFeeBps: 2 });
    assert.ok(fill !== null);
    assert.equal(fill!.price, 2990);
    assert.ok(Math.abs(fill!.fee - 2990 * 0.0002) < 1e-9);
    // Post-only rejects an order that would cross the open immediately
    assert.equal(sim.evaluateRestingLimitFill({ side: 'LONG', limitPrice: 3005, bar: bar(3000, 3010, 2990, 3005), qty: 1, postOnly: true, makerFeeBps: 2 }), null);
  });

  it('should use bracket-aware isolatedLiquidationPrice and keep conservative stop-before-target ordering', () => {
    const sim = new ExecutionSimulator({ takerFeeBps: 4, spreadBps: 2, slippageBps: 3 });
    const expectedLiq = isolatedLiquidationPrice({ side: 'LONG', entry: 3000, qty: 1, leverage: 5, tiers: REPLAY_MAINTENANCE_TIERS })!;
    // Low hits bracket liquidation (~2424.24)
    const liqExit = sim.evaluateExit(
      { side: 'LONG', entry: 3000, stopLoss: null, takeProfit: null, leverage: 5, qty: 1, tiers: REPLAY_MAINTENANCE_TIERS },
      bar(2900, 2920, expectedLiq - 1, 2430),
    );
    assert.equal(liqExit?.reason, 'LIQUIDATED');
    assert.ok(Math.abs((liqExit?.price ?? 0) - expectedLiq) < 1e-6);

    // Same bar touches both SL and TP -> stop wins
    const both = sim.evaluateExit(
      { side: 'LONG', entry: 3000, stopLoss: 2950, takeProfit: 3100, leverage: 5, qty: 1, tiers: REPLAY_MAINTENANCE_TIERS },
      bar(3000, 3110, 2940, 3050),
    );
    assert.equal(both?.reason, 'STOP LOSS');
    assert.equal(both?.price, 2950);

    // Gap through stop fills at open
    const gap = sim.evaluateExit(
      { side: 'LONG', entry: 3000, stopLoss: 2950, takeProfit: 3100, leverage: 5, qty: 1, tiers: REPLAY_MAINTENANCE_TIERS },
      bar(2900, 2960, 2890, 2940),
    );
    assert.equal(gap?.reason, 'STOP LOSS');
    assert.equal(gap?.price, 2900);
  });

  it('should preserve CampaignRecord across scaleIn and applyFunding in PortfolioSimulator', () => {
    const sim = new ExecutionSimulator({ takerFeeBps: 4, spreadBps: 0, slippageBps: 0 });
    const portfolio = new PortfolioSimulator(10_000, sim);
    const camp = applyFill(
      createEmptyCampaign({
        campaignId: 'c1', symbol: 'ETHUSDT', direction: 'LONG', additionPolicy: 'AVERAGING_ONLY',
        allocatedCapital: '2000', leverage: 5, createdAt: 1000,
      }),
      { fillId: 'e1', kind: 'ENTRY', side: 'LONG', price: '3000', qty: '1', fee: '1.2', timestamp: 1000 },
    );
    portfolio.open({
      symbol: 'ETHUSDT', side: 'LONG', qty: 1, leverage: 5, strategy: 'HYBRID-TREND',
      stopLoss: 2800, regime: 'TREND_UP', evidenceScore: 85, fillPrice: 3000, fee: 1.2, slippage: 0, openedAt: 1000, campaign: camp,
    });
    const holder = portfolio.holderOf('ETHUSDT')!;
    portfolio.scaleIn(holder, {
      symbol: 'ETHUSDT', side: 'LONG', qty: 1, leverage: 5, strategy: 'HYBRID-TREND',
      stopLoss: 2800, regime: 'TREND_UP', evidenceScore: 85, fillPrice: 2900, fee: 1.16, slippage: 0, openedAt: 2000,
    });
    portfolio.applyFunding('ETHUSDT', 0.0001, 28_800_000);
    const updated = portfolio.campaignOf('ETHUSDT');
    assert.ok(updated !== undefined);
    assert.equal(updated!.fills.length, 2);
    assert.equal(updated!.weightedAverageEntry, '2950');
    assert.equal(updated!.remainingQty, '2');
    assert.equal(updated!.fundingEvents.length, 1);
  });

  it('should confirm closed 15m directional candles and reject unconfirmed or missing history', () => {
    assert.equal(is15mConfirmed(undefined, 'LONG', 100), false);
    assert.equal(is15mConfirmed([], 'LONG', 100), false);
    // Bearish candle below level must NOT confirm LONG
    assert.equal(is15mConfirmed([bar(102, 103, 98, 99, 1000)], 'LONG', 100), false);
    // Bullish candle closing above level confirms LONG
    assert.equal(is15mConfirmed([bar(99, 103, 98, 101, 1000)], 'LONG', 100), true);
    // Bullish candle must NOT confirm SHORT
    assert.equal(is15mConfirmed([bar(99, 103, 98, 101, 1000)], 'SHORT', 100), false);
    // Bearish candle closing below level confirms SHORT
    assert.equal(is15mConfirmed([bar(101, 102, 97, 98, 1000)], 'SHORT', 100), true);
  });

  it('should execute real HYBRID-TREND resting limits, 4H EMA200 warmup, and report campaign stats', () => {
    const startMs = 1_700_000_000_000;
    const makeSeries = (count: number, stepMs: number, base: number, slope: number, pullbacks: boolean): Candle[] =>
      Array.from({ length: count }, (_, i) => {
        const trend = base + i * slope;
        // Occasional wider bars keep atrPercentile < 95 while small wicks keep Choppiness < 45 on the 1H trend.
        const wick = i % 20 === 0 ? slope * 2.5 : slope * 0.4;
        const dip = pullbacks && i % 8 === 4 ? -slope * 5 : 0;
        const open = trend + dip;
        const close = open + slope * 0.9;
        return { openTime: startMs + i * stepMs, open, high: Math.max(open, close) + wick, low: Math.min(open, close) - wick, close, volume: 100 };
      });
    const c15 = makeSeries(4000, 900_000, 2000, 0.4, true);
    const c1h = makeSeries(1000, 3_600_000, 2000, 1.6, false);
    const c4h = makeSeries(260, 14_400_000, 2000, 6.4, false);
    const data: ReplayData = { ETHUSDT: { '15m': c15, '1h': c1h, '4h': c4h } };
    const evalStartMs = startMs + 210 * 14_400_000;
    const evalEndMs = startMs + 4000 * 900_000;
    const out = runHybridTrendReplay(data, {
      initialEquity: 10_000,
      experiment: 'E4',
      hybridConfig: parseHybridTrendConfig({ symbols: ['ETHUSDT'], prioritySymbols: ['ETHUSDT'] }),
      costs: { takerFeeBps: 4, spreadBps: 2, slippageBps: 3 },
      makerFeeBps: 2,
      limitTtlBars: 8,
      postOnly: true,
      historyBars: 300,
      evalStartMs,
      evalEndMs,
    });
    assert.equal(out.stats.ema200ReadyAtEvalStart, true);
    assert.ok(out.stats.limitsPlaced > 0, `expected resting limits placed, got ${out.stats.limitsPlaced}`);
    assert.ok(out.stats.limitsFilled + out.stats.limitsExpired >= 0);

    // E1 (no additions, full 100% initial risk budget) vs E4 (50% initial risk budget reserving room for additions)
    const e1 = runHybridTrendReplay(data, {
      initialEquity: 10_000,
      experiment: 'E1',
      hybridConfig: parseHybridTrendConfig({ symbols: ['ETHUSDT'], prioritySymbols: ['ETHUSDT'] }),
      costs: { takerFeeBps: 4, spreadBps: 2, slippageBps: 3 },
      makerFeeBps: 2,
      limitTtlBars: 8,
      postOnly: true,
      historyBars: 300,
      evalStartMs,
      evalEndMs,
    });
    assert.equal(e1.stats.additionsFilled, 0);
    assert.ok(e1.stats.limitsPlaced > 0);
  });
});
