import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Candle } from '../src/types.js';
import { REPLAY_MAINTENANCE_TIERS, isolatedLiquidationPrice } from '../src/risk/liquidation.js';
import { ExecutionSimulator } from '../src/backtesting/ExecutionSimulator.js';
import { PortfolioSimulator } from '../src/backtesting/PortfolioSimulator.js';
import { pointInTimeDerivatives } from '../src/backtesting/ReplayService.js';
import { createEmptyCampaign, applyFill } from '../src/position/CampaignAccounting.js';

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
});
