import { roundPrice, roundStopPrice } from '../../binance/symbolRules.js';
import type { MarketState } from '../../market/types.js';
import type { Side } from '../../types.js';
import type { HybridTrendConfig } from './HybridTrendConfig.js';
import type { HybridDecisionResult } from './types.js';

export type EntryLevelSource = 'EMA21' | 'ZONE' | 'VWAP';

export interface TrendEntryInput {
  state: MarketState | undefined;
  config: HybridTrendConfig;
  confirmed15m?: boolean;
  stopAtrMultiple?: number;
  now?: number;
}

export interface TrendEntryEvaluation {
  decision: HybridDecisionResult;
  entryPrice: number | null;
  stopPrice: number | null;
  levelSource: EntryLevelSource | null;
}

const DEFAULT_STOP_ATR_MULTIPLE = 1.0;

function noTrade(symbol: string, reasons: string[], now: number, state?: MarketState): TrendEntryEvaluation {
  const hr = state?.hybridRegime;
  const dirScore = hr ? Math.max(hr.bullScore, hr.bearScore) : 0;
  return {
    decision: {
      symbol,
      decision: 'NO_TRADE',
      direction: null,
      regime: hr?.regime ?? 'UNCERTAIN',
      regimeScore: hr?.score ?? 0,
      directionalScore: dirScore,
      reasons,
      timestamp: now,
    },
    entryPrice: null,
    stopPrice: null,
    levelSource: null,
  };
}

function validateEligibility(state: MarketState, cfg: HybridTrendConfig): { direction: Side; reasons: string[] } {
  const hr = state.hybridRegime!;
  const reasons: string[] = [...hr.vetoes];
  if (hr.regime !== 'TRENDING_BULLISH' && hr.regime !== 'TRENDING_BEARISH') {
    reasons.push('REGIME_NOT_TRENDING');
    return { direction: 'LONG', reasons };
  }
  const direction: Side = hr.regime === 'TRENDING_BULLISH' ? 'LONG' : 'SHORT';
  const dirScore = direction === 'LONG' ? hr.bullScore : hr.bearScore;
  if (hr.score < cfg.regime.entryThreshold) reasons.push('REGIME_SCORE_BELOW_THRESHOLD');
  if (dirScore < cfg.regime.directionalThreshold) reasons.push('DIRECTIONAL_SCORE_BELOW_THRESHOLD');

  const tf4h = state.timeframes['4h'];
  const htfOk = tf4h.ema50 !== null && tf4h.ema200 !== null
    && (direction === 'LONG' ? tf4h.ema50 > tf4h.ema200 : tf4h.ema50 < tf4h.ema200);
  if (!htfOk) reasons.push('HTF_TREND_DISAGREES');

  const expectedSt = direction === 'LONG' ? 'BULLISH' : 'BEARISH';
  if (state.timeframes['1h'].superTrend?.direction !== expectedSt) reasons.push('SUPERTREND_DISAGREES');
  return { direction, reasons };
}

function pickPullbackLevel(state: MarketState, direction: Side): { price: number; source: EntryLevelSource } | null {
  const ema21 = state.timeframes['1h'].ema21;
  if (typeof ema21 === 'number' && Number.isFinite(ema21) && ema21 > 0) return { price: ema21, source: 'EMA21' };
  const targetType = direction === 'LONG' ? 'DEMAND' : 'SUPPLY';
  const freshZone = (state.zoneLedger ?? []).find((z) => z.type === targetType && (z.state === 'FRESH' || z.state === 'TESTED'));
  if (freshZone) return { price: direction === 'LONG' ? freshZone.high : freshZone.low, source: 'ZONE' };
  const vwap = state.timeframes['1h'].vwap;
  if (typeof vwap === 'number' && Number.isFinite(vwap) && vwap > 0) return { price: vwap, source: 'VWAP' };
  return null;
}

function computeStopPrice(state: MarketState, direction: Side, entryPrice: number, atrMultiple: number): number | null {
  const atr15 = state.timeframes['15m'].atr14;
  if (atr15 === null || !(atr15 > 0)) return null;
  const ltfSwing = direction === 'LONG' ? state.ltfStructure.protectedLow?.price : state.ltfStructure.protectedHigh?.price;
  const htfSwing = direction === 'LONG' ? state.htfStructure.protectedLow?.price : state.htfStructure.protectedHigh?.price;
  const onValidSide = (level: number | undefined): level is number =>
    level !== undefined && level > 0 && (direction === 'LONG' ? level < entryPrice : level > entryPrice);
  // In a strong trend the 15m swing low can sit above a 1H EMA21 limit; fall back to 1H swing or entry-based ATR stop.
  const anchor = onValidSide(ltfSwing) ? ltfSwing : onValidSide(htfSwing) ? htfSwing : entryPrice;
  const rawStop = direction === 'LONG' ? anchor - atrMultiple * atr15 : anchor + atrMultiple * atr15;
  const rounded = roundStopPrice(state.symbol, rawStop, direction === 'LONG' ? 'SELL' : 'BUY');
  return (direction === 'LONG' ? rounded < entryPrice : rounded > entryPrice) ? rounded : null;
}

/** Pure multi-timeframe trend pullback entry evaluator returning a tick-rounded LIMIT setup or NO_TRADE. */
export function evaluateTrendEntry(input: TrendEntryInput): TrendEntryEvaluation {
  const now = input.now ?? Date.now();
  const state = input.state;
  if (!state) return noTrade('', ['DATA_UNAVAILABLE'], now);
  if (!state.hybridRegime) return noTrade(state.symbol, ['REGIME_UNAVAILABLE'], now, state);

  const { direction, reasons } = validateEligibility(state, input.config);
  if (!input.confirmed15m) reasons.push('NO_15M_CONFIRMATION');
  if (reasons.length > 0) return noTrade(state.symbol, reasons, now, state);

  const level = pickPullbackLevel(state, direction);
  if (!level) return noTrade(state.symbol, ['NO_PULLBACK_LEVEL'], now, state);

  const entryPrice = roundPrice(state.symbol, level.price);
  const stopPrice = computeStopPrice(state, direction, entryPrice, input.stopAtrMultiple ?? DEFAULT_STOP_ATR_MULTIPLE);
  if (stopPrice === null) return noTrade(state.symbol, ['INVALID_STOP_LEVEL'], now, state);

  const hr = state.hybridRegime;
  return {
    decision: {
      symbol: state.symbol,
      decision: 'TRADE',
      direction,
      regime: hr.regime,
      regimeScore: hr.score,
      directionalScore: direction === 'LONG' ? hr.bullScore : hr.bearScore,
      reasons: [`PULLBACK_${level.source}`, 'CONFIRMED_15M'],
      timestamp: now,
    },
    entryPrice,
    stopPrice,
    levelSource: level.source,
  };
}
