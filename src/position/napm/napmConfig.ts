import { DEFAULT_NAPM_POLICY, type NapmPolicy } from './LiquidationRiskEngine.js';
import { DEFAULT_NAPM_BUDGET, type NapmBudget } from './napmBudget.js';

/**
 * NAPM session configuration (rollout phase 3): everything the position layer reads from the
 * environment, in one place, with the design defaults the rollout started from. Every knob has a
 * safe default so the layer runs with an empty environment; an unparseable value falls back
 * rather than aborting the session (a mis-typed number must not take the defense down).
 *
 * The INR/USDT rate here is the envelope's conversion factor, set once per session from the
 * operator's own source — it is not live FX, and no trading decision reads it beyond the budget.
 */

export interface NapmSessionConfig {
  readonly budget: NapmBudget;
  readonly policy: NapmPolicy;
  readonly markMaxAgeMs: number;
  readonly tiersMaxAgeMs: number;
  readonly executorMaxAttempts: number;
  /** False disables the AI advisor entirely (mandates still execute without it). */
  readonly advisoryEnabled: boolean;
}

const positiveInt = (raw: string | undefined, fallback: number): number => {
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
};

const positiveNumber = (raw: string | undefined, fallback: number): number => {
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

const isOff = (raw: string | undefined): boolean =>
  raw !== undefined && ['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());

/** Reads the NAPM session configuration from `env` (default: the process environment). */
export function napmConfigFromEnv(env: NodeJS.ProcessEnv = process.env): NapmSessionConfig {
  const budget: NapmBudget = {
    strategyAccountInr: positiveInt(env.NAPM_STRATEGY_ACCOUNT_INR, DEFAULT_NAPM_BUDGET.strategyAccountInr),
    inrPerUsdt: positiveNumber(env.NAPM_INR_PER_USDT, DEFAULT_NAPM_BUDGET.inrPerUsdt),
    maxConcurrentBaskets: positiveInt(env.NAPM_MAX_CONCURRENT_BASKETS, DEFAULT_NAPM_BUDGET.maxConcurrentBaskets),
    unallocatedBufferUsdt: Number.isFinite(Number(env.NAPM_UNALLOCATED_BUFFER_USDT)) && Number(env.NAPM_UNALLOCATED_BUFFER_USDT) >= 0
      ? Number(env.NAPM_UNALLOCATED_BUFFER_USDT)
      : DEFAULT_NAPM_BUDGET.unallocatedBufferUsdt,
    maxBasketLeverage: positiveNumber(env.NAPM_MAX_BASKET_LEVERAGE, DEFAULT_NAPM_BUDGET.maxBasketLeverage),
  };
  return {
    budget,
    policy: DEFAULT_NAPM_POLICY,
    markMaxAgeMs: positiveInt(env.NAPM_MARK_MAX_AGE_MS, 30_000),
    tiersMaxAgeMs: positiveInt(env.NAPM_TIERS_MAX_AGE_MS, 60 * 60 * 1000),
    executorMaxAttempts: positiveInt(env.NAPM_EXECUTOR_MAX_ATTEMPTS, 3),
    advisoryEnabled: !isOff(env.NAPM_ADVISORY),
  };
}
