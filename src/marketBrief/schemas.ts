import { z } from 'zod';

export const dataQualityStatusSchema = z.enum(['VALID', 'DEGRADED', 'INVALID']);
export const marketBiasSchema = z.enum(['BULLISH', 'BEARISH', 'MIXED']);
export const briefActionSchema = z.enum(['BUY_LONG', 'SELL_SHORT', 'NO_TRADE']);
export const briefTimeframeSchema = z.enum(['5m', '15m', '1h', '4h']);

export const dataQualityReportSchema = z.object({
  status: dataQualityStatusSchema,
  reasons: z.array(z.string()),
  lastTradeAt: z.number().nullable(),
  markPriceAt: z.number().nullable(),
  derivativesAt: z.number().nullable(),
});

export const marketOverviewSchema = z.object({
  lastPrice: z.number().nullable(),
  markPrice: z.number().nullable(),
  indexPrice: z.number().nullable(),
  change24hPct: z.number().nullable(),
  high24h: z.number().nullable(),
  low24h: z.number().nullable(),
});

export const confirmedBarSchema = z.object({
  openTime: z.number(),
  closeTime: z.number(),
  open: z.number(),
  high: z.number(),
  low: z.number(),
  close: z.number(),
  volume: z.number(),
});

export const formingBarSchema = z.object({
  openTime: z.number(),
  open: z.number(),
  high: z.number(),
  low: z.number(),
  latestPrice: z.number(),
  volume: z.number(),
  updatedAt: z.number(),
});

export const candleViewSchema = z.object({
  timeframe: briefTimeframeSchema,
  confirmed: confirmedBarSchema.nullable(),
  forming: formingBarSchema.nullable(),
  bias: z.enum(['BULLISH', 'BEARISH', 'MIXED', 'UNKNOWN']),
});

export const takerFlowBucketSchema = z.object({
  period: z.string(),
  buyVolume: z.number().nullable(),
  sellVolume: z.number().nullable(),
  buySellRatio: z.number().nullable(),
  timestamp: z.number(),
});

export const multiPeriodDerivativesSchema = z.object({
  fundingRate: z.number().nullable(),
  nextFundingAt: z.number().nullable(),
  openInterest: z.number().nullable(),
  openInterestChangePct: z.number().nullable(),
  globalLongShortRatio: z.number().nullable(),
  topTraderAccountLongShortRatio: z.number().nullable(),
  topTraderPositionLongShortRatio: z.number().nullable(),
  spreadBps: z.number().nullable(),
  takerFlowByPeriod: z.record(takerFlowBucketSchema),
});

export const marketBriefDecisionSchema = z.object({
  bias: marketBiasSchema,
  action: briefActionSchema,
  reasonCodes: z.array(z.string()),
  confirmedTrigger: z.string().optional(),
  invalidation: z.string().optional(),
  scenarioId: z.string().optional(),
  evaluatedAt: z.number(),
});

export const deterministicLevelsSchema = z.object({
  support: z.tuple([z.number(), z.number()]).nullable(),
  resistance: z.tuple([z.number(), z.number()]).nullable(),
  equilibrium: z.number().nullable().optional(),
});

export const conditionalScenarioSummarySchema = z.object({
  bullishCondition: z.string(),
  bearishCondition: z.string(),
});

export const marketBriefSchema = z.object({
  schemaVersion: z.literal(1),
  briefId: z.string(),
  symbol: z.string(),
  generatedAt: z.number(),
  dataQuality: dataQualityReportSchema,
  market: marketOverviewSchema,
  timeframes: z.object({
    '5m': candleViewSchema,
    '15m': candleViewSchema,
    '1h': candleViewSchema,
    '4h': candleViewSchema,
  }),
  derivatives: multiPeriodDerivativesSchema,
  decision: marketBriefDecisionSchema,
  levels: deterministicLevelsSchema,
  scenarios: conditionalScenarioSummarySchema,
  changesSincePrevious: z.array(z.string()).optional(),
});

// Schema for constrained Ollama narrative synthesis
export const briefNarrativeSchema = z.object({
  summary: z.string(),
  bullishConditions: z.array(z.string()),
  bearishConditions: z.array(z.string()),
  unresolvedConflicts: z.array(z.string()),
  dataLimitations: z.array(z.string()),
});

// ---- Positioning plan (human-readable, risk-quantified execution plan) ----

export const planActionSchema = z.enum(['BUY_LONG', 'SELL_SHORT', 'STAND_ASIDE']);

export const positioningPlanExecutionSchema = z.object({
  setupId: z.string(),
  kind: z.enum(['BREAKOUT_RETEST', 'PULLBACK_RETEST', 'LIQUIDITY_SWEEP']),
  state: z.enum(['FORMING', 'ARMED', 'TRIGGERED']),
  direction: z.enum(['LONG', 'SHORT']),
  entryLow: z.number(),
  entryHigh: z.number(),
  stopLoss: z.number(),
  takeProfit1: z.number(),
  takeProfit2: z.number().optional(),
  grossRewardRisk: z.number(),
  costAdjustedRewardRisk: z.number(),
  costInR: z.number(),
  breakevenWinRate: z.number(),
  trigger: z.string(),
  invalidation: z.string(),
  flowHypothesis: z.string(),
  thesisExpiresAt: z.number().nullable(),
  entryState: z.enum(['WAITING_ENTRY', 'IN_ENTRY_ZONE', 'ENTRY_MISSED']).nullable(),
  expectedMoveWindow: z.object({
    minMinutes: z.number(),
    maxMinutes: z.number(),
  }).nullable(),
});

export const positioningPlanRiskSchema = z.object({
  sized: z.boolean(),
  rejection: z.string().optional(),
  equity: z.number(),
  riskBudget: z.number(),
  riskBudgetPct: z.number(),
  quantity: z.number(),
  notional: z.number(),
  marginRequired: z.number(),
  leverage: z.number(),
  riskAmount: z.number(),
  riskAmountPct: z.number(),
  effectiveRiskPerUnit: z.number(),
  feePerUnit: z.number(),
  fundingPerUnit: z.number(),
  warnings: z.array(z.string()),
});

export const positioningPlanSchema = z.object({
  schemaVersion: z.literal(1),
  planId: z.string(),
  symbol: z.string(),
  generatedAt: z.number(),
  action: planActionSchema,
  bias: marketBiasSchema,
  dataQuality: dataQualityReportSchema,
  mark: z.number().nullable(),
  decision: marketBriefDecisionSchema,
  execution: positioningPlanExecutionSchema.nullable(),
  risk: positioningPlanRiskSchema.nullable(),
  managementRules: z.array(z.string()),
  noTradeReasons: z.array(z.string()),
  notes: z.array(z.string()),
  narrative: z.string(),
});
