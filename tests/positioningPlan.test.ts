import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PositioningPlanBuilder } from '../src/marketBrief/PositioningPlanBuilder.js';
import { formatPositioningPlanCard } from '../src/marketBrief/PositioningPlanFormatter.js';
import { positioningPlanSchema } from '../src/marketBrief/schemas.js';
import type { PlanSizingInputs } from '../src/marketBrief/PositioningPlanTypes.js';
import type { MarketBrief, MarketBriefDecision, DataQualityReport } from '../src/marketBrief/types.js';
import { MarketBriefService } from '../src/marketBrief/MarketBriefService.js';
import { BinanceMarketBriefDataProvider, type SdkFuturesClient } from '../src/marketBrief/MarketBriefDataProvider.js';
import type { SetupMap, SetupScenario } from '../src/decision/SetupTypes.js';
import { SetupLedger } from '../src/decision/SetupLedger.js';
import { costAdjustedRr, type CostRates } from '../src/risk/rrProfile.js';
import { sizePosition } from '../src/risk/positionSizer.js';
import type { ContractSpec } from '../src/risk/contractSpec.js';
import type { RiskLimits } from '../src/risk/riskConfig.js';

const NOW = 1_760_000_000_000; // fixed epoch so all expectations are deterministic

const quality: DataQualityReport = {
  status: 'VALID',
  reasons: [],
  lastTradeAt: NOW - 1_000,
  markPriceAt: NOW - 1_000,
  derivativesAt: NOW - 2_000,
};

const decision: MarketBriefDecision = {
  bias: 'BULLISH',
  action: 'BUY_LONG',
  reasonCodes: ['SETUP_QUALIFIED'],
  confirmedTrigger: '15m rejection of demand + bullish BOS/CHOCH',
  invalidation: '15m acceptance below demand',
  scenarioId: 'pullback-SOLUSDT-LONG-1',
  evaluatedAt: NOW,
};

const scenario: SetupScenario = {
  id: 'pullback-SOLUSDT-LONG-1',
  kind: 'PULLBACK_RETEST',
  direction: 'LONG',
  state: 'TRIGGERED',
  timeframe: '15m',
  entryLow: 100,
  entryHigh: 101,
  stopLoss: 98,
  target1: 105,
  target2: 108,
  trigger: '15m rejection of demand + bullish BOS/CHOCH',
  invalidation: '15m acceptance below demand',
  flowHypothesis: 'initiative buy-flow hypothesis with OI expansion',
  expectedMove: { minMinutes: 15, maxMinutes: 180, thesisExpiryMinutes: 240, distanceAtr: 2 },
  sourceTime: NOW - 10 * 60_000,
  rewardRisk: 3.5,
};

const setupMap: SetupMap = {
  symbol: 'SOLUSDT',
  generatedAt: NOW,
  mark: 100.5,
  state: 'TRIGGERED',
  bias: 'BULLISH',
  regime: 'TRENDING',
  volatility: 'MEDIUM',
  positionPct: 50,
  location: 'EQUILIBRIUM',
  htfTrend: 'BULLISH',
  ltfTrend: 'BULLISH',
  lastBreak: null,
  nearestUpperLiquidity: 105,
  nearestLowerLiquidity: 98,
  crowding: null,
  openInterestExpansion: null,
  takerAggressionRatio: null,
  scenarios: [scenario],
  noTradeReasons: [],
};

const brief: Pick<MarketBrief, 'symbol' | 'generatedAt' | 'dataQuality' | 'decision'> = {
  symbol: 'SOLUSDT',
  generatedAt: NOW,
  dataQuality: quality,
  decision,
};

const spec: ContractSpec = {
  symbol: 'SOLUSDT',
  lotSize: 0.1,
  minQuantity: 0.1,
  maxQuantity: 1e9,
  minNotional: 5,
  tickSize: 0.01,
  maxLeverage: 75,
};

const limits: RiskLimits = {
  maxRiskPerTradePercent: 1,
  maxLeverage: 20,
  minLeverage: 1,
  maxDailyLossPercent: 10,
  maxDrawdownPercent: 25,
  maxLossStreak: 3,
  maxConcurrentPositions: 3,
  maxSymbolExposurePercent: 20,
  maxPortfolioGrossExposurePercent: 100,
  maxCorrelatedExposurePercent: 50,
  maxNotionalPerTrade: 100_000,
  minRiskRewardRatio: 1.5,
  feeRateTaker: 0.0005,
  slippageBufferRate: 0.0005,
};

const sizing: PlanSizingInputs = {
  equity: 10_000,
  availableMargin: 5_000,
  requestedLeverage: 10,
  fundingRate: 0.0001,
  spec,
  limits,
};

const COSTS: CostRates = { feeRate: 0.0005, slippageRate: 0.0005 };

describe('PositioningPlanBuilder', () => {
  it('builds an actionable BUY_LONG plan with sizer-exact risk and a readable narrative', () => {
    const plan = new PositioningPlanBuilder(COSTS).build({ brief, setupMap, sizing, now: NOW });

    assert.equal(plan.schemaVersion, 1);
    assert.equal(plan.action, 'BUY_LONG');
    assert.equal(plan.mark, 100.5);
    assert.deepEqual(plan.noTradeReasons, []);

    assert.ok(plan.execution);
    assert.equal(plan.execution.setupId, scenario.id);
    assert.equal(plan.execution.direction, 'LONG');
    assert.equal(plan.execution.takeProfit1, 105);
    assert.equal(plan.execution.takeProfit2, 108);
    // worst-case entry for a long is the top of the zone
    const worstEntry = 101;
    assert.ok(Math.abs(plan.execution.grossRewardRisk - (105 - worstEntry) / (worstEntry - 98)) < 1e-9);
    const expectedEffective = costAdjustedRr(
      { entry: worstEntry, stopLoss: 98, takeProfit: 105, side: 'LONG', fundingRate: 0.0001, fundingIntervals: 3 },
      COSTS,
    );
    assert.ok(Math.abs(plan.execution.costAdjustedRewardRisk - expectedEffective) < 1e-9);

    // risk block must match sizePosition() exactly on identical inputs
    assert.ok(plan.risk);
    assert.equal(plan.risk.sized, true);
    const expected = sizePosition({
      equity: 10_000, availableMargin: 5_000, direction: 'LONG', entry: 101, stop: 98,
      requestedLeverage: 10, fundingRate: 0.0001, spec, limits, circuitMultiplier: 1,
    });
    assert.equal(expected.ok, true);
    assert.equal(plan.risk.quantity, expected.quantity);
    assert.equal(plan.risk.notional, expected.notional);
    assert.equal(plan.risk.riskAmount, expected.riskAmount);
    assert.equal(plan.risk.marginRequired, expected.marginRequired);
    assert.ok(Math.abs(plan.risk.riskBudget - 100) < 1e-9); // 1% of 10k

    // narrative carries the computed facts, never NaN/undefined
    assert.ok(plan.narrative.includes('POSITIONING PLAN - SOLUSDT'));
    assert.ok(plan.narrative.includes('BUY LONG'));
    assert.ok(plan.narrative.includes('Entry zone: 100.00 - 101.00'));
    assert.ok(plan.narrative.includes('Stop: 98.00'));
    assert.ok(plan.narrative.includes('TP1 105.00'));
    assert.ok(plan.narrative.includes('Risk budget: $100.00'));
    assert.ok(!plan.narrative.includes('NaN'));
    assert.ok(!plan.narrative.includes('undefined'));

    // schema round-trip
    assert.doesNotThrow(() => positioningPlanSchema.parse(plan));
  });

  it('surfaces ledger lifecycle (thesis expiry, entry state) on the plan', () => {
    const atr = 1;
    const { map: ledged } = new SetupLedger().apply(setupMap, atr);
    const plan = new PositioningPlanBuilder(COSTS).build({ brief, setupMap: ledged, now: NOW });

    assert.ok(plan.execution);
    // ledger pins expiry at origin + thesisExpiryMinutes (origin is sourceTime, earlier than NOW)
    const expectedExpiry = scenario.sourceTime + scenario.expectedMove.thesisExpiryMinutes * 60_000;
    assert.equal(plan.execution.thesisExpiresAt, expectedExpiry);
    assert.equal(plan.execution.entryState, 'IN_ENTRY_ZONE'); // mark 100.5 inside [100, 101]
    // the frozen levels survive into the plan
    assert.equal(plan.execution.entryLow, 100);
    assert.equal(plan.execution.entryHigh, 101);
  });

  it('produces a STAND_ASIDE plan with reasons when the gate blocks the trade, levels still visible', () => {
    const blocked: MarketBriefDecision = { ...decision, action: 'NO_TRADE', reasonCodes: ['INSUFFICIENT_CONFIRMATION'] };
    const plan = new PositioningPlanBuilder(COSTS).build({
      brief: { ...brief, decision: blocked }, setupMap, sizing, now: NOW,
    });

    assert.equal(plan.action, 'STAND_ASIDE');
    assert.ok(plan.noTradeReasons.includes('INSUFFICIENT_CONFIRMATION'));
    // the setup still exists, so its levels stay on the plan for the human to read
    assert.ok(plan.execution);
    assert.equal(plan.execution.entryLow, 100);
    // sizing is intentionally not run against a blocked trade
    assert.equal(plan.risk, null);
    assert.ok(plan.notes.some((n) => n.includes('Sizing skipped')));
    assert.ok(plan.narrative.includes('WHY STAND ASIDE'));
    assert.ok(!plan.narrative.includes('NaN'));
  });

  it('reports the sizer rejection instead of a size when the risk budget cannot fund the setup', () => {
    const tiny: PlanSizingInputs = { ...sizing, equity: 100 }; // 1% of 100 = $1 budget
    const highMinNotional: ContractSpec = { ...spec, minNotional: 100 };
    const plan = new PositioningPlanBuilder(COSTS).build({
      brief, setupMap, sizing: { ...tiny, spec: highMinNotional }, now: NOW,
    });

    assert.equal(plan.action, 'BUY_LONG');
    assert.ok(plan.risk);
    assert.equal(plan.risk.sized, false);
    assert.ok(plan.risk.rejection && plan.risk.rejection.length > 0);
    assert.ok(plan.notes.some((n) => n.includes('Sizing rejected')));
    assert.ok(plan.managementRules.some((r) => r.includes('trade nothing')));
  });

  it('stays informational (no risk block, notes added) when no sizing inputs are provided', () => {
    const plan = new PositioningPlanBuilder(COSTS).build({ brief, setupMap, now: NOW });

    assert.equal(plan.action, 'BUY_LONG');
    assert.equal(plan.risk, null);
    assert.ok(plan.notes.some((n) => n.includes('Sizing skipped')));
    assert.ok(plan.execution);
    assert.ok(plan.narrative.includes('Not sized'));
  });

  it('degrades gracefully on INVALID data: no setup map, no execution, mark null', () => {
    const invalidQuality: DataQualityReport = { ...quality, status: 'INVALID', reasons: ['stale last trade'] };
    const invalidDecision: MarketBriefDecision = {
      bias: 'MIXED', action: 'NO_TRADE', reasonCodes: ['DATA_QUALITY_BLOCKED', 'stale last trade'], evaluatedAt: NOW,
    };
    const plan = new PositioningPlanBuilder(COSTS).build({
      brief: { ...brief, dataQuality: invalidQuality, decision: invalidDecision }, setupMap: null, now: NOW,
    });

    assert.equal(plan.action, 'STAND_ASIDE');
    assert.equal(plan.execution, null);
    assert.equal(plan.mark, null);
    assert.equal(plan.risk, null);
    assert.ok(plan.noTradeReasons.includes('DATA_QUALITY_BLOCKED'));
    assert.ok(plan.narrative.includes('No admissible setup'));
  });
});

describe('PositioningPlanFormatter', () => {
  it('renders a Telegram HTML card with the computed levels and no placeholders', () => {
    const plan = new PositioningPlanBuilder(COSTS).build({ brief, setupMap, sizing, now: NOW });
    const card = formatPositioningPlanCard(plan);

    assert.ok(card.includes('SOLUSDT'));
    assert.ok(card.includes('BUY LONG'));
    assert.ok(card.includes('105.00'));
    assert.ok(card.includes('<b>'));
    assert.ok(!card.includes('undefined'));
    assert.ok(!card.includes('NaN'));
  });
});

describe('MarketBriefService.generatePositioningPlan', () => {
  it('runs the full pipeline (provider -> setup engine -> ledger -> gate -> plan) on mocked exchange data', async () => {
    const baseTime = 1_700_000_000_000;
    const now = baseTime + 100 * 900_000 + 300_000;

    const generateBars = (count: number, spanMs: number) =>
      Array.from({ length: count }, (_, i) => ({
        openTime: baseTime + i * spanMs,
        open: 100 + i * 0.1,
        high: 101 + i * 0.1,
        low: 99 + i * 0.1,
        close: 100.5 + i * 0.1,
        volume: 1000,
      }));

    const mockKlines: Record<string, any[]> = {
      '5m': generateBars(100, 300_000),
      '15m': generateBars(100, 900_000),
      '1h': generateBars(50, 3_600_000),
      '4h': generateBars(30, 14_400_000),
    };

    const mockClient: SdkFuturesClient = {
      market: {
        klines: async (_s, tf) => mockKlines[tf] ?? [],
        ticker24hr: async () => ({ lastPrice: '110.5', priceChangePercent: '5.2', highPrice: '112.0', lowPrice: '98.0', closeTime: now }),
        depth: async () => ({ bids: [['110.4', '10']], asks: [['110.6', '10']] }),
      },
      data: {
        premiumIndex: async () => ({ markPrice: '110.5', indexPrice: '110.45', lastFundingRate: '0.0001', nextFundingTime: now + 3600000, time: now }),
        openInterest: async () => ({ openInterest: '80000' }),
        openInterestHist: async () => [{ sumOpenInterest: '75000', timestamp: now - 900000 }, { sumOpenInterest: '80000', timestamp: now }],
        globalLongShortAccountRatio: async () => [{ longShortRatio: '1.25', timestamp: now }],
        topLongShortAccountRatio: async () => [{ longShortRatio: '1.40', timestamp: now }],
        topLongShortPositionRatio: async () => [{ longShortRatio: '1.30', timestamp: now }],
        takerLongShortRatio: async (_s, period) => [{ period, buyVol: '6000', sellVol: '4000', buySellRatio: '1.5', timestamp: now }],
      },
    };

    const provider = new BinanceMarketBriefDataProvider(mockClient);
    const service = new MarketBriefService(provider);

    const unsized = await service.generatePositioningPlan('SOLUSDT', undefined, now);
    assert.equal(unsized.schemaVersion, 1);
    assert.equal(unsized.symbol, 'SOLUSDT');
    assert.equal(unsized.generatedAt, now);
    assert.equal(unsized.dataQuality.status, 'VALID');
    assert.ok(unsized.mark !== null);
    assert.ok(['BUY_LONG', 'SELL_SHORT', 'STAND_ASIDE'].includes(unsized.action));
    assert.equal(unsized.risk, null);
    assert.ok(unsized.narrative.length > 0);
    assert.ok(!unsized.narrative.includes('NaN'));
    assert.doesNotThrow(() => positioningPlanSchema.parse(unsized));

    const sized = await service.generatePositioningPlan('SOLUSDT', sizing, now);
    // if the gate qualified a setup, sizing must have run; a stand-aside plan stays unsized by design
    if (sized.action !== 'STAND_ASIDE') {
      assert.ok(sized.risk !== null);
      assert.ok(sized.risk.sized === true || (sized.risk.rejection && sized.risk.rejection.length > 0));
    } else {
      assert.equal(sized.risk, null);
    }
    assert.ok(sized.narrative.length > 0);
    assert.doesNotThrow(() => positioningPlanSchema.parse(sized));
  });

  it('keeps generateBrief() behaviour unchanged (ledger-free path)', async () => {
    const baseTime = 1_700_000_000_000;
    const now = baseTime + 100 * 900_000 + 300_000;
    const generateBars = (count: number, spanMs: number) =>
      Array.from({ length: count }, (_, i) => ({
        openTime: baseTime + i * spanMs,
        open: 100 + i * 0.1,
        high: 101 + i * 0.1,
        low: 99 + i * 0.1,
        close: 100.5 + i * 0.1,
        volume: 1000,
      }));

    const mockKlines: Record<string, any[]> = {
      '5m': generateBars(100, 300_000),
      '15m': generateBars(100, 900_000),
      '1h': generateBars(50, 3_600_000),
      '4h': generateBars(30, 14_400_000),
    };

    const mockClient: SdkFuturesClient = {
      market: {
        klines: async (_s, tf) => mockKlines[tf] ?? [],
        ticker24hr: async () => ({ lastPrice: '110.5', priceChangePercent: '5.2', highPrice: '112.0', lowPrice: '98.0', closeTime: now }),
        depth: async () => ({ bids: [['110.4', '10']], asks: [['110.6', '10']] }),
      },
      data: {
        premiumIndex: async () => ({ markPrice: '110.5', indexPrice: '110.45', lastFundingRate: '0.0001', nextFundingTime: now + 3600000, time: now }),
        openInterest: async () => ({ openInterest: '80000' }),
        openInterestHist: async () => [{ sumOpenInterest: '75000', timestamp: now - 900000 }, { sumOpenInterest: '80000', timestamp: now }],
        globalLongShortAccountRatio: async () => [{ longShortRatio: '1.25', timestamp: now }],
        topLongShortAccountRatio: async () => [{ longShortRatio: '1.40', timestamp: now }],
        topLongShortPositionRatio: async () => [{ longShortRatio: '1.30', timestamp: now }],
        takerLongShortRatio: async (_s, period) => [{ period, buyVol: '6000', sellVol: '4000', buySellRatio: '1.5', timestamp: now }],
      },
    };

    const service = new MarketBriefService(new BinanceMarketBriefDataProvider(mockClient));
    const briefOut = await service.generateBrief('SOLUSDT', now);
    assert.equal(briefOut.schemaVersion, 1);
    assert.equal(briefOut.dataQuality.status, 'VALID');
    assert.ok(['BUY_LONG', 'SELL_SHORT', 'NO_TRADE'].includes(briefOut.decision.action));
  });
});
