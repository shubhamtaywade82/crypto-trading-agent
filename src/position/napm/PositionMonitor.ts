import type { MaintenanceTier } from '../../risk/liquidation.js';
import { tierForNotional } from '../../risk/liquidation.js';
import type { CostRates } from '../../risk/rrProfile.js';
import type { Side } from '../../types.js';
import { computeBasket, type BasketComputation, type BasketLedger } from './BasketAccountant.js';
import {
  classifyBand, DEFAULT_NAPM_POLICY, liquidationDistancePct, marginRatioPct, maintenanceMarginFor,
  walletLiquidationPrice, type DefenseBand, type NapmPolicy,
} from './LiquidationRiskEngine.js';
import type { NapmPositionRiskView } from './BinancePositionGateway.js';

/**
 * NAPM position monitor (rollout phase 3): builds the PositionSnapshot — the one view every
 * defensive decision reads — and turns the defensive band into a mandate.
 *
 * The snapshot joins three sources and refuses to trust any of them alone: the basket ledger
 * (replayed from the journal, authoritative for quantity, entry and capital), the venue's
 * positionRisk row (authoritative for the live liquidation price and the wallet) and the mark.
 * Where they disagree the disagreement is surfaced: a quantity drift sets the reconciliation
 * flag; a wallet drift is informational, because the venue retains realized PnL in the
 * isolated wallet until it is withdrawn. A stale mark, stale tiers or a missing venue row while
 * the ledger is open is data degradation: the band escalates to CRITICAL, because an unmeasured
 * buffer is not a buffer.
 *
 * The two solvers answer the mandate's follow-up question in closed form: how much collateral
 * (or how much quantity) restores a target liquidation distance. Both invert the same
 * wallet-liquidation algebra the risk engine uses, and both verify their answer through
 * `walletLiquidationPrice` before proposing anything.
 */

export type NapmMandateKind = 'NONE' | 'FREEZE_SCALE_INS' | 'ADD_MARGIN' | 'REDUCE' | 'EMERGENCY_REDUCE' | 'FLATTEN';

export interface NapmMandate { readonly kind: NapmMandateKind; readonly rationale: string }

/** The mandated response per band. ADD_MARGIN is the primary defense; reduce, never average, below that. */
export function defensiveMandate(band: DefenseBand): NapmMandate {
  switch (band) {
    case 'NORMAL': return { kind: 'NONE', rationale: 'buffer comfortable: manage normally' };
    case 'WARNING': return { kind: 'FREEZE_SCALE_INS', rationale: 'buffer thinning: freeze unplanned scale-ins' };
    case 'DEFENSE': return { kind: 'ADD_MARGIN', rationale: 'defensive band: commit collateral within the reserve' };
    case 'HIGH_RISK': return { kind: 'REDUCE', rationale: 'high risk: reduce, never average' };
    case 'CRITICAL': return { kind: 'EMERGENCY_REDUCE', rationale: 'critical band: emergency reduce or flatten' };
    case 'LIQUIDATION': return { kind: 'FLATTEN', rationale: 'liquidation condition reached: flatten immediately' };
  }
}

export interface NapmMarketInput {
  readonly markPrice: number;
  /** Age of the mark in ms, or null when it cannot be measured. */
  readonly markAgeMs: number | null;
  readonly tiers: readonly MaintenanceTier[];
  readonly tiersStale: boolean;
  /** The venue's positionRisk view for the basket's symbol, or null when it reports none. */
  readonly venue: NapmPositionRiskView | null;
}

export interface NapmMonitorConfig {
  readonly markMaxAgeMs: number;
  readonly qtyDriftTolerance: number;
  readonly walletDriftTolerance: number;
  readonly policy: NapmPolicy;
}

export const DEFAULT_NAPM_MONITOR_CONFIG: NapmMonitorConfig = {
  markMaxAgeMs: 30_000, qtyDriftTolerance: 1e-6, walletDriftTolerance: 0.01, policy: DEFAULT_NAPM_POLICY,
};

export interface NapmPositionSnapshot {
  readonly symbol: string;
  readonly side: Side;
  readonly markPrice: number;
  readonly markAgeMs: number | null;
  readonly dataStale: boolean;
  readonly staleReason: string | null;
  readonly band: DefenseBand;
  readonly mandate: NapmMandate;
  readonly basket: BasketComputation;
  readonly flat: boolean;
  readonly venueQty: number | null;
  readonly ledgerQty: number;
  readonly qtyDrift: number | null;
  readonly venueWallet: number | null;
  readonly walletDrift: number | null;
  readonly exchangeLiquidationPrice: number | null;
  readonly theoreticalLiquidationPrice: number | null;
  readonly liqDistancePct: number | null;
  readonly maintenanceMargin: number | null;
  readonly marginBalance: number | null;
  readonly marginRatioPct: number | null;
  readonly alerts: readonly string[];
  readonly needsReconciliation: boolean;
}

/** Joins ledger, venue and mark into the one snapshot every defensive decision reads. */
export function buildSnapshot(
  ledger: BasketLedger, market: NapmMarketInput, costs: CostRates, config: NapmMonitorConfig = DEFAULT_NAPM_MONITOR_CONFIG,
): NapmPositionSnapshot {
  return buildSnapshotWith(ledger, computeBasket(ledger, market.markPrice, costs), market, config);
}

/**
 * `buildSnapshot` for a caller that already ran the accountant (e.g. the brief, which needs the
 * basket numbers anyway); the snapshot reuses that computation instead of recomputing it.
 */
export function buildSnapshotWith(
  ledger: BasketLedger, basket: BasketComputation, market: NapmMarketInput,
  config: NapmMonitorConfig = DEFAULT_NAPM_MONITOR_CONFIG,
): NapmPositionSnapshot {
  const flat = basket.openQty <= 0;
  const alerts: string[] = [];

  const markStale = market.markAgeMs === null || market.markAgeMs > config.markMaxAgeMs;
  const venueMissing = !flat && market.venue === null;
  if (markStale && !flat) alerts.push(`mark age ${market.markAgeMs ?? 'unknown'}ms exceeds ${config.markMaxAgeMs}ms`);
  if (market.tiersStale && !flat) alerts.push('maintenance tiers stale');
  if (venueMissing) alerts.push('venue reports no position while the ledger is open: reconcile');
  const dataStale = !flat && (markStale || market.tiersStale || venueMissing);
  const staleReason = markStale ? 'stale mark' : market.tiersStale ? 'stale maintenance tiers' : venueMissing ? 'venue row missing' : null;

  const venueQty = market.venue?.qty ?? null;
  const qtyDrift = venueQty !== null ? venueQty - basket.openQty : null;
  const needsReconciliation = qtyDrift !== null && Math.abs(qtyDrift) > config.qtyDriftTolerance;
  if (needsReconciliation) alerts.push(`venue quantity ${venueQty} differs from the ledger ${basket.openQty} by ${qtyDrift}`);
  const venueWallet = market.venue?.isolatedWallet ?? null;
  const walletDrift = venueWallet !== null ? venueWallet - basket.collateralCommitted : null;
  if (venueWallet !== null && walletDrift !== null && Math.abs(walletDrift) > config.walletDriftTolerance) {
    alerts.push(`venue isolated wallet ${venueWallet.toFixed(2)} vs committed collateral ${basket.collateralCommitted.toFixed(2)}: the venue retains realized PnL until withdrawn`);
  }

  const exchangeLiquidationPrice = market.venue?.liquidationPrice ?? null;
  const theoretical = flat ? null
    : walletLiquidationPrice({ side: ledger.side, entry: basket.averageEntry, qty: basket.openQty, wallet: basket.collateralCommitted, tiers: market.tiers });
  const liqDistancePct = flat ? null
    : exchangeLiquidationPrice !== null ? liquidationDistancePct(ledger.side, market.markPrice, exchangeLiquidationPrice)
      : theoretical !== null ? liquidationDistancePct(ledger.side, market.markPrice, theoretical) : null;
  const maintenanceMargin = flat ? null : maintenanceMarginFor(basket.openQty * market.markPrice, market.tiers);
  const marginBalance = flat ? null : basket.collateralCommitted + basket.unrealizedPnl;
  const ratio = !flat && maintenanceMargin !== null && marginBalance !== null ? marginRatioPct(maintenanceMargin, marginBalance) : null;

  // A flat basket carries no liquidation risk; degraded data on an open one is CRITICAL: unmeasured is not safe
  let band: DefenseBand = flat ? 'NORMAL' : classifyBand(liqDistancePct, ratio, config.policy.bands);
  if (dataStale) {
    alerts.push(`data degraded (${staleReason}): band escalated to CRITICAL`);
    band = 'CRITICAL';
  }

  return {
    symbol: ledger.symbol, side: ledger.side, markPrice: market.markPrice, markAgeMs: market.markAgeMs,
    dataStale, staleReason, band, mandate: defensiveMandate(band), basket, flat,
    venueQty, ledgerQty: basket.openQty, qtyDrift, venueWallet, walletDrift,
    exchangeLiquidationPrice, theoreticalLiquidationPrice: theoretical,
    liqDistancePct, maintenanceMargin, marginBalance, marginRatioPct: ratio,
    alerts, needsReconciliation,
  };
}

export interface NapmDistanceRepair {
  /** USDT to commit, or null when collateral cannot reach the target (already beyond it, or unsolvable). */
  readonly amountUsdt: number | null;
  readonly projectedLiquidationPrice: number | null;
  readonly note: string;
}

/**
 * How much isolated collateral restores a target liquidation distance, in closed form. Inverts
 * the wallet solver at the target price — LONG: P = m(1-t) gives W = qE - cum - P q (1-mmr);
 * SHORT: P = m(1+t) gives W = P q (1+mmr) - qE - cum — then verifies the answer through
 * `walletLiquidationPrice` before proposing it. The tier is picked at the target's liquidation
 * notional, so a costlier bracket always wins.
 */
export function marginToRestoreDistance(
  side: Side, entry: number, qty: number, wallet: number,
  tiers: readonly MaintenanceTier[], mark: number, targetDistancePct: number,
): NapmDistanceRepair {
  if (!(entry > 0) || !(qty > 0) || !(mark > 0) || !(wallet >= 0) || tiers.length === 0) {
    return { amountUsdt: null, projectedLiquidationPrice: null, note: 'unusable inputs' };
  }
  const t = targetDistancePct / 100;
  const targetPrice = side === 'LONG' ? mark * (1 - t) : mark * (1 + t);
  if (!(targetPrice > 0)) return { amountUsdt: null, projectedLiquidationPrice: null, note: 'target distance reaches or crosses zero' };
  const tier = tierForNotional(tiers, targetPrice * qty);
  if (!tier) return { amountUsdt: null, projectedLiquidationPrice: null, note: 'no maintenance tier at the target' };
  const mmr = tier.maintMarginRatio;
  const targetWallet = side === 'LONG'
    ? qty * entry - tier.cumMaintenance - targetPrice * qty * (1 - mmr)
    : targetPrice * qty * (1 + mmr) - qty * entry - tier.cumMaintenance;
  if (!(targetWallet >= 0)) {
    return { amountUsdt: null, projectedLiquidationPrice: null, note: 'target unreachable with non-negative collateral' };
  }
  const amount = targetWallet - wallet;
  if (amount <= 0) {
    return { amountUsdt: null, projectedLiquidationPrice: null, note: `already beyond the target: ${(targetWallet).toFixed(2)} USDT would suffice` };
  }
  const verify = walletLiquidationPrice({ side, entry, qty, wallet: targetWallet, tiers });
  const verifyDistance = verify === null ? null : liquidationDistancePct(side, mark, verify);
  if (verify === null || verifyDistance === null || Math.abs(verifyDistance - targetDistancePct) > 1e-6) {
    return { amountUsdt: null, projectedLiquidationPrice: null, note: 'solver verification failed: venue algebra disagrees' };
  }
  return { amountUsdt: amount, projectedLiquidationPrice: verify, note: `commit ${amount.toFixed(2)} USDT to push liquidation to ${verify.toFixed(4)} (${targetDistancePct}% away)` };
}

export interface NapmReducePlan {
  /** Quantity to reduce, or null when a reduce cannot reach the target (then close fully). */
  readonly qty: number | null;
  readonly projectedOpenQty: number;
  readonly fullClose: boolean;
  readonly note: string;
}

/**
 * How much quantity to reduce to restore a target liquidation distance, in closed form. With the
 * wallet fixed, a smaller position backs the same collateral with less notional, so the liquidation
 * price moves away: LONG: P(q) = m(1-t) gives q_t = (W + cum) / (E - (1-mmr) m (1-t)); SHORT:
 * q_t = (W + cum) / ((1+mmr) m (1+t) - E). The tier is re-picked at the reduced notional, and
 * the answer is verified through `walletLiquidationPrice` before it is proposed. Lot rules,
 * minimums and the exchange's own reduce path stay with `simulateAction` — the single authority.
 */
export function reduceToRestoreDistance(
  side: Side, entry: number, qty: number, wallet: number,
  tiers: readonly MaintenanceTier[], mark: number, targetDistancePct: number,
): NapmReducePlan {
  const unsolvable = (note: string): NapmReducePlan => ({ qty: null, projectedOpenQty: qty, fullClose: true, note });
  if (!(entry > 0) || !(qty > 0) || !(mark > 0) || !(wallet >= 0) || tiers.length === 0) return unsolvable('unusable inputs');
  const t = targetDistancePct / 100;
  const targetPrice = side === 'LONG' ? mark * (1 - t) : mark * (1 + t);
  if (!(targetPrice > 0)) return unsolvable('target distance reaches or crosses zero');
  // two passes: the tier is picked at the projected liquidation notional, which itself depends on the tier
  let tier = tierForNotional(tiers, entry * qty);
  if (!tier) return unsolvable('no maintenance tier at the current notional');
  let targetQty = solveReduceQty(side, entry, wallet, mark, t, tier);
  for (let pass = 0; pass < 2; pass++) {
    if (targetQty === null) break;
    const atTarget = tierForNotional(tiers, Math.max(0, targetQty) * entry);
    if (!atTarget || atTarget.maintMarginRatio <= tier.maintMarginRatio) break;
    tier = atTarget;
    targetQty = solveReduceQty(side, entry, wallet, mark, t, tier);
  }
  if (targetQty === null) return unsolvable('target unreachable by reducing: close fully');
  if (targetQty <= 0) return unsolvable('target needs more collateral than quantity: close fully or add margin');
  if (targetQty >= qty) return { qty: null, projectedOpenQty: qty, fullClose: false, note: 'already beyond the target: nothing to reduce' };
  const reduceQty = qty - targetQty;
  const verify = walletLiquidationPrice({ side, entry, qty: targetQty, wallet, tiers });
  const verifyDistance = verify === null ? null : liquidationDistancePct(side, mark, verify);
  if (verify === null || verifyDistance === null || verifyDistance < targetDistancePct - 1e-6) {
    return unsolvable('solver verification failed: venue algebra disagrees');
  }
  return { qty: reduceQty, projectedOpenQty: targetQty, fullClose: false, note: `reduce ${reduceQty} to restore ${targetDistancePct}% (liquidation ${verify.toFixed(4)})` };
}

function solveReduceQty(
  side: Side, entry: number, wallet: number, mark: number, t: number,
  tier: MaintenanceTier,
): number | null {
  const denominator = side === 'LONG'
    ? entry - (1 - tier.maintMarginRatio) * mark * (1 - t)
    : (1 + tier.maintMarginRatio) * mark * (1 + t) - entry;
  if (!(denominator > 0)) return null;
  return (wallet + tier.cumMaintenance) / denominator;
}
