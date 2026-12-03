import { MarketStateBuilder } from '../market/MarketStateBuilder.js';
import { buildSetupMap } from '../decision/SetupEngine.js';
import { annotateSetupMap } from '../decision/SetupPipeline.js';
import { SetupLedger } from '../decision/SetupLedger.js';
import type { SetupMap } from '../decision/SetupTypes.js';
import type { CostRates } from '../risk/rrProfile.js';
import type { MarketState, MarketStateInput } from '../market/types.js';
import {
  BinanceMarketBriefDataProvider,
  type MarketBriefRawData,
} from './MarketBriefDataProvider.js';
import { assessBriefSafety } from './MarketBriefSafety.js';
import { evaluateBriefDecision } from './MarketBriefDecision.js';
import { marketBriefSchema } from './schemas.js';
import { PositioningPlanBuilder } from './PositioningPlanBuilder.js';
import type { PlanSizingInputs, PositioningPlan } from './PositioningPlanTypes.js';
import type { MarketBrief } from './types.js';

export const DEFAULT_BRIEF_COSTS: CostRates = {
  feeRate: 0.0005, // 5 bps standard taker fee
  slippageRate: 0.0005, // 5 bps conservative baseline slippage
};

// Converts normalized raw exchange data into MarketState input
function buildStateInput(raw: MarketBriefRawData, now: number): MarketStateInput {
  return {
    symbol: raw.symbol,
    mark: raw.overview.markPrice ?? raw.overview.lastPrice ?? 0,
    fundingRate: raw.derivatives.fundingRate ?? 0,
    candles: raw.confirmedSeries['15m'],
    candlesByTimeframe: {
      '15m': raw.confirmedSeries['15m'],
      '1h': raw.confirmedSeries['1h'],
      '4h': raw.confirmedSeries['4h'],
    },
    derivatives: {
      asOf: now,
      openInterest: raw.derivatives.openInterest,
      openInterestChangePct: raw.derivatives.openInterestChangePct,
      globalLongShortRatio: raw.derivatives.globalLongShortRatio,
      topTraderAccountLongShortRatio: raw.derivatives.topTraderAccountLongShortRatio,
      topTraderPositionLongShortRatio: raw.derivatives.topTraderPositionLongShortRatio,
      takerBuySellRatio: raw.derivatives.takerFlowByPeriod['15m']?.buySellRatio ?? null,
      takerVolumeImbalance: null,
      orderBookImbalance: null,
      spreadBps: raw.derivatives.spreadBps,
      basisPct: null,
    },
  };
}

export class MarketBriefService {
  private readonly provider: BinanceMarketBriefDataProvider;
  private readonly stateBuilder: MarketStateBuilder;
  private readonly costs: CostRates;
  private readonly ledger: SetupLedger;
  private readonly planBuilder: PositioningPlanBuilder;

  constructor(
    provider?: BinanceMarketBriefDataProvider,
    stateBuilder?: MarketStateBuilder,
    costs: CostRates = DEFAULT_BRIEF_COSTS
  ) {
    this.provider = provider ?? new BinanceMarketBriefDataProvider();
    this.stateBuilder = stateBuilder ?? new MarketStateBuilder();
    this.costs = costs;
    this.ledger = new SetupLedger();
    this.planBuilder = new PositioningPlanBuilder(costs);
  }

  async generateBrief(symbol: string, now: number = Date.now()): Promise<MarketBrief> {
    const raw = await this.provider.getSnapshot(symbol, now);
    const safety = assessBriefSafety(raw, now);

    let state: MarketState | null = null;
    let setupMap: ReturnType<typeof annotateSetupMap> | null = null;

    if (safety.status !== 'INVALID') {
      const input = buildStateInput(raw, now);
      state = this.stateBuilder.build(input);
      const rawMap = buildSetupMap(state);
      setupMap = annotateSetupMap(state, rawMap, undefined, this.costs);
    }

    const { decision, levels, scenarios } = evaluateBriefDecision(safety, state, setupMap, now);

    const brief: MarketBrief = {
      schemaVersion: 1,
      briefId: `brief_${symbol}_${now}`,
      symbol,
      generatedAt: now,
      dataQuality: safety,
      market: raw.overview,
      timeframes: raw.candleViews,
      derivatives: raw.derivatives,
      decision,
      levels,
      scenarios,
    };

    return marketBriefSchema.parse(brief) as MarketBrief;
  }

  /**
   * Builds a human-readable, risk-quantified PositioningPlan for one symbol.
   *
   * Runs the same deterministic pipeline as generateBrief(), plus the SetupLedger so scenarios get
   * a persistent identity, lifecycle (entry state, thesis expiry) and frozen levels before the
   * quality gate annotates them — the order documented on SetupPipeline. Passing `sizing`
   * (equity, margin, contract spec, risk limits) runs sizePosition() on the worst-case fill in the
   * entry zone; without it the plan still carries levels and cost-adjusted R:R, just no size.
   *
   * The ledger is instance state: on a long-lived service, scenario ids, expiry and tombstones
   * persist across calls for the same symbol, so the plan sees the same lifecycle the runtime does.
   * generateBrief() stays ledger-free and byte-for-byte unchanged for existing consumers.
   */
  async generatePositioningPlan(
    symbol: string,
    sizing?: PlanSizingInputs,
    now: number = Date.now()
  ): Promise<PositioningPlan> {
    const raw = await this.provider.getSnapshot(symbol, now);
    const safety = assessBriefSafety(raw, now);

    let state: MarketState | null = null;
    let setupMap: SetupMap | null = null;

    if (safety.status !== 'INVALID') {
      const input = buildStateInput(raw, now);
      state = this.stateBuilder.build(input);
      const rawMap = buildSetupMap(state);
      const atr15 = state.timeframes['15m'].atr14 ?? 0;
      const { map: ledged } = this.ledger.apply(rawMap, atr15);
      setupMap = annotateSetupMap(state, ledged, undefined, this.costs);
    }

    const { decision } = evaluateBriefDecision(safety, state, setupMap, now);

    // Default the funding input to the live snapshot rate so sized plans carry real carry costs
    // without the caller having to wire it through; an explicit input always wins.
    const resolvedSizing: PlanSizingInputs | undefined = sizing
      ? { ...sizing, fundingRate: sizing.fundingRate ?? raw.derivatives.fundingRate ?? undefined }
      : undefined;

    return this.planBuilder.build({
      brief: {
        symbol,
        generatedAt: now,
        dataQuality: safety,
        decision,
      },
      setupMap,
      sizing: resolvedSizing,
      now,
    });
  }
}
