import type { SetupMap, SetupScenario } from '../decision/SetupTypes.js';
import { sizePosition } from '../risk/positionSizer.js';
import { breakevenWinRate, costAdjustedRr, costInR, type CostRates } from '../risk/rrProfile.js';
import { positioningPlanSchema } from './schemas.js';
import type {
  PlanAction,
  PlanSizingInputs,
  PositioningPlan,
  PositioningPlanExecution,
  PositioningPlanRisk,
} from './PositioningPlanTypes.js';
import type { MarketBrief, MarketBriefDecision } from './types.js';

/**
 * Same conservative baseline as MarketBriefService.DEFAULT_BRIEF_COSTS (5 bps taker fee + 5 bps
 * slippage). Defined here rather than imported to avoid a builder <-> service import cycle; the
 * service passes its own `costs` into the constructor so the two always agree at runtime.
 */
export const DEFAULT_POSITIONING_COSTS: CostRates = { feeRate: 0.0005, slippageRate: 0.0005 };

/** Funding horizon assumption, matching positionSizer's default (3 x 8h funding periods). */
const DEFAULT_FUNDING_PERIODS = 3;

export interface PositioningPlanBuildArgs {
  /** The validated brief whose decision gate verdict the plan honours. */
  brief: Pick<MarketBrief, 'symbol' | 'generatedAt' | 'dataQuality' | 'decision'>;
  /** The setup map (ledger-applied and annotated) the decision was evaluated on; null when data quality is INVALID. */
  setupMap: SetupMap | null;
  /** Equity/margin/limits inputs for sizePosition(); omit to publish levels and R:R only. */
  sizing?: PlanSizingInputs;
  /** Plan timestamp; defaults to the brief's generatedAt. */
  now?: number;
}

const px = (n: number): string => (n >= 1 ? n.toFixed(2) : n.toFixed(6));
const usd = (n: number): string => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (n: number): string => `${n.toFixed(2)}%`;
const utcStamp = (ts: number): string => {
  const d = new Date(ts);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;
};
const dateStamp = (ts: number): string => new Date(ts).toISOString().slice(0, 10);

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values.filter((v) => v.length > 0))];
}

/**
 * The candidate is the scenario the decision gate actually judged (by scenarioId), else the first
 * TRIGGERED scenario, else the top-ranked remaining scenario. Surfacing it even on a STAND_ASIDE
 * verdict is deliberate: a human reading the plan should see the setup that almost qualified and
 * the reasons it did not.
 */
function pickCandidate(decision: MarketBriefDecision, map: SetupMap | null): SetupScenario | null {
  if (!map || map.scenarios.length === 0) return null;
  if (decision.scenarioId) {
    const byId = map.scenarios.find((s) => s.id === decision.scenarioId);
    if (byId) return byId;
  }
  return map.scenarios.find((s) => s.state === 'TRIGGERED') ?? map.scenarios[0];
}

/** Worst-case fill inside the entry zone: highest price for a long, lowest for a short. */
function worstCaseEntry(scenario: SetupScenario): number {
  return scenario.direction === 'LONG' ? scenario.entryHigh : scenario.entryLow;
}

export class PositioningPlanBuilder {
  private readonly costs: CostRates;

  constructor(costs: CostRates = DEFAULT_POSITIONING_COSTS) {
    this.costs = costs;
  }

  build(args: PositioningPlanBuildArgs): PositioningPlan {
    const now = args.now ?? args.brief.generatedAt;
    const { brief, setupMap } = args;
    const candidate = pickCandidate(brief.decision, setupMap);

    const action: PlanAction =
      brief.decision.action === 'BUY_LONG' || brief.decision.action === 'SELL_SHORT'
        ? brief.decision.action
        : 'STAND_ASIDE';

    const execution = candidate ? this.executionOf(candidate, args.sizing) : null;

    const notes: string[] = [];
    let risk: PositioningPlanRisk | null = null;
    if (args.sizing && candidate && action !== 'STAND_ASIDE') {
      risk = this.riskOf(candidate, args.sizing);
      if (!risk.sized && risk.rejection) {
        notes.push(`Sizing rejected: ${risk.rejection}. Trade nothing until sizing clears.`);
      }
    } else if (args.sizing) {
      notes.push('Sizing skipped: the gate did not qualify a setup for execution.');
    } else {
      notes.push('Sizing skipped: no equity/margin/limits inputs provided; levels and R:R are informational only.');
    }

    const noTradeReasons =
      action === 'STAND_ASIDE'
        ? dedupe([...brief.decision.reasonCodes, ...(setupMap?.noTradeReasons ?? [])]).slice(0, 5)
        : [];

    const managementRules = managementRulesFor(action, candidate, execution, risk, args.sizing?.fundingRate);
    const narrative = this.narrativeOf({
      brief, setupMap, candidate, action, execution, risk, noTradeReasons, notes, managementRules, now,
    });

    const plan: PositioningPlan = {
      schemaVersion: 1,
      planId: `plan_${brief.symbol}_${now}`,
      symbol: brief.symbol,
      generatedAt: now,
      action,
      bias: brief.decision.bias,
      dataQuality: brief.dataQuality,
      mark: setupMap?.mark ?? null,
      decision: brief.decision,
      execution,
      risk,
      managementRules,
      noTradeReasons,
      notes,
      narrative,
    };
    return positioningPlanSchema.parse(plan) as PositioningPlan;
  }

  /**
   * Levels and economics for the candidate setup. Gross and cost-adjusted R:R are both computed
   * from the worst-case fill in the entry zone so a human never sees a better number than their
   * fill can actually deliver (the ledger's engine-convention `rewardRisk` stays on the scenario).
   */
  private executionOf(scenario: SetupScenario, sizing?: PlanSizingInputs): PositioningPlanExecution {
    const entry = worstCaseEntry(scenario);
    const stop = scenario.stopLoss;
    const fundingRate = sizing?.fundingRate;
    const fundingIntervals = sizing?.fundingPeriods ?? DEFAULT_FUNDING_PERIODS;
    const side = scenario.direction;

    const grossRr = Math.abs(scenario.target1 - entry) / Math.abs(entry - stop);
    const effectiveRr = costAdjustedRr({ entry, stopLoss: stop, takeProfit: scenario.target1, side, fundingRate, fundingIntervals }, this.costs);
    const costR = costInR(entry, stop, this.costs);
    const breakeven = breakevenWinRate(entry, stop, scenario.target1, this.costs);

    return {
      setupId: scenario.id,
      kind: scenario.kind,
      state: scenario.state,
      direction: scenario.direction,
      entryLow: scenario.entryLow,
      entryHigh: scenario.entryHigh,
      stopLoss: stop,
      takeProfit1: scenario.target1,
      ...(scenario.target2 !== undefined ? { takeProfit2: scenario.target2 } : {}),
      grossRewardRisk: grossRr,
      costAdjustedRewardRisk: effectiveRr,
      costInR: costR,
      breakevenWinRate: breakeven,
      trigger: scenario.trigger,
      invalidation: scenario.invalidation,
      flowHypothesis: scenario.flowHypothesis,
      thesisExpiresAt: scenario.lifecycle?.expiresAt ?? null,
      entryState: scenario.lifecycle?.entryState ?? null,
      expectedMoveWindow: {
        minMinutes: scenario.expectedMove.minMinutes,
        maxMinutes: scenario.expectedMove.maxMinutes,
      },
    };
  }

  /** Sizing via sizePosition() on the worst-case entry; budget math mirrors the sizer exactly. */
  private riskOf(scenario: SetupScenario, sizing: PlanSizingInputs): PositioningPlanRisk {
    const circuit = sizing.circuitMultiplier ?? 1;
    const multiplier = Math.min(1, sizing.riskMultiplier ?? 1);
    const budgetPct = sizing.limits.maxRiskPerTradePercent * circuit * multiplier;
    const riskBudget = (sizing.equity * budgetPct) / 100;

    const result = sizePosition({
      equity: sizing.equity,
      availableMargin: sizing.availableMargin,
      direction: scenario.direction,
      entry: worstCaseEntry(scenario),
      stop: scenario.stopLoss,
      requestedLeverage: sizing.requestedLeverage,
      fundingRate: sizing.fundingRate,
      fundingPeriods: sizing.fundingPeriods,
      spec: sizing.spec,
      limits: sizing.limits,
      circuitMultiplier: circuit,
      riskMultiplier: sizing.riskMultiplier,
    });

    if (!result.ok) {
      return {
        sized: false,
        rejection: result.rejection,
        equity: sizing.equity,
        riskBudget,
        riskBudgetPct: budgetPct,
        quantity: 0,
        notional: 0,
        marginRequired: 0,
        leverage: result.leverage,
        riskAmount: 0,
        riskAmountPct: 0,
        effectiveRiskPerUnit: 0,
        feePerUnit: 0,
        fundingPerUnit: 0,
        warnings: result.warnings,
      };
    }
    return {
      sized: true,
      equity: sizing.equity,
      riskBudget,
      riskBudgetPct: budgetPct,
      quantity: result.quantity,
      notional: result.notional,
      marginRequired: result.marginRequired,
      leverage: result.leverage,
      riskAmount: result.riskAmount,
      riskAmountPct: sizing.equity > 0 ? (result.riskAmount / sizing.equity) * 100 : 0,
      effectiveRiskPerUnit: result.effectiveRiskPerUnit,
      feePerUnit: result.feePerUnit,
      fundingPerUnit: result.fundingPerUnit,
      warnings: result.warnings,
    };
  }

  private narrativeOf(input: {
    brief: PositioningPlanBuildArgs['brief'];
    setupMap: SetupMap | null;
    candidate: SetupScenario | null;
    action: PlanAction;
    execution: PositioningPlanExecution | null;
    risk: PositioningPlanRisk | null;
    noTradeReasons: readonly string[];
    notes: readonly string[];
    managementRules: readonly string[];
    now: number;
  }): string {
    const { brief, setupMap, candidate, action, execution, risk, noTradeReasons, notes, managementRules, now } = input;
    const lines: string[] = [];

    const actionText = action === 'STAND_ASIDE' ? 'STAND ASIDE' : action === 'BUY_LONG' ? 'BUY LONG' : 'SELL SHORT';
    lines.push(`POSITIONING PLAN - ${brief.symbol} (USD\u24C8-M)`);
    lines.push(`${dateStamp(now)} \u00B7 Action: ${actionText} \u00B7 Bias: ${brief.decision.bias} \u00B7 Data: ${brief.dataQuality.status}`);
    if (setupMap) {
      lines.push(`Mark: ${px(setupMap.mark)} \u00B7 Location: ${setupMap.location} \u00B7 Regime: ${setupMap.regime} \u00B7 15m trend: ${setupMap.ltfTrend}`);
    }

    if (execution) {
      lines.push('');
      lines.push('EXECUTION');
      lines.push(`Setup: ${execution.kind} (${execution.state}) \u00B7 id ${execution.setupId}`);
      lines.push(`Entry zone: ${px(execution.entryLow)} - ${px(execution.entryHigh)}`);
      lines.push(`Stop: ${px(execution.stopLoss)}`);
      const tpLine = execution.takeProfit2 !== undefined
        ? `TP1 ${px(execution.takeProfit1)} \u00B7 TP2 ${px(execution.takeProfit2)}`
        : `TP1 ${px(execution.takeProfit1)} (no TP2 derived)`;
      lines.push(`Targets: ${tpLine}`);
      lines.push(`R:R to TP1 (worst-case fill): ${execution.grossRewardRisk.toFixed(2)} gross \u00B7 ${execution.costAdjustedRewardRisk.toFixed(2)} after costs`);
      lines.push(`Round-trip cost: ${execution.costInR.toFixed(2)}R \u00B7 Breakeven win rate: ${pct(execution.breakevenWinRate)}`);
      lines.push(`Trigger: ${execution.trigger}`);
      lines.push(`Flow hypothesis: ${execution.flowHypothesis}`);
      if (execution.thesisExpiresAt !== null) lines.push(`Thesis expires: ${utcStamp(execution.thesisExpiresAt)} \u00B7 Entry state: ${execution.entryState}`);
    } else {
      lines.push('');
      lines.push('EXECUTION');
      lines.push('No admissible setup on this cycle.');
    }

    lines.push('');
    lines.push('RISK');
    if (risk && risk.sized) {
      const leveraged = risk.leverage > 0 ? ` @ ${risk.leverage}x` : '';
      lines.push(`Risk budget: ${usd(risk.riskBudget)} (${pct(risk.riskBudgetPct)} of ${usd(risk.equity)})`);
      lines.push(`Size: ${risk.quantity} contracts \u00B7 Notional: ${usd(risk.notional)} \u00B7 Margin: ${usd(risk.marginRequired)}${leveraged}`);
      lines.push(`Loss at stop: ${usd(risk.riskAmount)} (${pct(risk.riskAmountPct)} of equity) incl. fees ${usd(risk.feePerUnit * risk.quantity)} \u00B7 funding ${usd(risk.fundingPerUnit * risk.quantity)}`);
      if (risk.warnings.length > 0) lines.push(`Warnings: ${risk.warnings.join('; ')}`);
    } else if (risk) {
      lines.push(`Sizing rejected: ${risk.rejection ?? 'unknown reason'}`);
      if (risk.warnings.length > 0) lines.push(`Warnings: ${risk.warnings.join('; ')}`);
    } else {
      lines.push('Not sized: no equity/limits inputs were provided.');
    }

    lines.push('');
    lines.push('MANAGEMENT');
    managementRules.forEach((rule, i) => lines.push(`${i + 1}. ${rule}`));

    if (candidate && execution) {
      lines.push('');
      lines.push('INVALIDATION');
      lines.push(execution.invalidation);
    }

    if (noTradeReasons.length > 0) {
      lines.push('');
      lines.push('WHY STAND ASIDE');
      noTradeReasons.forEach((reason) => lines.push(`- ${reason}`));
    }

    if (notes.length > 0) {
      lines.push('');
      lines.push('NOTES');
      notes.forEach((note) => lines.push(`- ${note}`));
    }

    return lines.join('\n');
  }
}

function managementRulesFor(
  action: PlanAction,
  scenario: SetupScenario | null,
  execution: PositioningPlanExecution | null,
  risk: PositioningPlanRisk | null,
  fundingRate: number | undefined,
): string[] {
  const rules: string[] = [];
  if (action === 'STAND_ASIDE' || !scenario || !execution) {
    rules.push('Do not enter: the deterministic gate did not qualify this setup.');
    rules.push('Re-evaluate on the next brief; do not chase price into the zone.');
  } else {
    if (scenario.target2 !== undefined) {
      rules.push(`Take partial profit at TP1 ${px(scenario.target1)} and move the stop to breakeven.`);
      rules.push(`Run the remainder to TP2 ${px(scenario.target2)} or thesis expiry, whichever comes first.`);
    } else {
      rules.push(`Exit fully at TP1 ${px(scenario.target1)}; no TP2 was derived beyond it.`);
    }
    if (execution.thesisExpiresAt !== null) {
      rules.push(`Cancel any unfilled working order at thesis expiry ${utcStamp(execution.thesisExpiresAt)}.`);
    }
    if (execution.entryState === 'ENTRY_MISSED') {
      rules.push('Entry was missed (price ran past the zone): do not chase; wait for a fresh setup.');
    } else if (execution.entryState === 'WAITING_ENTRY') {
      rules.push('Work a limit order inside the entry zone; do not market-chase beyond it.');
    }
    if (risk && !risk.sized) {
      rules.push('Sizing was rejected: trade nothing until equity/limits allow a compliant size.');
    }
    if (fundingRate !== undefined) {
      rules.push(`Funding at plan time: ${(fundingRate * 100).toFixed(4)}% per 8h; holding through funding changes the math.`);
    }
  }
  rules.push('On invalidation: flat, and no re-entry without a newly triggered setup.');
  return rules;
}
