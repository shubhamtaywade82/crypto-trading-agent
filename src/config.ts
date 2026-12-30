import 'dotenv/config';
import { z } from 'zod';
import type { Mode } from './types.js';

const pathWithDefault = (fallback: string) => z.string().default(fallback).transform((raw) => raw.trim() || fallback);

const timeframeTtl = (fallback: number) => z.coerce.number().int().positive().default(fallback);

export const EnvSchema = z.object({
  MODE: z.enum(['paper', 'live']).default('paper'),
  BINANCE_API_KEY: z.string().default(''),
  BINANCE_API_SECRET: z.string().default(''),
  // Ollama Cloud free tier (2026-11): beam, gemma4:31b, gpt-oss:120b/20b, nemotron-3-nano:30b. beam is free and preferred.
  OLLAMA_HOST: z.string().default('https://ollama.com'),
  OLLAMA_MODEL: z.string().default('beam'),
  /** OpenCode Go API key (oc_sk_...). When set, the advisor uses OpenCodeGoClient instead of OllamaClient. */
  OPENCODE_API_KEY: z.string().optional(),
  /** OpenCode Go model. Defaults to 'beam-contributor' (free tier). */
  OPENCODE_MODEL: z.string().optional(),
  // Used when every cloud key fails (no credits, revoked key, outage). Empty OLLAMA_FALLBACK_MODEL disables the fallback.
  OLLAMA_FALLBACK_HOST: z.string().default('http://127.0.0.1:11434'),
  OLLAMA_FALLBACK_MODEL: z.string().default('qwen2.5:0.5b'),
  OLLAMA_TECHNICAL_MODEL: z.string().optional(),
  OLLAMA_LIQUIDITY_MODEL: z.string().optional(),
  OLLAMA_DERIVATIVES_MODEL: z.string().optional(),
  OLLAMA_REGIME_MODEL: z.string().optional(),
  OLLAMA_SKEPTIC_MODEL: z.string().optional(),
  OLLAMA_CHAIR_MODEL: z.string().optional(),
  LLM_COUNCIL: z.enum(['off', 'on']).default('on'),
  /** Refused when on (see superRefine): an LLM-selected entry needs the expectancy gate, not a stated probability. */
  LLM_COUNCIL_AUTOTRADE: z.enum(['off', 'on']).default('off'),
  /**
   * Tev1 decision-intelligence gate (Ollama /v1/systemone, docs/tev1-decision-intelligence.md).
   * off: not constructed. shadow: evaluate every risk-approved entry and audit it, refuse nothing.
   * on: a BLOCK verdict refuses the candidate, fail-closed on timeouts and malformed responses.
   * Refused with MODE=live (see superRefine) until out-of-sample evidence exists — same bar as the council.
   * Off by default: tev1 is a local fine-tune behind /v1/systemone, which Ollama Cloud does not serve.
   */
  TEV1_GATE: z.enum(['off', 'shadow', 'on']).default('off'),
  /** Host serving Ollama /v1/systemone. Defaults to a local daemon (http://127.0.0.1:11434) when OLLAMA_HOST is a cloud
   *  endpoint, since tev1 models are local fine-tunes not available on Ollama Cloud. */
  TEV1_HOST: z.string().optional(),
  /** Model tag sent to /v1/systemone; tev1:4b is the more accurate baseline, tev1:0.8b the memory-budget fallback. */
  TEV1_MODEL: z.string().default('tev1:4b'),
  /** Per-request budget: a decision the loop waits on must fail fast, not stall the tick. */
  TEV1_TIMEOUT_MS: z.coerce.number().int().positive().default(8000),
  /** Minimum classification confidence for an APPROVE to pass the gate (classification confidence, not trade probability). */
  TEV1_MIN_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.6),
  /** Replayable audit trail: request, raw response, evaluation, verdict and latency per evaluation. */
  TEV1_AUDIT_PATH: pathWithDefault('data/tev1-decisions.jsonl'),
  OLLAMA_API_KEY_1: z.string().optional(),
  OLLAMA_API_KEY_2: z.string().optional(),
  OLLAMA_API_KEY_3: z.string().optional(),
  OLLAMA_API_KEY_4: z.string().optional(),
  OLLAMA_API_KEY_5: z.string().optional(),
  MIN_LEVERAGE: z.coerce.number().default(5),
  MAX_LEVERAGE: z.coerce.number().default(10),
  MAX_EXPOSURE_PCT: z.coerce.number().default(80),
  RISK_PER_TRADE_PCT: z.coerce.number().default(1),
  MAX_DRAWDOWN_PCT: z.coerce.number().default(5),
  /** Minimum stop width in ATR. The stop must be at least this wide so normal noise does not stop the trade out. */
  MIN_STOP_ATR: z.coerce.number().positive().default(1.2),
  /** Minimum clearance in ATR between the stop and the liquidation price. Leverage is lowered until it holds. */
  MIN_LIQ_BUFFER_ATR: z.coerce.number().positive().default(1),
  /** Average correlation between a candidate symbol and open positions above which the entry is refused. 0 disables. */
  CORRELATION_THRESHOLD: z.coerce.number().min(0).max(1).default(0.7),
  /** What an account drawdown past MAX_DRAWDOWN_PCT does: flatten and halt (default), or only block new entries. */
  DRAWDOWN_BREACH_ACTION: z.enum(['block', 'flatten']).default('flatten'),
  SYMBOLS: z.string().default('BTCUSDT,ETHUSDT,SOLUSDT'),
  /** Streamed for market context but refused for entries by the risk gate. Set to '' to make them tradable. XRPUSDT is context-only after expectancy analysis showed -$93.98/trade. */
  CONTEXT_ONLY_SYMBOLS: z.string().default('BTCUSDT,XRPUSDT'),
  MAX_DAILY_LOSS_PCT: z.coerce.number().positive().default(3),
  MAX_LOSS_STREAK: z.coerce.number().int().positive().default(4),
  MAX_CONCURRENT_POSITIONS: z.coerce.number().int().positive().optional(),
  MAX_SYMBOL_EXPOSURE_PCT: z.coerce.number().positive().optional(),
  MAX_CORRELATED_EXPOSURE_PCT: z.coerce.number().positive().optional(),
  /** Geometry sanity floor applied to every candidate before risk: below this the target is effectively at the entry. Not an edge claim. */
  CANDIDATE_MIN_RR: z.coerce.number().nonnegative().default(0.25),
  /** Optional: drop candidates whose cost-adjusted break-even win rate exceeds this (0 = off). Set it from scripts/replay-decisions.ts evidence, not a guess. */
  CANDIDATE_MAX_BREAKEVEN_WINRATE: z.coerce.number().min(0).max(1).default(0),
  /** Alert when a position with no protective stop is at least this % of equity (0 disables). */
  UNPROTECTED_ALERT_PCT: z.coerce.number().nonnegative().default(25),
  MIN_RR: z.coerce.number().nonnegative().default(0),
  TAKER_FEE_RATE: z.coerce.number().nonnegative().default(0.0004),
  SLIPPAGE_BUFFER_RATE: z.coerce.number().nonnegative().default(0.0002),
  /** Only 'on' is accepted: the risk engine is the single sizing path, and 'off' (the removed legacy sizing) is refused at startup. */
  RISK_ENGINE: z.enum(['off', 'on']).default('on'),
  MAX_PORTFOLIO_RISK_PCT: z.coerce.number().positive().default(3),
  SIZE_VOL_SCALING: z.enum(['off', 'on']).default('on'),
  SIZE_SCORE_SCALING: z.enum(['off', 'on']).default('on'),

  /** On by default by operator choice (2026-11-08). In 90-day real-kline replays of BTC/ETH/SOL no manager variant beat the fixed stop/target (see README); set off to return to fixed stop/target. */
  POSITION_MANAGER: z.enum(['off', 'on']).default('on'),
  /**
   * Position manager on live Binance. off = exchange-side stops only. shadow = compute and log what it would
   * do against an in-memory overlay, send nothing. on (default) = send real reduce-only and stop-replacement orders. Needs POSITION_MANAGER=on.
   */
  LIVE_POSITION_MANAGER: z.enum(['off', 'shadow', 'on']).default('on'),
  /** Trailing policy engine (src/trailing). shadow (default) logs the stop moves and exits it would make, sends nothing. */
  TRAILING_ENGINE: z.enum(['off', 'shadow']).default('shadow'),
  PM_TP1_R: z.coerce.number().positive().default(1),
  PM_TP1_FRACTION: z.coerce.number().gt(0).lt(1).default(0.35),
  PM_TP2_R: z.coerce.number().positive().default(2),
  PM_TP2_FRACTION: z.coerce.number().gt(0).lt(1).default(0.3),
  PM_TRAIL_ATR_LOW: z.coerce.number().positive().default(2),
  PM_TRAIL_ATR_MEDIUM: z.coerce.number().positive().default(2.5),
  PM_TRAIL_ATR_HIGH: z.coerce.number().positive().default(3.2),

  /** Live entries rest as GTC limits and are cancelled after this long unfilled (spec: docs/superpowers/specs/2026-10-17-intraday-decision-contract-design.md). */
  ENTRY_ORDER_TTL_MS: z.coerce.number().int().min(10_000).max(900_000).default(120_000),
  SAFETY: z.enum(['off', 'on']).default('on'),
  SAFETY_TICK_STALE_MS: z.coerce.number().int().positive().default(15_000),
  SAFETY_MARK_STALE_MS: z.coerce.number().int().positive().default(30_000),
  SHOCK_RETURN_Z: z.coerce.number().positive().default(4),
  SHOCK_VOLUME_Z: z.coerce.number().positive().default(4),
  SHOCK_SPREAD_MULT: z.coerce.number().positive().default(2),
  SHOCK_RECOVERY_BARS: z.coerce.number().int().positive().default(5),

  MARKET_DATA_1M_TTL_MS: timeframeTtl(15_000),
  MARKET_DATA_5M_TTL_MS: timeframeTtl(60_000),
  MARKET_DATA_15M_TTL_MS: timeframeTtl(60_000),
  MARKET_DATA_1H_TTL_MS: timeframeTtl(300_000),
  MARKET_DATA_4H_TTL_MS: timeframeTtl(900_000),
  MARKET_DATA_DERIVATIVES_TTL_MS: timeframeTtl(300_000),
  MARKET_DATA_KLINE_LIMIT: z.coerce.number().int().min(50).max(1000).default(300),
  MARKET_DATA_HISTORY_LIMIT: z.coerce.number().int().min(2).max(500).default(30),
  MARKET_DATA_ORDERBOOK_DEPTH: z.coerce.number().int().min(5).max(100).default(20),
  MARKET_DATA_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),
  MARKET_DATA_DERIVATIVES_PERIOD: z.enum(['5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d']).default('1h'),

  AUDIT: z.enum(['off', 'on']).default('on'),
  ADAPTIVE_ST_REQUIRE_ANCHOR: z.enum(['off', 'on']).default('off'),
  STRUCT_LIQ: z.enum(['off', 'on']).default('on'),
  STRUCT_LIQ_MAX_SWEEP_AGE_CANDLES: z.coerce.number().int().min(1).default(6),
  STRUCT_LIQ_MIN_REWARD_RISK: z.coerce.number().min(0).default(1.5),
  /** Disabled by default: STRUCTURE-TREND-η showed -$43.09 expectancy in replay. Re-enable only after entry edge is fixed. */
  STRUCTURE_TREND: z.enum(['off', 'on']).default('off'),
  /** Disabled by default: generates OPEN_FUNDING_SHORT signals that RiskAgent always
   *  rejects — a perp-only short is directional, not a delta-neutral hedge. A true
   *  funding harvest needs a spot leg, which is not implemented. Re-enable only after
   *  spot trading is wired. */
  FUNDING_ARB: z.enum(['off', 'on']).default('off'),
  /** Disabled by default: 0/3 profitable folds in walk-forward, -0.08 E[R] at base costs. */
  MEAN_REVERT: z.enum(['off', 'on']).default('off'),
  /** Disabled by default: 1/3 profitable folds, -0.11 E[R] at base costs. */
  MOMENTUM: z.enum(['off', 'on']).default('off'),
  /** Hybrid trend strategy: off (default), shadow (structured logs, zero orders), or paper. Live execution refused. */
  HYBRID_TREND: z.enum(['off', 'shadow', 'paper']).default('off'),
  HYBRID_SYMBOLS: z.string().default('ETHUSDT,SOLUSDT'),
  HYBRID_PRIORITY_SYMBOLS: z.string().default('ETHUSDT,SOLUSDT'),
  HYBRID_ADDITION_POLICY: z.enum(['AVERAGING_ONLY', 'PYRAMIDING_ONLY', 'HYBRID_SELECTED']).default('HYBRID_SELECTED'),
  HYBRID_MAX_LEVERAGE: z.coerce.number().min(1).max(5).default(5),
  HYBRID_CAMPAIGN_RISK_PCT: z.coerce.number().positive().max(5).default(1.0),
  HYBRID_PORTFOLIO_RISK_PCT: z.coerce.number().positive().max(10).default(1.5),
  /** CROWDING-ι only trades when an untaken liquidity pool pays at least this multiple of its stop distance. */
  CROWDING_MIN_REWARD_RISK: z.coerce.number().min(0).default(1.5),
  EVENTS_PATH: pathWithDefault('data/events.jsonl'),
  NOTIFICATIONS_PATH: pathWithDefault('data/notifications.json'),
  DECISIONS_PATH: pathWithDefault('data/decisions.jsonl'),
  /** Optional per-strategy RR floors written by scripts/calibrate-rr.ts; empty keeps the global MIN_RR. */
  /** classic = the original first-match classifier; scored = trend score + hysteresis + dwell time (see src/market/RegimeScoring.ts). */
  REGIME_MODEL: z.enum(['classic', 'scored']).default('classic'),
  REGIME_CONFIRM_BARS: z.coerce.number().int().min(1).default(2),
  REGIME_TREND_ENTER: z.coerce.number().min(0).max(1).default(0.55),
  REGIME_TREND_EXIT: z.coerce.number().min(0).max(1).default(0.4),
  SETUP_OUTCOMES_PATH: pathWithDefault('data/setup-outcomes.jsonl'),
  /** One row per announced trade plan (signal, fleet, sniper) and its outcome: TP/SL/close, PnL, R, and whether the card was delivered. */
  TRADE_PLANS_PATH: pathWithDefault('data/trade-plans.jsonl'),
  /** Public Spot reference feed (data-api and data-stream.binance.vision, keyless). Informational: no entry is gated on it. */
  PUBLIC_SPOT_FEED: z.enum(['off', 'on']).default('off'),
  /** USDⓈ-M public extras: perp top-of-book from /public and funding-rate history over REST. Informational. */
  PUBLIC_USDM_EXTRAS: z.enum(['off', 'on']).default('off'),
  /** A book older than this reads STALE in the public context. */
  PUBLIC_QUOTE_STALE_MS: z.coerce.number().int().positive().default(15_000),
  /** In paper mode, flatten all positions if the feed is stale (HALT on all symbols) for this long. 0 disables. */
  FEED_OUTAGE_FLATTEN_MS: z.coerce.number().int().nonnegative().default(300_000),
  PUBLIC_FUNDING_REFRESH_MS: z.coerce.number().int().positive().default(300_000),
  RESEARCH_LEDGER_PATH: pathWithDefault('data/research-events.jsonl'),
  /** Gross reward:risk a setup scenario must offer to be built at all (the quality gate then re-checks it after costs). */
  SETUP_MIN_REWARD_RISK: z.coerce.number().min(0).default(1.5),
  /** Hide scenarios the quality gate already rejected (NO_TRADE) from Telegram setup cards; they still reach the outcome ledger. */
  SETUP_ALERT_HIDE_NO_TRADE: z.enum(['off', 'on']).default('on'),
  /** Strategies allowed to trade live; written by scripts/live-readiness.ts --write-approvals. Missing file = none approved. */
  APPROVALS_PATH: pathWithDefault('data/strategy-approvals.json'),
  RR_PROFILE_PATH: z.string().trim().default(''),
  PAPER_EXCHANGE_URL: z.string().optional(),
  PAPER_EXCHANGE_ACCOUNT_ID: z.string().trim().optional(),
  PAPER_EXCHANGE_API_KEY: z.string().trim().optional(),
  ALERT_ONLY: z.enum(['off', 'on']).default('on'),
  COINDCX_API_KEY: z.string().default(''),
  COINDCX_API_SECRET: z.string().default(''),
  COINDCX_PAPER_MODE: z.enum(['off', 'on']).default('on'),
  COINDCX_LIVE_EXECUTION_ARMED: z.enum(['off', 'on']).default('off'),
  COINDCX_QUOTE_PREFERENCE: z.enum(['auto', 'USDT', 'INR']).default('auto'),
  COINDCX_MAX_ORDER_NOTIONAL: z.coerce.number().positive().optional(),
  COINDCX_MAX_ORDER_QUANTITY: z.coerce.number().positive().optional(),
  COINDCX_INITIAL_BALANCE: z.coerce.number().positive().default(1_150),
}).superRefine((env, ctx) => {
  if (env.PM_TP2_R <= env.PM_TP1_R) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['PM_TP2_R'], message: 'PM_TP2_R must be greater than PM_TP1_R' });
  }
  if (env.REGIME_TREND_EXIT >= env.REGIME_TREND_ENTER) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['REGIME_TREND_EXIT'], message: 'REGIME_TREND_EXIT must be below REGIME_TREND_ENTER (that gap is the hysteresis)' });
  }
  if (env.RISK_ENGINE === 'off') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['RISK_ENGINE'],
      message: 'RISK_ENGINE=off is refused: the legacy sizing path skipped fee netting, margin, reward-to-risk and portfolio caps. Remove the setting; the risk engine always runs.',
    });
  }
  if (env.MODE === 'live' && env.ALERT_ONLY === 'off' && (env.COINDCX_API_KEY !== '' || env.COINDCX_API_SECRET !== '')) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['COINDCX_API_KEY'],
      message: 'MODE=live trades Binance only: CoinDCX execution is not wired to the live guards (trade journal, startup reconciliation, entry tracker), so CoinDCX credentials would route live orders around them. Unset COINDCX_API_KEY and COINDCX_API_SECRET',
    });
  }
  if (env.MIN_LEVERAGE < 1 || env.MIN_LEVERAGE > env.MAX_LEVERAGE) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['MIN_LEVERAGE'], message: 'MIN_LEVERAGE must be at least 1 and no greater than MAX_LEVERAGE' });
  }
  if (env.PM_TP1_FRACTION + env.PM_TP2_FRACTION >= 1) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['PM_TP2_FRACTION'], message: 'PM_TP1_FRACTION + PM_TP2_FRACTION must be below 1 so a runner remains' });
  }
  if (env.LLM_COUNCIL_AUTOTRADE === 'on') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['LLM_COUNCIL_AUTOTRADE'],
      message: 'LLM_COUNCIL_AUTOTRADE=on is refused: LLM-selected entries need the expectancy gate (docs/superpowers/specs/2026-10-17-intraday-decision-contract-design.md, section 5), which is not implemented yet',
    });
  }
  if (env.MODE === 'live' && env.ALERT_ONLY === 'off' && env.HYBRID_TREND === 'paper') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['HYBRID_TREND'],
      message: 'HYBRID_TREND=paper is refused in MODE=live: live execution requires separate operator authorization and strategy approval.',
    });
  }
  if (env.MODE === 'live' && env.TEV1_GATE === 'on') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['TEV1_GATE'],
      message: 'TEV1_GATE=on is refused in MODE=live: AI-gated live execution needs out-of-sample evidence that the filter improves net expectancy without unacceptable missed opportunities (run shadow, then benchmark per docs/tev1-decision-intelligence.md). Use TEV1_GATE=shadow in live until then',
    });
  }
  if (env.MODE !== 'paper' || !env.PAPER_EXCHANGE_URL || env.PAPER_EXCHANGE_ACCOUNT_ID) return;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    path: ['PAPER_EXCHANGE_ACCOUNT_ID'],
    message: 'PAPER_EXCHANGE_ACCOUNT_ID must be set explicitly when PAPER_EXCHANGE_URL is set (there is no default account)',
  });
});

export const LOOP_INTERVAL_MS = 8000;

type Env = z.infer<typeof EnvSchema>;

const parseSymbols = (raw: string): string[] => raw.split(',').map(s => s.trim());

export function riskFromEnv(env: Env) {
  return {
    minLeverage: env.MIN_LEVERAGE,
    maxLeverage: env.MAX_LEVERAGE,
    maxExposurePct: env.MAX_EXPOSURE_PCT,
    riskPerTradePct: env.RISK_PER_TRADE_PCT,
    maxDrawdownPct: env.MAX_DRAWDOWN_PCT,
    minStopAtr: env.MIN_STOP_ATR,
    minLiqBufferAtr: env.MIN_LIQ_BUFFER_ATR,
    maxDailyLossPct: env.MAX_DAILY_LOSS_PCT,
    maxLossStreak: env.MAX_LOSS_STREAK,
    maxConcurrentPositions: env.MAX_CONCURRENT_POSITIONS ?? parseSymbols(env.SYMBOLS).length,
    maxSymbolExposurePct: env.MAX_SYMBOL_EXPOSURE_PCT ?? env.MAX_EXPOSURE_PCT,
    maxCorrelatedExposurePct: env.MAX_CORRELATED_EXPOSURE_PCT ?? env.MAX_EXPOSURE_PCT,
    minRr: env.MIN_RR,
    takerFeeRate: env.TAKER_FEE_RATE,
    slippageBufferRate: env.SLIPPAGE_BUFFER_RATE,
  };
}

const LIVE_REQUIRED_RISK_KEYS = [
  'MIN_LEVERAGE', 'MAX_LEVERAGE', 'MAX_EXPOSURE_PCT', 'RISK_PER_TRADE_PCT',
  'MAX_DRAWDOWN_PCT', 'MAX_DAILY_LOSS_PCT', 'MAX_LOSS_STREAK',
] as const;

/** Real-money order flow must run on operator-chosen limits, never on schema defaults; 0 drawdown disables the halt. */
export function liveRiskConfigErrors(raw: NodeJS.ProcessEnv, env: Env): string[] {
  if (env.MODE !== 'live' || env.ALERT_ONLY === 'on') return [];
  const errors = LIVE_REQUIRED_RISK_KEYS.filter((key) => !raw[key]?.trim()).map((key) => `${key} must be set explicitly for MODE=live`);
  if (env.MAX_DRAWDOWN_PCT <= 0) errors.push('MAX_DRAWDOWN_PCT must be > 0 for MODE=live (0 disables the drawdown halt)');
  return errors;
}

const env = EnvSchema.parse(process.env);

/**
 * The one answer to "where do orders go": every panel, readiness check and the HTML monitor derive from this.
 * paper = internal engine, paper_exchange = Rails broker, shadow = live data with alerts only (no orders), live = real execution.
 */
export type VenueProfile = 'paper' | 'paper_exchange' | 'shadow' | 'live';
export function deriveVenueProfile(mode: Mode, hasRemoteBroker: boolean, alertOnly: boolean): VenueProfile {
  if (mode === 'live') return alertOnly ? 'shadow' : 'live';
  return hasRemoteBroker ? 'paper_exchange' : 'paper';
}

export const config = {
  mode: env.MODE as Mode,
  binance: { apiKey: env.BINANCE_API_KEY, apiSecret: env.BINANCE_API_SECRET },
  ollama: {
    host: env.OLLAMA_HOST,
    model: env.OLLAMA_MODEL,
    openCodeGo: env.OPENCODE_API_KEY?.trim()
      ? { apiKey: env.OPENCODE_API_KEY.trim(), model: env.OPENCODE_MODEL?.trim() || null }
      : null,
    fallback: env.OLLAMA_FALLBACK_MODEL.trim() ? { host: env.OLLAMA_FALLBACK_HOST, model: env.OLLAMA_FALLBACK_MODEL.trim() } : null,
    models: {
      technical: env.OLLAMA_TECHNICAL_MODEL?.trim() || env.OLLAMA_MODEL,
      liquidity: env.OLLAMA_LIQUIDITY_MODEL?.trim() || env.OLLAMA_MODEL,
      derivatives: env.OLLAMA_DERIVATIVES_MODEL?.trim() || env.OLLAMA_MODEL,
      regime: env.OLLAMA_REGIME_MODEL?.trim() || env.OLLAMA_MODEL,
      skeptic: env.OLLAMA_SKEPTIC_MODEL?.trim() || env.OLLAMA_MODEL,
      chair: env.OLLAMA_CHAIR_MODEL?.trim() || env.OLLAMA_MODEL,
    },
    apiKeys: [env.OLLAMA_API_KEY_1, env.OLLAMA_API_KEY_2, env.OLLAMA_API_KEY_3, env.OLLAMA_API_KEY_4, env.OLLAMA_API_KEY_5]
      .map((k) => k?.trim()).filter((k): k is string => Boolean(k)),
  },
  risk: riskFromEnv(env),
  riskEngine: env.RISK_ENGINE,
  correlationThreshold: env.CORRELATION_THRESHOLD,
  drawdownBreachAction: env.DRAWDOWN_BREACH_ACTION,
  entryOrderTtlMs: env.ENTRY_ORDER_TTL_MS,
  /** Cap on summed loss-at-stop of open positions plus the new trade, % of equity. */
  portfolioRiskPct: env.MAX_PORTFOLIO_RISK_PCT,
  sizing: {
    volatilityScaling: env.SIZE_VOL_SCALING === 'on',
    scoreScaling: env.SIZE_SCORE_SCALING === 'on',
  },
  trailingEngine: env.TRAILING_ENGINE,
  positionManager: {
    enabled: env.POSITION_MANAGER === 'on',
    live: env.LIVE_POSITION_MANAGER,
    tp1R: env.PM_TP1_R,
    tp1Fraction: env.PM_TP1_FRACTION,
    tp2R: env.PM_TP2_R,
    tp2Fraction: env.PM_TP2_FRACTION,
    trailAtr: { LOW: env.PM_TRAIL_ATR_LOW, MEDIUM: env.PM_TRAIL_ATR_MEDIUM, HIGH: env.PM_TRAIL_ATR_HIGH },
  },
  safety: {
    enabled: env.SAFETY === 'on',
    tickStaleMs: env.SAFETY_TICK_STALE_MS,
    markStaleMs: env.SAFETY_MARK_STALE_MS,
    shock: {
      returnZ: env.SHOCK_RETURN_Z,
      volumeZ: env.SHOCK_VOLUME_Z,
      spreadMult: env.SHOCK_SPREAD_MULT,
      recoveryBars: env.SHOCK_RECOVERY_BARS,
    },
  },
  llmCouncil: {
    enabled: env.LLM_COUNCIL === 'on',
    /** Always false today: superRefine refuses LLM_COUNCIL_AUTOTRADE=on until the expectancy gate exists. The council stays advisory-only. */
    autoTrade: env.LLM_COUNCIL_AUTOTRADE === 'on',
  },
  tev1: {
    gate: env.TEV1_GATE,
    host: env.TEV1_HOST?.trim() || (env.OLLAMA_HOST.includes('localhost') || env.OLLAMA_HOST.includes('127.0.0.1') ? env.OLLAMA_HOST : 'http://127.0.0.1:11434'),
    model: env.TEV1_MODEL,
    timeoutMs: env.TEV1_TIMEOUT_MS,
    minConfidence: env.TEV1_MIN_CONFIDENCE,
    auditPath: env.TEV1_AUDIT_PATH,
  },
  marketDataV2: {
    enabled: true,
    candleTtlMs: {
      '1m': env.MARKET_DATA_1M_TTL_MS,
      '5m': env.MARKET_DATA_5M_TTL_MS,
      '15m': env.MARKET_DATA_15M_TTL_MS,
      '1h': env.MARKET_DATA_1H_TTL_MS,
      '4h': env.MARKET_DATA_4H_TTL_MS,
    },
    derivativesTtlMs: env.MARKET_DATA_DERIVATIVES_TTL_MS,
    klineLimit: env.MARKET_DATA_KLINE_LIMIT,
    historyLimit: env.MARKET_DATA_HISTORY_LIMIT,
    orderBookDepth: env.MARKET_DATA_ORDERBOOK_DEPTH,
    maxConcurrency: env.MARKET_DATA_MAX_CONCURRENCY,
    derivativesPeriod: env.MARKET_DATA_DERIVATIVES_PERIOD,
    basisEnabled: true,
  },
  audit: env.AUDIT,
  adaptiveSuperTrend: {
    requireAnchor: env.ADAPTIVE_ST_REQUIRE_ANCHOR === 'on',
  },
  crowding: {
    minimumRewardRisk: env.CROWDING_MIN_REWARD_RISK,
  },
  structLiq: {
    enabled: env.STRUCT_LIQ === 'on',
    maxSweepAgeCandles: env.STRUCT_LIQ_MAX_SWEEP_AGE_CANDLES,
    minimumRewardRisk: env.STRUCT_LIQ_MIN_REWARD_RISK,
  },
  structureTrend: {
    enabled: env.STRUCTURE_TREND === 'on',
  },
  fundingArb: {
    enabled: env.FUNDING_ARB === 'on',
  },
  meanRevert: {
    enabled: env.MEAN_REVERT === 'on',
  },
  momentum: {
    enabled: env.MOMENTUM === 'on',
  },
  hybridTrend: {
    mode: env.HYBRID_TREND,
    symbols: parseSymbols(env.HYBRID_SYMBOLS).filter(Boolean),
    prioritySymbols: parseSymbols(env.HYBRID_PRIORITY_SYMBOLS).filter(Boolean),
    additionPolicy: env.HYBRID_ADDITION_POLICY,
    maxLeverage: env.HYBRID_MAX_LEVERAGE,
    maxTradeRiskPct: env.HYBRID_CAMPAIGN_RISK_PCT,
    maxPortfolioRiskPct: env.HYBRID_PORTFOLIO_RISK_PCT,
  },
  eventsPath: env.EVENTS_PATH,
  notificationsPath: env.NOTIFICATIONS_PATH,
  candidateMinRr: env.CANDIDATE_MIN_RR,
  unprotectedAlertPct: env.UNPROTECTED_ALERT_PCT,
  candidateMaxBreakevenWinRate: env.CANDIDATE_MAX_BREAKEVEN_WINRATE,
  decisionsPath: env.DECISIONS_PATH,
  rrProfilePath: env.RR_PROFILE_PATH,
  approvalsPath: env.APPROVALS_PATH,
  setupOutcomesPath: env.SETUP_OUTCOMES_PATH,
  tradePlansPath: env.TRADE_PLANS_PATH,
  publicData: {
    spot: env.PUBLIC_SPOT_FEED === 'on',
    usdmExtras: env.PUBLIC_USDM_EXTRAS === 'on',
    staleMs: env.PUBLIC_QUOTE_STALE_MS,
    fundingRefreshMs: env.PUBLIC_FUNDING_REFRESH_MS,
  },
  feedOutageFlattenMs: env.FEED_OUTAGE_FLATTEN_MS,
  researchLedgerPath: env.RESEARCH_LEDGER_PATH,
  regime: {
    scored: env.REGIME_MODEL === 'scored',
    options: { confirmBars: env.REGIME_CONFIRM_BARS, trendEnter: env.REGIME_TREND_ENTER, trendExit: env.REGIME_TREND_EXIT },
  },
  setup: {
    minRewardRisk: env.SETUP_MIN_REWARD_RISK,
    alertHideNoTrade: env.SETUP_ALERT_HIDE_NO_TRADE === 'on',
  },
  symbols: parseSymbols(env.SYMBOLS),
  contextOnlySymbols: new Set(parseSymbols(env.CONTEXT_ONLY_SYMBOLS).filter(Boolean)),
  paperExchange: env.PAPER_EXCHANGE_URL && env.PAPER_EXCHANGE_ACCOUNT_ID
    ? { url: env.PAPER_EXCHANGE_URL.replace(/\/+$/, ''), accountId: env.PAPER_EXCHANGE_ACCOUNT_ID, apiKey: env.PAPER_EXCHANGE_API_KEY }
    : null,
  alertOnly: env.MODE === 'live' && env.ALERT_ONLY === 'on',
  coindcx: (env.COINDCX_API_KEY !== '' || env.COINDCX_API_SECRET !== '' || env.MODE === 'live') ? {
    apiKey: env.COINDCX_API_KEY,
    apiSecret: env.COINDCX_API_SECRET,
    paperMode: env.COINDCX_PAPER_MODE === 'on',
    isLiveExecutionArmed: env.COINDCX_LIVE_EXECUTION_ARMED === 'on',
    quotePreference: env.COINDCX_QUOTE_PREFERENCE,
    maxOrderNotional: env.COINDCX_MAX_ORDER_NOTIONAL,
    maxOrderQuantity: env.COINDCX_MAX_ORDER_QUANTITY,
    initialBalance: env.COINDCX_INITIAL_BALANCE,
  } : null,
} as const;

if (config.mode === 'live' && !config.alertOnly && (!config.binance.apiKey || !config.binance.apiSecret)) {
  throw new Error('LIVE mode requires BINANCE_API_KEY and BINANCE_API_SECRET');
}
const liveRiskErrors = liveRiskConfigErrors(process.env, env);
if (liveRiskErrors.length > 0) throw new Error(`Refusing to start: ${liveRiskErrors.join('; ')}`);
