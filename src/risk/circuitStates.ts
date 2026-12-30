import type { RiskLimits } from './riskConfig.js';

/** Explicit circuit-breaker state objects (State pattern). */
export interface CircuitState {
  readonly name: 'NORMAL' | 'CAUTION' | 'REDUCED' | 'HALTED' | 'EMERGENCY';
  canTrade(): boolean;
  riskMultiplier(): number;
  transition(dailyLossPct: number, drawdownPct: number, lossStreak: number, limits: RiskLimits): CircuitState;
}

const CAUTION_FRACTION = 0.5;
const REDUCED_FRACTION = 0.75;

export class NormalState implements CircuitState {
  readonly name = 'NORMAL' as const;
  canTrade() { return true; }
  riskMultiplier() { return 1; }
  transition(dailyLossPct: number, drawdownPct: number, lossStreak: number, limits: RiskLimits): CircuitState {
    if (limits.maxDrawdownPercent > 0 && drawdownPct >= limits.maxDrawdownPercent) return new EmergencyState();
    const byDailyLoss = limits.maxDailyLossPercent > 0 ? dailyLossPct / limits.maxDailyLossPercent : 0;
    const byStreak = limits.maxLossStreak > 0 ? lossStreak / limits.maxLossStreak : 0;
    const ratio = Math.max(byDailyLoss, byStreak);
    if (ratio >= 1) return new HaltedState();
    if (ratio >= REDUCED_FRACTION) return new ReducedState();
    if (ratio >= CAUTION_FRACTION) return new CautionState();
    return this;
  }
}

export class CautionState implements CircuitState {
  readonly name = 'CAUTION' as const;
  canTrade() { return true; }
  riskMultiplier() { return 0.75; }
  transition(dailyLossPct: number, drawdownPct: number, lossStreak: number, limits: RiskLimits): CircuitState {
    if (limits.maxDrawdownPercent > 0 && drawdownPct >= limits.maxDrawdownPercent) return new EmergencyState();
    const byDailyLoss = limits.maxDailyLossPercent > 0 ? dailyLossPct / limits.maxDailyLossPercent : 0;
    const byStreak = limits.maxLossStreak > 0 ? lossStreak / limits.maxLossStreak : 0;
    const ratio = Math.max(byDailyLoss, byStreak);
    if (ratio >= 1) return new HaltedState();
    if (ratio >= REDUCED_FRACTION) return new ReducedState();
    if (ratio < CAUTION_FRACTION) return new NormalState();
    return this;
  }
}

export class ReducedState implements CircuitState {
  readonly name = 'REDUCED' as const;
  canTrade() { return true; }
  riskMultiplier() { return 0.5; }
  transition(dailyLossPct: number, drawdownPct: number, lossStreak: number, limits: RiskLimits): CircuitState {
    if (limits.maxDrawdownPercent > 0 && drawdownPct >= limits.maxDrawdownPercent) return new EmergencyState();
    const byDailyLoss = limits.maxDailyLossPercent > 0 ? dailyLossPct / limits.maxDailyLossPercent : 0;
    const byStreak = limits.maxLossStreak > 0 ? lossStreak / limits.maxLossStreak : 0;
    const ratio = Math.max(byDailyLoss, byStreak);
    if (ratio >= 1) return new HaltedState();
    if (ratio >= REDUCED_FRACTION) return this;
    if (ratio >= CAUTION_FRACTION) return new CautionState();
    return new NormalState();
  }
}

export class HaltedState implements CircuitState {
  readonly name = 'HALTED' as const;
  canTrade() { return false; }
  riskMultiplier() { return 0; }
  transition(dailyLossPct: number, drawdownPct: number, lossStreak: number, limits: RiskLimits): CircuitState {
    if (limits.maxDrawdownPercent > 0 && drawdownPct >= limits.maxDrawdownPercent) return new EmergencyState();
    const byDailyLoss = limits.maxDailyLossPercent > 0 ? dailyLossPct / limits.maxDailyLossPercent : 0;
    const byStreak = limits.maxLossStreak > 0 ? lossStreak / limits.maxLossStreak : 0;
    const ratio = Math.max(byDailyLoss, byStreak);
    if (ratio >= REDUCED_FRACTION) return this;
    if (ratio >= CAUTION_FRACTION) return new CautionState();
    return new NormalState();
  }
}

export class EmergencyState implements CircuitState {
  readonly name = 'EMERGENCY' as const;
  canTrade() { return false; }
  riskMultiplier() { return 0; }
  transition(_dailyLossPct: number, drawdownPct: number, _lossStreak: number, limits: RiskLimits): CircuitState {
    if (limits.maxDrawdownPercent > 0 && drawdownPct >= limits.maxDrawdownPercent) return this;
    return new NormalState();
  }
}

/** Factory: creates the initial circuit state. */
export function createCircuitState(): CircuitState {
  return new NormalState();
}

/** Derives circuit state from metrics (backward-compatible with deriveCircuitState). */
export function deriveCircuitStateState(
  dailyLossPct: number,
  drawdownPct: number,
  lossStreak: number,
  limits: RiskLimits,
): CircuitState {
  return new NormalState().transition(dailyLossPct, drawdownPct, lossStreak, limits);
}