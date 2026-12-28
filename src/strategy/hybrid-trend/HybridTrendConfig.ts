import { z } from 'zod';
import type { AdditionPolicy } from './types.js';

const DEFAULT_PRIORITY_SYMBOLS = ['ETHUSDT', 'SOLUSDT'] as const;

const RegimeThresholdsSchema = z.object({
  entryThreshold: z.number().min(1).max(100).default(75),
  directionalThreshold: z.number().min(1).max(100).default(65),
  remainThreshold: z.number().min(1).max(100).default(65),
  exitThreshold: z.number().min(0).max(99).default(60),
  confirmationCandles: z.number().int().min(1).default(2),
});

const LiquidationThresholdsSchema = z.object({
  warningDistancePct: z.number().positive().default(15),
  criticalDistancePct: z.number().positive().default(10),
  emergencyDistancePct: z.number().positive().default(5),
});

const normalizeSymbol = (raw: string): string => raw.trim().toUpperCase();

export const HybridTrendConfigSchema = z.object({
  symbols: z.array(z.string().min(1).transform(normalizeSymbol)).min(1),
  prioritySymbols: z.array(z.string().min(1).transform(normalizeSymbol)).default([...DEFAULT_PRIORITY_SYMBOLS]),
  maxLeverage: z.number().min(1).max(5).default(5),
  marginMode: z.literal('ISOLATED').default('ISOLATED'),
  additionPolicy: z.enum(['AVERAGING_ONLY', 'PYRAMIDING_ONLY', 'HYBRID_SELECTED']).default('HYBRID_SELECTED'),
  maxAdditions: z.number().int().min(0).max(2).default(2),
  maxTradeRiskPct: z.number().positive().max(5).default(1.0),
  maxPortfolioRiskPct: z.number().positive().max(10).default(1.5),
  targetNetReturnPct: z.number().positive().default(10),
  partialClosePct: z.number().gt(0).lt(100).default(80),
  runnerPct: z.number().gt(0).lt(100).default(20),
  trailingAtrMultiple: z.number().positive().default(2.0),
  postOnly: z.boolean().default(true),
  regime: RegimeThresholdsSchema.default({}),
  liquidation: LiquidationThresholdsSchema.default({}),
}).superRefine((cfg, ctx) => {
  if (cfg.regime.exitThreshold >= cfg.regime.remainThreshold) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['regime', 'exitThreshold'], message: 'exitThreshold must be below remainThreshold' });
  }
  if (cfg.regime.remainThreshold > cfg.regime.entryThreshold) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['regime', 'remainThreshold'], message: 'remainThreshold must not exceed entryThreshold' });
  }
  if (Math.abs(cfg.partialClosePct + cfg.runnerPct - 100) > 1e-9) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['runnerPct'], message: 'partialClosePct + runnerPct must equal 100' });
  }
  if (!(cfg.liquidation.emergencyDistancePct < cfg.liquidation.criticalDistancePct && cfg.liquidation.criticalDistancePct < cfg.liquidation.warningDistancePct)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['liquidation'], message: 'liquidation thresholds must satisfy emergency < critical < warning' });
  }
});

export type HybridTrendConfig = z.infer<typeof HybridTrendConfigSchema> & {
  additionPolicy: AdditionPolicy;
};

export const DEFAULT_HYBRID_TREND_CONFIG: HybridTrendConfig = HybridTrendConfigSchema.parse({
  symbols: ['ETHUSDT', 'SOLUSDT'],
});

/** Validates and normalizes a HYBRID-TREND configuration for any USD-M symbol universe. */
export function parseHybridTrendConfig(input: unknown): HybridTrendConfig {
  return HybridTrendConfigSchema.parse(input);
}

/** Orders candidate symbols with configured priority symbols first, deduplicating case-insensitively. */
export function orderSymbolsByPriority(
  symbols: readonly string[],
  priority: readonly string[] = DEFAULT_PRIORITY_SYMBOLS,
): string[] {
  const unique = new Set(symbols.map(normalizeSymbol).filter(Boolean));
  const ordered: string[] = [];
  for (const sym of priority.map(normalizeSymbol)) {
    if (unique.delete(sym)) ordered.push(sym);
  }
  for (const sym of unique) ordered.push(sym);
  return ordered;
}
