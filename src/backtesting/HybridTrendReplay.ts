import { getSymbolRules, roundQty } from '../binance/symbolRules.js';
import { MarketStateBuilder } from '../market/MarketStateBuilder.js';
import type { NativeTimeframe } from '../market/MarketDataTypes.js';
import type { MarketState } from '../market/types.js';
import { applyFill, applyFunding, computeNetPnl, createEmptyCampaign } from '../position/CampaignAccounting.js';
import { evaluateCampaignRisk, liquidationDistancePct } from '../risk/CampaignRiskEvaluator.js';
import { REPLAY_MAINTENANCE_TIERS, isolatedLiquidationPrice } from '../risk/liquidation.js';
import { dec } from '../risk/primitives.js';
import { countAdditions, evaluateAddition } from '../strategy/hybrid-trend/AdditionEvaluator.js';
import { orderSymbolsByPriority, type HybridTrendConfig } from '../strategy/hybrid-trend/HybridTrendConfig.js';
import { is15mConfirmed } from '../strategy/hybrid-trend/HybridTrendStrategy.js';
import { evaluateMilestoneStep, reconcilePartialClose } from '../strategy/hybrid-trend/ProfitMilestoneHandler.js';
import { evaluateTrendEntry } from '../strategy/hybrid-trend/TrendEntryEvaluator.js';
import type { AdditionMode, CampaignRecord } from '../strategy/hybrid-trend/types.js';
import type { Candle, ExitReason, Side } from '../types.js';
import { computeMetrics, type BacktestMetrics } from './BacktestMetrics.js';
import { ExecutionSimulator } from './ExecutionSimulator.js';
import { MarketDataFeed } from './MarketDataFeed.js';
import { pointInTimeDerivatives } from './ReplayService.js';
import type { MetricsPoint } from './archiveDerivatives.js';
import { FIFTEEN_MINUTES_MS, type EquityPoint, type FundingPoint, type HybridExperiment, type ReplayCosts, type ReplayData, type SimTrade } from './types.js';

export interface HybridReplayConfig {
  initialEquity: number;
  experiment: HybridExperiment;
  hybridConfig: HybridTrendConfig;
  costs: ReplayCosts;
  makerFeeBps?: number;
  limitTtlBars?: number;
  postOnly?: boolean;
  funding?: { enabled: boolean; intervalHours: number; rate: number; series?: Record<string, FundingPoint[]> };
  derivatives?: Record<string, MetricsPoint[]>;
  historyBars?: number;
  evalStartMs?: number;
  evalEndMs?: number;
  allocationFraction?: number;
  stopAtrMultiple?: number;
  /** Fraction of maxTradeRiskPct spent on the initial entry (defaults to 1.0 for E1, 0.5 when maxAdditions > 0). */
  initialRiskFraction?: number;
  /** Optional progress logger called periodically during eval steps. */
  onProgress?: (line: string) => void;
}

export interface HybridReplayStats {
  limitsPlaced: number;
  limitsFilled: number;
  limitsExpired: number;
  fillRatePct: number;
  additionsFilled: number;
  milestonesHit: number;
  emergencyExits: number;
  totalFees: number;
  totalFunding: number;
  ema200ReadyAtEvalStart: boolean;
}

export interface HybridReplayResult {
  metrics: BacktestMetrics;
  trades: SimTrade[];
  stats: HybridReplayStats;
}

interface PendingLimit {
  symbol: string;
  kind: 'ENTRY' | 'ADDITION';
  mode?: AdditionMode;
  side: Side;
  limitPrice: number;
  qty: number;
  stopPrice: number;
  allocatedCapital: string;
  expiresAtStep: number;
  regimeScore: number;
  regime: MarketState['regime']['regime'];
}

interface ActiveCampaign {
  campaign: CampaignRecord;
  stopPrice: number;
  initialRisk: number;
  regime: MarketState['regime']['regime'];
  evidenceScore: number;
  targetRunnerQty: number | null;
  openedAt: number;
  fundingPaid: number;
  feesPaid: number;
  slippagePaid: number;
  best: number;
  worst: number;
  last1hAtr: number | null;
  trendReversed: boolean;
}

const TIMEFRAMES: NativeTimeframe[] = ['15m', '1h', '4h'];

export function experimentSpec(experiment: HybridExperiment): {
  policy: 'AVERAGING_ONLY' | 'PYRAMIDING_ONLY' | 'HYBRID_SELECTED';
  maxAdditions: number;
  useDerivatives: boolean;
} {
  switch (experiment) {
    case 'E1': return { policy: 'AVERAGING_ONLY', maxAdditions: 0, useDerivatives: true };
    case 'E2': return { policy: 'AVERAGING_ONLY', maxAdditions: 2, useDerivatives: true };
    case 'E3': return { policy: 'PYRAMIDING_ONLY', maxAdditions: 2, useDerivatives: true };
    case 'E4': return { policy: 'HYBRID_SELECTED', maxAdditions: 2, useDerivatives: true };
    case 'E5': return { policy: 'HYBRID_SELECTED', maxAdditions: 2, useDerivatives: false };
  }
}

function fundingRateAt(cfg: HybridReplayConfig['funding'], symbol: string, at: number): number {
  if (!cfg?.enabled) return 0;
  const series = cfg.series?.[symbol];
  if (!series || series.length === 0) return cfg.rate;
  let rate = series[0]!.rate;
  for (const pt of series) { if (pt.time <= at) rate = pt.rate; else break; }
  return rate;
}

function sizeQty(symbol: string, equity: number, entry: number, stop: number, maxLev: number, allocated: number, riskPct: number): number {
  const stopDist = Math.abs(entry - stop);
  if (!(stopDist > 0) || !(entry > 0) || !(equity > 0)) return 0;
  const byRisk = (equity * (riskPct / 100)) / stopDist;
  const byMargin = (allocated * maxLev) / entry;
  return roundQty(symbol, Math.min(byRisk, byMargin));
}

function openRiskOfActive(active: Map<string, ActiveCampaign>, excludeSymbol?: string): number {
  let sum = 0;
  for (const [sym, ac] of active) {
    if (sym === excludeSymbol) continue;
    const dir = ac.campaign.direction === 'LONG' ? 1 : -1;
    const avg = dec(ac.campaign.weightedAverageEntry).toNumber();
    const rem = dec(ac.campaign.remainingQty).toNumber();
    sum += Math.max(0, (avg - ac.stopPrice) * dir * rem);
  }
  return sum;
}

function equityOf(initialEquity: number, realized: number, active: Map<string, ActiveCampaign>, marks: Record<string, number>): number {
  let upnl = 0;
  for (const [sym, ac] of active) {
    const mark = marks[sym] ?? dec(ac.campaign.weightedAverageEntry).toNumber();
    const dir = ac.campaign.direction === 'LONG' ? 1 : -1;
    const rem = dec(ac.campaign.remainingQty).toNumber();
    upnl += (mark - dec(ac.campaign.weightedAverageEntry).toNumber()) * rem * dir;
  }
  return initialEquity + realized + upnl;
}

function buildStates(feed: MarketDataFeed, builder: MarketStateBuilder, closeTime: number, cfg: HybridReplayConfig, useDeriv: boolean): { states: Record<string, MarketState>; marks: Record<string, number>; c15BySym: Record<string, Candle[]> } {
  const marks: Record<string, number> = {};
  const c15BySym: Record<string, Candle[]> = {};
  const inputs = feed.universe.map((symbol) => {
    const closed15m = feed.closedCandles(symbol, '15m', closeTime, cfg.historyBars ?? 300);
    c15BySym[symbol] = closed15m;
    const candlesByTimeframe: Partial<Record<NativeTimeframe, Candle[]>> = {};
    for (const tf of TIMEFRAMES) {
      const s = feed.closedCandles(symbol, tf, closeTime, cfg.historyBars ?? 300);
      if (s.length > 0) candlesByTimeframe[tf] = s;
    }
    const mark = closed15m.at(-1)?.close ?? 0;
    marks[symbol] = mark;
    const derivatives = useDeriv ? pointInTimeDerivatives(cfg.derivatives?.[symbol], closeTime) : null;
    return { symbol, candles: closed15m, candlesByTimeframe, mark, fundingRate: fundingRateAt(cfg.funding, symbol, closeTime), derivatives };
  });
  return { states: builder.buildAll(inputs), marks, c15BySym };
}

function closeCampaignTrade(ac: ActiveCampaign, exitPrice: number, reason: ExitReason, closedAt: number, fee: number, slippage: number): { trade: SimTrade; realizedDelta: number } {
  const qty = dec(ac.campaign.remainingQty).toNumber();
  const avg = dec(ac.campaign.weightedAverageEntry).toNumber();
  const dir = ac.campaign.direction === 'LONG' ? 1 : -1;
  const gross = (exitPrice - avg) * qty * dir;
  const totalGross = dec(ac.campaign.grossRealizedPnl).plus(dec(gross)).toNumber();
  const totalFees = ac.feesPaid + fee;
  const totalQty = dec(ac.campaign.totalQty).toNumber();
  const trade: SimTrade = {
    symbol: ac.campaign.symbol, strategy: 'HYBRID-TREND', side: ac.campaign.direction,
    entry: avg, exit: totalQty > 0 ? avg + (dir * totalGross) / totalQty : exitPrice,
    qty: totalQty, pnl: totalGross, reason, closedAt, openedAt: ac.openedAt,
    initialRisk: ac.initialRisk, regime: ac.regime, evidenceScore: ac.evidenceScore,
    maeR: ac.initialRisk > 0 ? Math.abs(avg - ac.worst) / ac.initialRisk : null,
    mfeR: ac.initialRisk > 0 ? Math.abs(ac.best - avg) / ac.initialRisk : null,
    fees: Number(totalFees.toFixed(6)), funding: Number(ac.fundingPaid.toFixed(6)), slippage: Number((ac.slippagePaid + slippage).toFixed(6)),
  };
  return { trade, realizedDelta: gross - fee };
}

/** Causal end-to-end HYBRID-TREND campaign replay sharing production evaluators, accounting, risk, and milestone logic. */
export function runHybridTrendReplay(data: ReplayData, cfg: HybridReplayConfig): HybridReplayResult {
  const spec = experimentSpec(cfg.experiment);
  const feed = new MarketDataFeed(data);
  const sim = new ExecutionSimulator(cfg.costs);
  const builder = new MarketStateBuilder();
  const active = new Map<string, ActiveCampaign>();
  const pending = new Map<string, PendingLimit>();
  const trades: SimTrade[] = [];
  const curve: EquityPoint[] = [];
  const stats: HybridReplayStats = {
    limitsPlaced: 0, limitsFilled: 0, limitsExpired: 0, fillRatePct: 0,
    additionsFilled: 0, milestonesHit: 0, emergencyExits: 0, totalFees: 0, totalFunding: 0,
    ema200ReadyAtEvalStart: false,
  };
  const hCfg = cfg.hybridConfig;
  const evalStart = cfg.evalStartMs ?? 0;
  const evalEnd = cfg.evalEndMs ?? Infinity;
  const orderedSymbols = orderSymbolsByPriority(feed.universe, hCfg.prioritySymbols);
  const fundingIntervalMs = (cfg.funding?.intervalHours ?? 8) * 3_600_000;
  const ttlBars = cfg.limitTtlBars ?? 8;
  const postOnly = cfg.postOnly ?? hCfg.postOnly;
  const allocFrac = cfg.allocationFraction ?? 0.2;
  const initialRiskFrac = cfg.initialRiskFraction ?? (spec.maxAdditions > 0 ? 0.5 : 1.0);
  const progressEvery = Math.max(1, Math.floor(feed.stepCount / 10));
  const startedAt = Date.now();
  let realized = 0;
  let investedSteps = 0;
  let checkedWarmup = false;
  let seq = 0;
  const lastMarks: Record<string, number> = {};

  for (let step = 0; step < feed.stepCount; step += 1) {
    const closeTime = feed.stepTime(step);
    const inEval = closeTime >= evalStart && closeTime < evalEnd;

    // 1) Resting limit fills & TTL expiry
    for (const [sym, order] of [...pending]) {
      const bar = feed.barFor(sym, step);
      if (!bar) continue;
      const fill = sim.evaluateRestingLimitFill({ side: order.side, limitPrice: order.limitPrice, bar, qty: order.qty, postOnly, makerFeeBps: cfg.makerFeeBps ?? 2 });
      if (fill) {
        pending.delete(sym);
        stats.limitsFilled += 1;
        realized -= fill.fee;
        stats.totalFees += fill.fee;
        if (order.kind === 'ENTRY') {
          const base = createEmptyCampaign({ campaignId: `h-${++seq}`, symbol: sym, direction: order.side, additionPolicy: spec.policy, allocatedCapital: order.allocatedCapital, leverage: hCfg.maxLeverage, createdAt: bar.openTime });
          const filled = { ...applyFill(base, { fillId: `e-${seq}`, kind: 'ENTRY', side: order.side, price: String(fill.price), qty: String(fill.qty), fee: String(fill.fee), timestamp: bar.openTime }), status: 'OPEN_INITIAL' as const };
          active.set(sym, { campaign: filled, stopPrice: order.stopPrice, initialRisk: Math.abs(fill.price - order.stopPrice), regime: order.regime, evidenceScore: order.regimeScore, targetRunnerQty: null, openedAt: bar.openTime, fundingPaid: 0, feesPaid: fill.fee, slippagePaid: 0, best: fill.price, worst: fill.price, last1hAtr: null, trendReversed: false });
        } else {
          const ac = active.get(sym);
          if (ac) {
            const added = applyFill(ac.campaign, { fillId: `a-${++seq}`, kind: 'ADDITION', side: order.side, price: String(fill.price), qty: String(fill.qty), fee: String(fill.fee), timestamp: bar.openTime });
            ac.campaign = { ...added, status: 'OPEN_INITIAL', lockedAdditionMode: ac.campaign.lockedAdditionMode ?? order.mode ?? null };
            ac.feesPaid += fill.fee;
            ac.stopPrice = order.stopPrice;
            stats.additionsFilled += 1;
          }
        }
      } else if (step >= order.expiresAtStep) {
        pending.delete(sym);
        stats.limitsExpired += 1;
      }
    }

    // 2) Active campaign exits, funding, 5% emergency exit, and 10% milestone / 80-20 runner
    for (const [sym, ac] of [...active]) {
      const bar = feed.barFor(sym, step);
      if (!bar) continue;
      lastMarks[sym] = bar.close;
      const dir = ac.campaign.direction === 'LONG' ? 1 : -1;
      ac.best = dir === 1 ? Math.max(ac.best, bar.high) : Math.min(ac.best, bar.low);
      ac.worst = dir === 1 ? Math.min(ac.worst, bar.low) : Math.max(ac.worst, bar.high);
      const qty = dec(ac.campaign.remainingQty).toNumber();
      const avg = dec(ac.campaign.weightedAverageEntry).toNumber();
      const adverse = dir === 1 ? bar.low : bar.high;
      const liq = isolatedLiquidationPrice({ side: ac.campaign.direction, entry: avg, qty, leverage: hCfg.maxLeverage, tiers: REPLAY_MAINTENANCE_TIERS });
      const dist = liq !== null ? liquidationDistancePct(ac.campaign.direction, adverse, liq) : null;
      if (dist !== null && dist <= hCfg.liquidation.emergencyDistancePct) {
        const quote = sim.exit(ac.campaign.direction, bar.close, qty);
        const closed = closeCampaignTrade(ac, quote.price, 'CLOSE', closeTime, quote.fee, quote.slippage);
        trades.push(closed.trade); realized += closed.realizedDelta; stats.totalFees += quote.fee; stats.emergencyExits += 1;
        active.delete(sym); pending.delete(sym); continue;
      }
      const exit = sim.evaluateExit({ side: ac.campaign.direction, entry: avg, stopLoss: ac.stopPrice, takeProfit: null, leverage: hCfg.maxLeverage, qty, tiers: REPLAY_MAINTENANCE_TIERS }, bar);
      if (exit) {
        const quote = sim.exit(ac.campaign.direction, exit.price, qty);
        const closed = closeCampaignTrade(ac, quote.price, exit.reason, closeTime, quote.fee, quote.slippage);
        trades.push(closed.trade); realized += closed.realizedDelta; stats.totalFees += quote.fee;
        active.delete(sym); pending.delete(sym); continue;
      }
      const rules = getSymbolRules(sym);
      const ms = evaluateMilestoneStep({
        campaign: ac.campaign, markPrice: bar.close, currentStop: ac.stopPrice,
        targetNetReturnPct: hCfg.targetNetReturnPct, partialClosePct: hCfg.partialClosePct,
        trailingAtrMultiple: hCfg.trailingAtrMultiple, atr1h: ac.last1hAtr, trendReversed: ac.trendReversed,
        lot: { step: rules.stepSize, minQty: rules.minQty, minNotional: rules.minNotional },
      });
      ac.campaign = ms.campaign;
      if (ms.targetRunnerQty !== null) ac.targetRunnerQty = ms.targetRunnerQty;
      for (const action of ms.actions) {
        if (action.type === 'CANCEL_PENDING_ADDS') { pending.delete(sym); stats.milestonesHit += 1; }
        else if (action.type === 'PARTIAL_CLOSE') {
          const quote = sim.exit(ac.campaign.direction, bar.close, action.qty);
          const exitSide: Side = ac.campaign.direction === 'LONG' ? 'SHORT' : 'LONG';
          ac.campaign = applyFill(ac.campaign, { fillId: `p-${++seq}`, kind: 'PARTIAL_EXIT', side: exitSide, price: String(quote.price), qty: String(action.qty), fee: String(quote.fee), timestamp: closeTime });
          const rec = reconcilePartialClose(ac.campaign, ac.targetRunnerQty ?? 0, action.qty, closeTime);
          ac.campaign = rec.campaign;
          ac.feesPaid += quote.fee; ac.slippagePaid += quote.slippage;
          realized += (quote.price - avg) * action.qty * dir - quote.fee; stats.totalFees += quote.fee;
        } else if (action.type === 'MOVE_STOP') ac.stopPrice = action.stop;
        else if (action.type === 'EXIT_ALL') {
          const quote = sim.exit(ac.campaign.direction, bar.close, dec(ac.campaign.remainingQty).toNumber());
          const closed = closeCampaignTrade(ac, quote.price, 'TAKE PROFIT', closeTime, quote.fee, quote.slippage);
          trades.push(closed.trade); realized += closed.realizedDelta; stats.totalFees += quote.fee;
          active.delete(sym); pending.delete(sym);
        }
      }
    }

    // 3) Funding settlements on 8h UTC boundaries
    if (cfg.funding?.enabled && fundingIntervalMs > 0) {
      const prevClose = step > 0 ? feed.stepTime(step - 1) : closeTime - FIFTEEN_MINUTES_MS;
      for (let b = Math.floor(prevClose / fundingIntervalMs) * fundingIntervalMs + fundingIntervalMs; b <= closeTime; b += fundingIntervalMs) {
        for (const [sym, ac] of active) {
          const rate = fundingRateAt(cfg.funding, sym, b);
          const mark = lastMarks[sym] ?? dec(ac.campaign.weightedAverageEntry).toNumber();
          const payment = -rate * mark * dec(ac.campaign.remainingQty).toNumber() * (ac.campaign.direction === 'LONG' ? 1 : -1);
          ac.campaign = applyFunding(ac.campaign, { fundingId: `f-${sym}-${b}`, amount: String(payment), timestamp: b });
          ac.fundingPaid += payment; realized += payment; stats.totalFunding += payment;
        }
      }
    }

    if (active.size > 0) investedSteps += 1;

    // 4) Decision phase (strictly closed candles up to closeTime, entries only inside [evalStart, evalEnd))
    if (inEval && step + 1 < feed.stepCount) {
      const { states, marks, c15BySym } = buildStates(feed, builder, closeTime, cfg, spec.useDerivatives);
      Object.assign(lastMarks, marks);
      if (!checkedWarmup) {
        stats.ema200ReadyAtEvalStart = orderedSymbols.some((s) => states[s]?.timeframes['4h'].ema200 !== null);
        checkedWarmup = true;
      }
      const eq = equityOf(cfg.initialEquity, realized, active, marks);
      for (const sym of orderedSymbols) {
        const state = states[sym];
        const ac = active.get(sym);
        if (ac && state) {
          ac.last1hAtr = state.timeframes['1h'].atr14;
          const expectedSt = ac.campaign.direction === 'LONG' ? 'BULLISH' : 'BEARISH';
          ac.trendReversed = state.timeframes['1h'].superTrend?.direction !== undefined && state.timeframes['1h'].superTrend.direction !== expectedSt;
          if (!pending.has(sym) && ac.campaign.status === 'OPEN_INITIAL' && spec.maxAdditions > 0 && countAdditions(ac.campaign) < spec.maxAdditions) {
            const net = computeNetPnl(ac.campaign, marks[sym] ?? 0);
            const mode: AdditionMode = ac.campaign.lockedAdditionMode ?? (net.lt(0) ? 'AVERAGING' : 'PYRAMIDING');
            const evalAdd = evaluateAddition({
              campaign: ac.campaign, state, mode, maxAdditions: spec.maxAdditions,
              technicalLevelConfirmed: is15mConfirmed(c15BySym[sym], ac.campaign.direction, state.timeframes['1h'].ema21),
              breakoutConfirmed: is15mConfirmed(c15BySym[sym], ac.campaign.direction),
              markPrice: marks[sym] ?? 0, remainThreshold: hCfg.regime.remainThreshold,
            });
            if (evalAdd.approved) {
              const mark = marks[sym] ?? 0;
              const ema21 = state.timeframes['1h'].ema21 ?? mark;
              const addDir = ac.campaign.direction === 'LONG' ? 1 : -1;
              const rawLimit = mode === 'AVERAGING' ? (addDir === 1 ? Math.min(ema21, mark * 0.995) : Math.max(ema21, mark * 1.005)) : ema21;
              const limitPrice = rawLimit > 0 ? rawLimit : mark;
              const avgEntry = dec(ac.campaign.weightedAverageEntry).toNumber();
              const addStop = mode === 'PYRAMIDING'
                ? (addDir === 1 ? Math.max(ac.stopPrice, avgEntry) : Math.min(ac.stopPrice, avgEntry))
                : ac.stopPrice;
              const qty = roundQty(sym, dec(ac.campaign.remainingQty).mul(0.5).toNumber());
              const risk = evaluateCampaignRisk({
                campaign: ac.campaign, action: 'ADDITION', equity: eq, markPrice: marks[sym] ?? null,
                entryPrice: limitPrice, qty, stopPrice: addStop, leverage: hCfg.maxLeverage, marginType: 'ISOLATED',
                tiers: REPLAY_MAINTENANCE_TIERS, otherPortfolioRiskUsd: openRiskOfActive(active, sym),
                maxTradeRiskPct: hCfg.maxTradeRiskPct, maxPortfolioRiskPct: hCfg.maxPortfolioRiskPct,
              });
              if (qty > 0 && risk.approved) {
                pending.set(sym, { symbol: sym, kind: 'ADDITION', mode, side: ac.campaign.direction, limitPrice, qty, stopPrice: addStop, allocatedCapital: ac.campaign.allocatedCapital, expiresAtStep: step + ttlBars, regimeScore: state.hybridRegime?.score ?? 0, regime: state.regime.regime });
                stats.limitsPlaced += 1;
              }
            }
          }
          continue;
        }
        if (pending.has(sym) || !state) continue;
        const expectedDir: Side = state.hybridRegime?.regime === 'TRENDING_BEARISH' ? 'SHORT' : 'LONG';
        const entry = evaluateTrendEntry({ state, config: hCfg, confirmed15m: is15mConfirmed(c15BySym[sym], expectedDir, state.timeframes['15m'].ema21), stopAtrMultiple: cfg.stopAtrMultiple ?? 1.2, now: closeTime });
        if (entry.decision.decision !== 'TRADE' || !entry.decision.direction || entry.entryPrice === null || entry.stopPrice === null) continue;
        const allocated = eq * allocFrac;
        const qty = sizeQty(sym, eq, entry.entryPrice, entry.stopPrice, hCfg.maxLeverage, allocated, hCfg.maxTradeRiskPct * initialRiskFrac);
        if (!(qty > 0)) continue;
        const probe = createEmptyCampaign({ campaignId: 'probe', symbol: sym, direction: entry.decision.direction, additionPolicy: spec.policy, allocatedCapital: String(allocated), leverage: hCfg.maxLeverage, createdAt: closeTime });
        const risk = evaluateCampaignRisk({
          campaign: probe, action: 'ENTRY', equity: eq, markPrice: marks[sym] ?? null,
          entryPrice: entry.entryPrice, qty, stopPrice: entry.stopPrice, leverage: hCfg.maxLeverage, marginType: 'ISOLATED',
          tiers: REPLAY_MAINTENANCE_TIERS, otherPortfolioRiskUsd: openRiskOfActive(active),
          maxTradeRiskPct: hCfg.maxTradeRiskPct, maxPortfolioRiskPct: hCfg.maxPortfolioRiskPct,
        });
        if (!risk.approved) continue;
        pending.set(sym, { symbol: sym, kind: 'ENTRY', side: entry.decision.direction, limitPrice: entry.entryPrice, qty, stopPrice: entry.stopPrice, allocatedCapital: String(allocated), expiresAtStep: step + ttlBars, regimeScore: entry.decision.regimeScore, regime: state.regime.regime });
        stats.limitsPlaced += 1;
      }
    }

    if (inEval) curve.push({ t: closeTime, equity: equityOf(cfg.initialEquity, realized, active, lastMarks) });
    if (cfg.onProgress && step > 0 && step % progressEvery === 0) {
      const pct = Math.min(100, Math.round((step / feed.stepCount) * 100));
      const eq = equityOf(cfg.initialEquity, realized, active, lastMarks);
      const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
      cfg.onProgress(`[${cfg.experiment}] ${pct}% | step ${step}/${feed.stepCount} | trades=${trades.length} | open=${active.size} | filled=${stats.limitsFilled}/${stats.limitsPlaced} | adds=${stats.additionsFilled} | eq=$${eq.toFixed(0)} | ${sec}s`);
    }
  }

  const endTime = feed.stepCount > 0 ? feed.stepTime(feed.stepCount - 1) : 0;
  for (const [sym, ac] of [...active]) {
    const mark = lastMarks[sym] ?? dec(ac.campaign.weightedAverageEntry).toNumber();
    const quote = sim.exit(ac.campaign.direction, mark, dec(ac.campaign.remainingQty).toNumber());
    const closed = closeCampaignTrade(ac, quote.price, 'CLOSE', endTime, quote.fee, quote.slippage);
    trades.push(closed.trade); realized += closed.realizedDelta; stats.totalFees += quote.fee;
  }

  stats.fillRatePct = stats.limitsPlaced > 0 ? Number(((stats.limitsFilled / stats.limitsPlaced) * 100).toFixed(1)) : 0;
  const metrics = computeMetrics({
    trades, curve, initialEquity: cfg.initialEquity, investedSteps,
    period: { from: curve[0]?.t ?? evalStart, to: curve.at(-1)?.t ?? endTime, steps: curve.length, symbols: orderedSymbols },
  });
  return { metrics, trades, stats };
}
