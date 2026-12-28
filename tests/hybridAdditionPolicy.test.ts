import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MarketState, TimeframeState } from '../src/market/types.js';
import type { Position } from '../src/types.js';
import { createEmptyCampaign, applyFill } from '../src/position/CampaignAccounting.js';
import { CampaignManager } from '../src/position/CampaignManager.js';
import { evaluateAddition } from '../src/strategy/hybrid-trend/AdditionEvaluator.js';
import { initState, isStale } from '../src/position/PositionManager.js';

function makeTf(overrides: Partial<TimeframeState> = {}): TimeframeState {
  return {
    timeframe: '4h', candleCount: 250, lastClose: 3000, ema9: 3010, ema20: 2990, ema21: 2980,
    ema50: 2900, ema200: 2700, emaSlopePct: 0.5, ema50SlopePct: 0.4, adx14: 30, atr14: 20,
    atrPercentile: 50, atrRatio: 1.1, choppiness14: 40, superTrend: { line: 2940, direction: 'BULLISH' },
    rsi14: 55, vwap: 2980, bollingerMiddle: 2980, bollingerUpper: 3040, bollingerLower: 2920,
    ...overrides,
  };
}

function makeState(overrides: Partial<MarketState> = {}): MarketState {
  return {
    version: 1, symbol: 'ETHUSDT', generatedAt: 1000, mark: 2950, fundingRate: 0.0001,
    regime: { regime: 'TREND_UP', trendDirection: 'BULLISH', trendStrength: 0.8, volatility: 'MEDIUM', volatilityPercentile: 50, adx14: 30, emaSlopePct: 0.5 },
    hybridRegime: {
      regime: 'TRENDING_BULLISH', rawRegime: 'TRENDING_BULLISH', score: 80, bullScore: 80, bearScore: 0,
      barsInRegime: 3, pendingRegime: null, pendingBars: 0, missingComponents: [], vetoes: [], barTime: 1000,
    },
    timeframes: { '15m': makeTf({ timeframe: '15m' }), '1h': makeTf({ timeframe: '1h' }), '4h': makeTf({ timeframe: '4h' }) },
    htfStructure: { timeframe: '1h', trend: 'BULLISH', swingHighs: [], swingLows: [], lastBreak: null, protectedHigh: null, protectedLow: null },
    ltfStructure: { timeframe: '15m', trend: 'BULLISH', swingHighs: [], swingLows: [], lastBreak: null, protectedHigh: null, protectedLow: null },
    liquidity: { htf: { timeframe: '1h', pools: [], latestSweeps: [], recentSweeps: [] }, ltf: { timeframe: '15m', pools: [], latestSweeps: [], recentSweeps: [] } },
    zones: [], zoneLedger: [],
    pricing: { high: 3100, low: 2800, equilibrium: 2950, positionPct: 50, premium: false, discount: false },
    meanReversion: { mean: null, vwap: null, zscore: null, rsi14: null, bollingerMiddle: null, bollingerUpper: null, bollingerLower: null, deviationPct: null },
    ...overrides,
  };
}

function enteredCampaign(policy: 'AVERAGING_ONLY' | 'PYRAMIDING_ONLY' | 'HYBRID_SELECTED' = 'HYBRID_SELECTED') {
  const base = createEmptyCampaign({
    campaignId: 'c1', symbol: 'ETHUSDT', direction: 'LONG', additionPolicy: policy,
    allocatedCapital: '1000', leverage: 5, createdAt: 1000,
  });
  return {
    ...applyFill(base, { fillId: 'e1', kind: 'ENTRY', side: 'LONG', price: '3000', qty: '1', fee: '1.2', timestamp: 1001 }),
    status: 'OPEN_INITIAL' as const,
  };
}

describe('AdditionEvaluator & CampaignManager', () => {
  it('should approve technical averaging with intact 4H thesis and reject without technical level or after HTF break', () => {
    const camp = enteredCampaign('AVERAGING_ONLY');
    const ok = evaluateAddition({ campaign: camp, state: makeState({ mark: 2950 }), mode: 'AVERAGING', maxAdditions: 2, technicalLevelConfirmed: true, markPrice: 2950 });
    assert.equal(ok.approved, true);

    const noLevel = evaluateAddition({ campaign: camp, state: makeState({ mark: 2950 }), mode: 'AVERAGING', maxAdditions: 2, technicalLevelConfirmed: false, markPrice: 2950 });
    assert.equal(noLevel.approved, false);
    assert.ok(noLevel.reasons.includes('NO_TECHNICAL_LEVEL'));

    const broken4h = makeState({ timeframes: { ...makeState().timeframes, '4h': makeTf({ ema50: 2600, ema200: 2700, lastClose: 2550 }) } });
    const badThesis = evaluateAddition({ campaign: camp, state: broken4h, mode: 'AVERAGING', maxAdditions: 2, technicalLevelConfirmed: true, markPrice: 2550 });
    assert.equal(badThesis.approved, false);
    assert.ok(badThesis.reasons.includes('HTF_THESIS_INVALIDATED'));
  });

  it('should approve pyramiding only when profitable with breakout confirmation and respect maxAdditions', () => {
    const camp = enteredCampaign('PYRAMIDING_ONLY');
    const ok = evaluateAddition({ campaign: camp, state: makeState({ mark: 3060 }), mode: 'PYRAMIDING', maxAdditions: 2, technicalLevelConfirmed: true, breakoutConfirmed: true, markPrice: 3060 });
    assert.equal(ok.approved, true);

    const losing = evaluateAddition({ campaign: camp, state: makeState({ mark: 2980 }), mode: 'PYRAMIDING', maxAdditions: 2, technicalLevelConfirmed: true, breakoutConfirmed: true, markPrice: 2980 });
    assert.equal(losing.approved, false);
    assert.ok(losing.reasons.includes('POSITION_NOT_PROFITABLE'));

    let capped = applyFill(camp, { fillId: 'a1', kind: 'ADDITION', side: 'LONG', price: '3040', qty: '0.5', fee: '0.6', timestamp: 1002 });
    capped = applyFill(capped, { fillId: 'a2', kind: 'ADDITION', side: 'LONG', price: '3080', qty: '0.5', fee: '0.6', timestamp: 1003 });
    const overCap = evaluateAddition({ campaign: capped, state: makeState({ mark: 3120 }), mode: 'PYRAMIDING', maxAdditions: 2, technicalLevelConfirmed: true, breakoutConfirmed: true, markPrice: 3120 });
    assert.equal(overCap.approved, false);
    assert.ok(overCap.reasons.includes('MAX_ADDITIONS_REACHED'));
  });

  it('should enforce HYBRID_SELECTED lock, pending mutex, milestone irreversibility, zero-qty close, and atomic reload', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'hybrid-camp-'));
    const file = path.join(dir, 'campaigns.json');
    try {
      const mgr = new CampaignManager(file);
      mgr.save(enteredCampaign('HYBRID_SELECTED'));

      // First add locks AVERAGING; switching to PYRAMIDING is rejected
      const pending = mgr.beginAddition('c1', 'AVERAGING', 2, 2000);
      assert.equal(pending.status, 'ADDITION_PENDING');
      assert.equal(pending.lockedAdditionMode, 'AVERAGING');
      assert.throws(() => mgr.beginAddition('c1', 'AVERAGING', 2, 2001)); // ADDITION_PENDING mutex

      mgr.recordFill('c1', { fillId: 'a1', kind: 'ADDITION', side: 'LONG', price: '2950', qty: '0.5', fee: '0.6', timestamp: 2002 });
      assert.equal(mgr.get('c1')?.status, 'OPEN_INITIAL');
      assert.throws(() => mgr.beginAddition('c1', 'PYRAMIDING', 2, 2003)); // locked mode mismatch

      // Cannot close while remainingQty > 0
      assert.throws(() => mgr.transition('c1', 'CLOSED', 2004));

      // Profit milestone is irreversible and forbids additions
      const ms = mgr.markProfitMilestone('c1', 2005);
      assert.equal(ms.profitMilestoneReached, true);
      assert.equal(ms.status, 'PROFIT_MILESTONE');
      assert.throws(() => mgr.beginAddition('c1', 'AVERAGING', 2, 2006));
      assert.throws(() => mgr.transition('c1', 'OPEN_INITIAL', 2007));

      // Reload from disk reconstructs identical state
      const reloaded = new CampaignManager(file);
      assert.equal(reloaded.get('c1')?.lockedAdditionMode, 'AVERAGING');
      assert.equal(reloaded.get('c1')?.remainingQty, '1.5');
      assert.equal(reloaded.get('c1')?.profitMilestoneReached, true);

      // Exiting remaining qty allows CLOSED
      reloaded.transition('c1', 'EXIT_PENDING', 2008);
      reloaded.recordFill('c1', { fillId: 'x1', kind: 'EXIT', side: 'SHORT', price: '3100', qty: '1.5', fee: '1.8', timestamp: 2009 });
      const closed = reloaded.transition('c1', 'CLOSED', 2010);
      assert.equal(closed.status, 'CLOSED');
      assert.equal(closed.remainingQty, '0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('should exempt reconciled same-side campaign positions in PositionManager.isStale without affecting legacy positions', () => {
    const initial: Position = {
      id: 'ETHUSDT_HYBRID-TREND', symbol: 'ETHUSDT', side: 'LONG', strategy: 'HYBRID-TREND',
      entry: 3000, qty: 1, mark: 3000, upnl: 0, upnlPct: 0, leverage: 5, marginType: 'ISOLATED',
      liqDistancePct: 19, serverSl: '2900', serverTp: '3100',
    };
    const state = initState(initial, 1000)!;
    const scaled: Position = { ...initial, entry: 2980, qty: 1.5 };

    assert.equal(isStale(state, scaled), true); // legacy behavior preserved
    assert.equal(isStale(state, scaled, true), false); // reconciled campaign scale-in exempted
    assert.equal(isStale(state, { ...scaled, side: 'SHORT' }, true), true); // opposite side still stale
  });
});
