import type { Side } from '../../types.js';
import { tierForNotional, type MaintenanceTier } from '../../risk/liquidation.js';
import { dec, floorToStep } from '../../risk/primitives.js';

/**
 * NAPM liquidation-risk engine (rollout phase 2). Deterministic and I/O-free: it reads the basket's
 * aggregate position and answers the only question that matters before any capital moves — "what
 * does this action do to the liquidation price, the margin ratio and the defensive band?"
 *
 * Two separate risk measures are monitored, never one alone: percentage distance between mark and
 * liquidation price, and the maintenance-to-balance margin ratio. A position can look comfortable
 * on distance while an exposure bracket has already raised its maintenance requirement.
 *
 * The theoretical `walletLiquidationPrice` generalizes `isolatedLiquidationPrice` to an explicit
 * collateral wallet (M = W instead of q·E/L). It exists for SIMULATION of hypothetical actions; the
 * live defensive bands must be classified from the exchange-reported liquidation price whenever the
 * venue provides one. Simulate first, execute, then re-fetch the position and verify the actual
 * result against the projection.
 */

export type DefenseBand = 'NORMAL' | 'WARNING' | 'DEFENSE' | 'HIGH_RISK' | 'CRITICAL' | 'LIQUIDATION';

const BAND_RANK: Record<DefenseBand, number> = {
  NORMAL: 0, WARNING: 1, DEFENSE: 2, HIGH_RISK: 3, CRITICAL: 4, LIQUIDATION: 5,
};

/** Liquidation-distance bands and margin-ratio overrides. Initial design thresholds, to be tuned by replay. */
export interface NapmBandPolicy {
  /** distance > warningPct is NORMAL (25). */
  readonly warningPct: number;
  /** warningPct >= distance > defensePct is WARNING (20). */
  readonly defensePct: number;
  /** defensePct >= distance > highRiskPct is DEFENSE (15). */
  readonly highRiskPct: number;
  /** highRiskPct >= distance >= criticalPct is HIGH_RISK; below is CRITICAL (10). */
  readonly criticalPct: number;
  /** margin ratio >= this enters defensive mode even when distance looks fine (80). */
  readonly marginRatioDefensivePct: number;
  /** margin ratio >= this prioritizes reduction (90). */
  readonly marginRatioCriticalPct: number;
  /** margin ratio >= this means the maintenance-margin liquidation condition is reached (100). */
  readonly marginRatioLiquidationPct: number;
}

/** Scale-in ceilings: add-ons need their own confirmed setup, and never exceed these quantities. */
export interface NapmScaleInPolicy {
  /** Maximum number of add-on entries after the initial position (2). */
  readonly maxAddOns: number;
  /** Slot ceiling multipliers on the slot-0 base quantity: [0.5, 0.25]. */
  readonly addOnMultipliers: readonly number[];
  /** A scale-in must leave the projected liquidation distance above this floor (25). */
  readonly minLiqDistancePct: number;
  /** Implied-leverage (notional / committed collateral) ceiling for the basket after a scale-in (3). */
  readonly maxImpliedLeverage: number;
}

export interface NapmPolicy {
  readonly bands: NapmBandPolicy;
  readonly scaleIn: NapmScaleInPolicy;
}

export const DEFAULT_NAPM_POLICY: NapmPolicy = {
  bands: {
    warningPct: 25, defensePct: 20, highRiskPct: 15, criticalPct: 10,
    marginRatioDefensivePct: 80, marginRatioCriticalPct: 90, marginRatioLiquidationPct: 100,
  },
  scaleIn: { maxAddOns: 2, addOnMultipliers: [0.5, 0.25], minLiqDistancePct: 25, maxImpliedLeverage: 3 },
};

/**
 * Percentage distance from mark to liquidation, signed from the position's safety view: positive is
 * buffer, zero is at the liquidation price, negative is already through it. Null when either price
 * is unusable (Binance reports 0 for positions with no liquidation, e.g. one-way cross).
 */
export function liquidationDistancePct(side: Side, mark: number, liquidationPrice: number): number | null {
  if (!(mark > 0) || !(liquidationPrice > 0) || !Number.isFinite(liquidationPrice)) return null;
  const raw = side === 'LONG' ? mark - liquidationPrice : liquidationPrice - mark;
  return (raw / mark) * 100;
}

/**
 * Maintenance margin relative to margin balance, in percent. Binance recommends keeping this below
 * 80%; at 100% the position meets the liquidation condition. Null while the balance is not positive.
 */
export function marginRatioPct(maintenanceMargin: number, marginBalance: number): number | null {
  if (!(marginBalance > 0) || !Number.isFinite(maintenanceMargin)) return null;
  return (maintenanceMargin / marginBalance) * 100;
}

/** Maintenance margin at a notional through the venue's brackets: max(0, notional*mmr - cum). */
export function maintenanceMarginFor(notional: number, tiers: readonly MaintenanceTier[]): number | null {
  if (!Number.isFinite(notional)) return null;
  const tier = tierForNotional(tiers, notional);
  if (!tier) return null;
  return Math.max(0, notional * tier.maintMarginRatio - tier.cumMaintenance);
}

export interface WalletLiquidationInput {
  readonly side: Side;
  /** Average entry of the position being solved (or projected). */
  readonly entry: number;
  readonly qty: number;
  /** Isolated collateral committed to the position (the isolated wallet, excluding unrealized PnL). */
  readonly wallet: number;
  readonly tiers: readonly MaintenanceTier[];
}

/**
 * Isolated-margin liquidation price from an explicit collateral wallet, with the tier re-picked at
 * the liquidation notional so a costlier bracket always wins:
 *   LONG:  W + q(P - E) = q*P*mmr - cum   =>   P = (q*E - W - cum) / (q * (1 - mmr))
 *   SHORT: W + q(E - P) = q*P*mmr - cum   =>   P = (q*E + W + cum) / (q * (1 + mmr))
 * With W = q*E/L this reproduces `isolatedLiquidationPrice` exactly. Null on unusable inputs.
 */
export function walletLiquidationPrice(input: WalletLiquidationInput): number | null {
  const { side, entry, qty, wallet, tiers } = input;
  if (!(entry > 0) || !(qty > 0) || !Number.isFinite(wallet) || wallet < 0 || tiers.length === 0) return null;
  let tier = tierForNotional(tiers, entry * qty);
  if (!tier) return null;
  const solve = (t: MaintenanceTier): number => side === 'LONG'
    ? (entry * qty - wallet - t.cumMaintenance) / (qty * (1 - t.maintMarginRatio))
    : (entry * qty + wallet + t.cumMaintenance) / (qty * (1 + t.maintMarginRatio));
  let price = solve(tier);
  for (let step = 0; step < 5; step++) {
    const atLiquidation = tierForNotional(tiers, Math.max(0, price) * qty);
    if (!atLiquidation || atLiquidation.maintMarginRatio <= tier.maintMarginRatio) break;
    tier = atLiquidation;
    price = solve(tier);
  }
  if (!Number.isFinite(price)) return null;
  return Math.max(0, price);
}

/**
 * The defensive band from the two risk measures. Distance bands: >25 NORMAL, >20 WARNING (freeze
 * unplanned scale-ins), >15 DEFENSE (collateral within reserve limits), >=10 HIGH_RISK (reduce,
 * never average), below CRITICAL (emergency reduce or flatten). The margin-ratio override can
 * only escalate the band, never relax it: >=80 at least DEFENSE, >=90 at least CRITICAL, >=100
 * LIQUIDATION. An unknown distance is treated as CRITICAL — an unmeasured buffer is not a buffer.
 */
export function classifyBand(
  liqDistancePct: number | null,
  marginRatioPct: number | null,
  policy: NapmBandPolicy = DEFAULT_NAPM_POLICY.bands,
): DefenseBand {
  let band: DefenseBand;
  if (liqDistancePct === null || !Number.isFinite(liqDistancePct)) band = 'CRITICAL';
  else if (liqDistancePct > policy.warningPct) band = 'NORMAL';
  else if (liqDistancePct > policy.defensePct) band = 'WARNING';
  else if (liqDistancePct > policy.highRiskPct) band = 'DEFENSE';
  else if (liqDistancePct >= policy.criticalPct) band = 'HIGH_RISK';
  else band = 'CRITICAL';
  const escalate = (floor: DefenseBand): DefenseBand =>
    BAND_RANK[floor] > BAND_RANK[band] ? floor : band;
  if (marginRatioPct !== null && Number.isFinite(marginRatioPct)) {
    if (marginRatioPct >= policy.marginRatioLiquidationPct) return 'LIQUIDATION';
    if (marginRatioPct >= policy.marginRatioCriticalPct) band = escalate('CRITICAL');
    if (marginRatioPct >= policy.marginRatioDefensivePct) band = escalate('DEFENSE');
  }
  return band;
}

export interface NapmAction {
  readonly type: 'ADD_MARGIN' | 'ADD_POSITION' | 'REDUCE_POSITION';
}

/**
 * A proposed capital or exposure action. ADD_MARGIN commits collateral (quantity and average entry
 * unchanged); ADD_POSITION is a scale-in fill (quantity and average entry change); REDUCE_POSITION
 * is a reduce-only partial close. The three are never interchangeable: adding contracts can improve
 * the average entry while moving the liquidation price closer.
 */
export type NapmActionRequest =
  | (NapmAction & { readonly type: 'ADD_MARGIN'; readonly amount: number })
  | (NapmAction & { readonly type: 'ADD_POSITION'; readonly qty: number; readonly price: number })
  | (NapmAction & { readonly type: 'REDUCE_POSITION'; readonly qty: number; readonly price: number });

export interface NapmLotRules {
  readonly step: number;
  readonly minQty: number;
  readonly minNotional: number;
}

/** The basket and account context a simulation runs against. */
export interface NapmSimulationInput {
  readonly side: Side;
  readonly openQty: number;
  readonly averageEntry: number;
  /** Isolated collateral currently committed (the net of the margin adjustments). */
  readonly isolatedWallet: number;
  readonly markPrice: number;
  readonly tiers: readonly MaintenanceTier[];
  /** Exchange-reported liquidation price; the `before` view classifies from it when present. */
  readonly exchangeLiquidationPrice?: number | null;
  /** Slot-0 base quantity from the basket ledger. */
  readonly baseQty: number;
  /** Add-on slots already consumed from the basket ledger. */
  readonly addOnsUsed: number;
  /** Uncommitted capital the risk engine may still allocate; omit to skip the reserve check with a note. */
  readonly availableReserve?: number;
  readonly lot?: NapmLotRules;
  readonly policy?: NapmPolicy;
}

/** One before/after view of the basket's margin state. */
export interface NapmProjection {
  readonly openQty: number;
  readonly averageEntry: number;
  readonly notional: number;
  readonly isolatedWallet: number;
  readonly maintenanceMargin: number | null;
  /** wallet + unrealized PnL at the mark. */
  readonly marginBalance: number;
  readonly marginRatioPct: number | null;
  /** notional / isolatedWallet, or null while either is not positive. */
  readonly impliedLeverage: number | null;
  /** Theoretical wallet-based liquidation price (the projection's own estimate). */
  readonly theoreticalLiquidationPrice: number | null;
  /** The exchange-reported price on the `before` view, when the venue supplied one. */
  readonly exchangeLiquidationPrice: number | null;
  /** Distance measured from the exchange price when present, else the theoretical one. */
  readonly liqDistancePct: number | null;
  readonly band: DefenseBand;
}

export interface NapmSimulation {
  readonly action: NapmActionRequest;
  /** True only when no rule rejected the action. */
  readonly approved: boolean;
  readonly rejections: string[];
  readonly notes: string[];
  readonly before: NapmProjection;
  readonly after: NapmProjection;
}

function project(input: NapmSimulationInput, over: { openQty: number; averageEntry: number; wallet: number }): NapmProjection {
  const policy = input.policy ?? DEFAULT_NAPM_POLICY;
  const { side, markPrice, tiers } = input;
  const notional = over.openQty * over.averageEntry;
  // Maintenance requirement is live: it follows the position's value at the MARK, not the cost basis
  const maintenanceMargin = over.openQty > 0 && markPrice > 0 ? maintenanceMarginFor(over.openQty * markPrice, tiers) : null;
  const unrealized = over.openQty > 0 ? (markPrice - over.averageEntry) * over.openQty * (side === 'LONG' ? 1 : -1) : 0;
  const marginBalance = over.wallet + unrealized;
  const ratio = maintenanceMargin !== null ? marginRatioPct(maintenanceMargin, marginBalance) : null;
  const impliedLeverage = over.wallet > 0 && notional > 0 ? notional / over.wallet : null;
  const theoretical = walletLiquidationPrice({ side, entry: over.averageEntry, qty: over.openQty, wallet: over.wallet, tiers });
  const exchange = input.exchangeLiquidationPrice && input.exchangeLiquidationPrice > 0 ? input.exchangeLiquidationPrice : null;
  const distance = exchange !== null ? liquidationDistancePct(side, markPrice, exchange) : theoretical !== null ? liquidationDistancePct(side, markPrice, theoretical) : null;
  return {
    openQty: over.openQty,
    averageEntry: over.averageEntry,
    notional,
    isolatedWallet: over.wallet,
    maintenanceMargin,
    marginBalance,
    marginRatioPct: ratio,
    impliedLeverage,
    theoreticalLiquidationPrice: theoretical,
    exchangeLiquidationPrice: exchange,
    liqDistancePct: distance,
    // A flat basket carries no liquidation risk regardless of what the stale measures say
    band: over.openQty <= 0 ? 'NORMAL' : classifyBand(distance, ratio, policy.bands),
  };
}

function floorQty(qty: number, lot: NapmLotRules | undefined): { qty: number; floored: boolean } {
  if (!lot || !(lot.step > 0)) return { qty, floored: false };
  const floored = floorToStep(dec(qty), dec(lot.step)).toNumber();
  return { qty: floored, floored: floored < qty };
}

/**
 * Simulate one capital or exposure action and approve or reject it deterministically. Rules:
 *  ADD_MARGIN — positive amount within the uncommitted reserve; moves liquidation away, changes
 *    neither quantity nor average entry. This is the primary defensive operation.
 *  ADD_POSITION — only with an add-on slot left, within the slot ceiling on the base quantity,
 *    keeping implied leverage under the ceiling and the projected liquidation distance above the
 *    floor and the projected margin ratio below the defensive threshold. Never approved merely to
 *    rescue a losing position; the caller must gate it on an independently confirmed setup.
 *  REDUCE_POSITION — reduce-only, lot-respecting; a full close is always permitted, a partial close
 *    must satisfy the exchange minimums itself and leave a remainder that satisfies them too.
 * No action is approved against a basket with no open quantity.
 */
export function simulateAction(action: NapmActionRequest, input: NapmSimulationInput): NapmSimulation {
  const policy = input.policy ?? DEFAULT_NAPM_POLICY;
  const before = project(input, { openQty: input.openQty, averageEntry: input.averageEntry, wallet: input.isolatedWallet });
  // The exchange-reported liquidation price describes the basket as it is now; every hypothetical
  // projection after an action must use the theoretical solver, never the stale exchange price.
  const projected = { ...input, exchangeLiquidationPrice: null };
  const rejections: string[] = [];
  const notes: string[] = [];

  if (!(input.openQty > 0)) {
    rejections.push('no open basket to manage');
  }

  let after = before;
  if (action.type === 'ADD_MARGIN') {
    if (!(action.amount > 0)) rejections.push('ADD_MARGIN amount must be positive');
    if (input.availableReserve !== undefined) {
      if (action.amount > input.availableReserve) {
        rejections.push(`ADD_MARGIN ${action.amount} exceeds the uncommitted reserve ${input.availableReserve}`);
      }
    } else {
      notes.push('reserve not supplied: reserve-limit check skipped');
    }
    if (rejections.length === 0) {
      after = project(projected, { openQty: input.openQty, averageEntry: input.averageEntry, wallet: input.isolatedWallet + action.amount });
      notes.push('collateral only: quantity and average entry unchanged, liquidation moves away');
    }
  } else if (action.type === 'ADD_POSITION') {
    if (!(action.qty > 0)) rejections.push('ADD_POSITION quantity must be positive');
    if (!(action.price > 0)) rejections.push('ADD_POSITION price must be positive');
    if (input.addOnsUsed >= policy.scaleIn.maxAddOns) {
      rejections.push(`scale-in budget exhausted: ${policy.scaleIn.maxAddOns} add-ons maximum`);
    } else {
      const ceiling = policy.scaleIn.addOnMultipliers[Math.min(input.addOnsUsed, policy.scaleIn.addOnMultipliers.length - 1)] * input.baseQty;
      if (action.qty > ceiling) {
        rejections.push(`add-on quantity ${action.qty} exceeds the slot ceiling ${ceiling} (multiplier x base quantity)`);
      }
    }
    const floored = floorQty(action.qty, input.lot);
    if (floored.floored) notes.push(`add-on quantity floored to the lot step: ${action.qty} -> ${floored.qty}`);
    if (rejections.length === 0 && floored.qty > 0) {
      const newQty = input.openQty + floored.qty;
      const newAverageEntry = (input.openQty * input.averageEntry + floored.qty * action.price) / newQty;
      after = project(projected, { openQty: newQty, averageEntry: newAverageEntry, wallet: input.isolatedWallet });
      if (after.impliedLeverage !== null && after.impliedLeverage > policy.scaleIn.maxImpliedLeverage) {
        rejections.push(`projected implied leverage ${after.impliedLeverage.toFixed(2)}x exceeds the ceiling ${policy.scaleIn.maxImpliedLeverage}x: commit collateral first`);
      }
      if (after.liqDistancePct === null || after.liqDistancePct <= policy.scaleIn.minLiqDistancePct) {
        rejections.push(`projected liquidation distance ${after.liqDistancePct?.toFixed(2) ?? 'unknown'}% does not clear the scale-in floor ${policy.scaleIn.minLiqDistancePct}%`);
      }
      if (after.marginRatioPct !== null && after.marginRatioPct >= policy.bands.marginRatioDefensivePct) {
        rejections.push(`projected margin ratio ${after.marginRatioPct.toFixed(1)}% breaches the defensive threshold ${policy.bands.marginRatioDefensivePct}%`);
      }
      if (rejections.length === 0) {
        notes.push(`scale-in: average entry ${input.averageEntry} -> ${newAverageEntry}, existing unrealized PnL unchanged`);
      }
    } else if (rejections.length === 0) {
      rejections.push('add-on quantity floors to zero at the lot step');
    }
  } else {
    if (!(action.qty > 0)) rejections.push('REDUCE_POSITION quantity must be positive');
    if (action.qty > input.openQty) rejections.push(`cannot reduce ${action.qty} beyond the open quantity ${input.openQty}`);
    const floored = floorQty(action.qty, input.lot);
    if (floored.floored) notes.push(`reduce quantity floored to the lot step: ${action.qty} -> ${floored.qty}`);
    const fullClose = floored.qty >= input.openQty;
    if (rejections.length === 0 && !fullClose) {
      if (floored.qty <= 0) {
        rejections.push('reduce quantity floors to zero at the lot step');
      } else if (input.lot && (floored.qty < input.lot.minQty || floored.qty * input.markPrice < input.lot.minNotional)) {
        rejections.push(`partial reduce ${floored.qty} (notional ${floored.qty * input.markPrice}) is below the exchange minimums (qty ${input.lot.minQty}, notional ${input.lot.minNotional})`);
      }
      const remainder = input.openQty - floored.qty;
      if (input.lot && remainder > 0 && remainder < input.lot.minQty) {
        rejections.push(`remainder ${remainder} would fall below the minimum quantity ${input.lot.minQty}: close fully instead`);
      } else if (input.lot && remainder > 0 && remainder * input.markPrice < input.lot.minNotional) {
        rejections.push(`remainder notional ${remainder * input.markPrice} would fall below the minimum ${input.lot.minNotional}: close fully instead`);
      }
    }
    if (rejections.length === 0) {
      const remainder = fullClose ? 0 : input.openQty - floored.qty;
      after = project(projected, { openQty: remainder, averageEntry: input.averageEntry, wallet: input.isolatedWallet });
      notes.push(fullClose
        ? 'full close: remaining exposure to zero, realized PnL booked by the accountant at the fill price'
        : 'reduce-only: exposure and maintenance margin fall, liquidation moves away');
    }
  }

  return { action, approved: rejections.length === 0, rejections, notes, before, after };
}
