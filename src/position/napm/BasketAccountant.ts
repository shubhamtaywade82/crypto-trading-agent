import type { Side } from '../../types.js';
import { dec } from '../../risk/primitives.js';
import type { CostRates } from '../../risk/rrProfile.js';

/**
 * NAPM basket accounting (rollout phase 1). Deterministic and I/O-free: the whole basket is one
 * event list (`BasketLedger`) and every number is recomputed from it, so a restart (or an ambiguous
 * exchange response) is resolved by replaying the ledger rather than trusting cached state.
 *
 * Design rules this module enforces:
 *  - Adding contracts never makes the existing loss disappear: unrealized PnL is computed per open
 *    fill (UPnL = s * sum q_i (M - E_i)), not from the averaged entry, and reductions book realized
 *    PnL FIFO so each lot pays for itself.
 *  - Funding and commissions are accumulated once, in their own running totals, and enter net PnL
 *    exactly once: net = realized + unrealized + funding - entryFees - exitFees - estimatedClose.
 *  - ROI is measured against peak capital committed (the high-water mark of isolated collateral),
 *    so adding capital to a basket can never inflate the reported return.
 */

/** 0 = the initial position; 1 and 2 are the permitted add-on slots. */
export type ScaleInSlot = 0 | 1 | 2;

/** One entry fill of the basket. */
export interface BasketFill {
  /** Absolute (positive) quantity. */
  readonly qty: number;
  readonly price: number;
  /** Entry commission actually paid on this fill, in quote units. */
  readonly fee: number;
  readonly at: number;
  readonly slot: ScaleInSlot;
}

export type BasketReductionReason =
  | 'TP1' | 'TP2' | 'TP3'
  | 'RISK_REDUCE' | 'TARGET_EXIT' | 'EMERGENCY_EXIT' | 'MANUAL';

/** One partial close. Realized PnL is booked FIFO against the open fills. */
export interface BasketReduction {
  /** Absolute (positive) quantity. */
  readonly qty: number;
  readonly price: number;
  /** Exit commission actually paid on this reduction, in quote units. */
  readonly fee: number;
  readonly at: number;
  readonly reason: BasketReductionReason;
}

export type MarginAdjustmentReason = 'INITIAL' | 'DEFENSE' | 'SCALE_IN' | 'WITHDRAW' | 'MANUAL';

/**
 * One isolated-collateral movement: positive commits margin to the position, negative releases it.
 * Capital committed is therefore the running sum of these, and peak capital the high-water mark.
 */
export interface MarginAdjustment {
  /** Signed USDT: positive = added to the isolated wallet, negative = withdrawn. */
  readonly amount: number;
  readonly at: number;
  readonly reason: MarginAdjustmentReason;
}

/** One funding settlement from the position's point of view: positive = received, negative = paid. */
export interface FundingSettlement {
  /** Signed USDT. */
  readonly amount: number;
  readonly at: number;
}

/** The full event history of one basket. All money in quote units (USDT). */
export interface BasketLedger {
  readonly symbol: string;
  readonly side: Side;
  readonly openedAt: number;
  readonly fills: readonly BasketFill[];
  readonly reductions: readonly BasketReduction[];
  readonly marginAdjustments: readonly MarginAdjustment[];
  readonly funding: readonly FundingSettlement[];
}

export interface OpenLot {
  readonly qty: number;
  readonly price: number;
}

export interface FifoMatch {
  /** Leftover quantity per fill, in fill order. */
  readonly openLots: readonly OpenLot[];
  /** Sum of s * (reduce price - fill price) * matched qty over all reductions. */
  readonly realizedPnl: number;
  /** Reduction quantity the ledger claims beyond what the fills ever opened: surfaced, never hidden. */
  readonly excessReductionQty: number;
}

/** FIFO-lots the reductions against the fills; a reduction consumes the oldest fill first. */
export function matchFifo(side: Side, fills: readonly BasketFill[], reductions: readonly BasketReduction[]): FifoMatch {
  const dir = side === 'LONG' ? 1 : -1;
  const lots = fills.map((f) => ({ qty: dec(f.qty), price: dec(f.price) }));
  let realized = dec(0);
  let excess = dec(0);
  for (const r of reductions) {
    let remaining = dec(r.qty);
    if (remaining.lte(0)) continue;
    for (const lot of lots) {
      if (remaining.lte(0)) break;
      if (lot.qty.lte(0)) continue;
      const take = remaining.lt(lot.qty) ? remaining : lot.qty;
      realized = realized.plus(take.times(dec(r.price).minus(lot.price)).times(dir));
      lot.qty = lot.qty.minus(take);
      remaining = remaining.minus(take);
    }
    excess = excess.plus(remaining);
  }
  return {
    openLots: lots.filter((l) => l.qty.gt(0)).map((l) => ({ qty: l.qty.toNumber(), price: l.price.toNumber() })),
    realizedPnl: realized.toNumber(),
    excessReductionQty: excess.toNumber(),
  };
}

/** High-water mark of cumulative committed capital: withdrawals lower the balance, never the peak. */
export function peakCapitalCommitted(adjustments: readonly MarginAdjustment[]): number {
  let cumulative = 0;
  let peak = 0;
  for (const a of [...adjustments].sort((x, y) => x.at - y.at)) {
    cumulative += a.amount;
    if (cumulative > peak) peak = cumulative;
  }
  return peak;
}

/** Total quantity of the slot-0 fills: the "base quantity" add-on ceilings multiply. */
export function baseQty(ledger: BasketLedger): number {
  return ledger.fills.filter((f) => f.slot === 0).reduce((s, f) => s + f.qty, 0);
}

/** How many add-on slots the basket has already consumed (distinct slots > 0). */
export function addOnsUsed(ledger: BasketLedger): number {
  return new Set(ledger.fills.filter((f) => f.slot > 0).map((f) => f.slot)).size;
}

export interface BasketComputation {
  readonly symbol: string;
  readonly side: Side;
  /** Quantity still open. */
  readonly openQty: number;
  /** Weighted average entry of the OPEN lots (FIFO leftovers), or 0 when flat. */
  readonly averageEntry: number;
  /** openQty * averageEntry. */
  readonly openNotional: number;
  readonly entryFees: number;
  readonly exitFees: number;
  /** Signed net funding received (negative = paid). */
  readonly fundingNet: number;
  readonly realizedPnl: number;
  /** s * sum over open lots of qty * (mark - lot price). */
  readonly unrealizedPnl: number;
  /** One-sided fee + slippage estimate to close the remaining quantity at `mark`. */
  readonly estimatedClosingCost: number;
  /** realized + unrealized + funding - entryFees - exitFees - estimatedClosingCost. */
  readonly netPnl: number;
  /** Net isolated collateral currently committed (sum of the margin adjustments). */
  readonly collateralCommitted: number;
  /** High-water mark of capital committed; the ROI denominator. */
  readonly peakCapitalCommitted: number;
  /** netPnl / peakCapitalCommitted * 100, or null while no capital has been committed. */
  readonly netRoiPct: number | null;
  /** Mark price at which closing the remainder makes the whole basket net-flat, or null when flat. */
  readonly breakEvenPrice: number | null;
  /** openNotional / collateralCommitted, or null while either is not positive. */
  readonly impliedLeverage: number | null;
  /** Reductions beyond the opened quantity: a ledger inconsistency to reconcile, not to trade on. */
  readonly excessReductionQty: number;
}

/**
 * The single authoritative basket computation. `mark` is the current mark price; costs are the
 * one-sided (closing-leg) fee and slippage rates used to estimate the cost of getting flat.
 */
export function computeBasket(ledger: BasketLedger, mark: number, costs: CostRates): BasketComputation {
  const dir = ledger.side === 'LONG' ? 1 : -1;
  const fifo = matchFifo(ledger.side, ledger.fills, ledger.reductions);
  let openQtyD = dec(0);
  let costBasisD = dec(0);
  for (const lot of fifo.openLots) {
    openQtyD = openQtyD.plus(dec(lot.qty));
    costBasisD = costBasisD.plus(dec(lot.qty).times(dec(lot.price)));
  }
  const openQty = openQtyD.toNumber();
  const costBasis = costBasisD.toNumber();
  const entryFees = ledger.fills.reduce((s, f) => s + f.fee, 0);
  const exitFees = ledger.reductions.reduce((s, r) => s + r.fee, 0);
  const fundingNet = ledger.funding.reduce((s, f) => s + f.amount, 0);
  const unrealizedPnl = fifo.openLots.reduce((s, l) => s + (mark - l.price) * l.qty, 0) * dir;
  const closeRate = costs.feeRate + costs.slippageRate;
  const estimatedClosingCost = openQty > 0 && mark > 0 ? openQty * mark * closeRate : 0;
  const collateralCommitted = ledger.marginAdjustments.reduce((s, a) => s + a.amount, 0);
  const peak = peakCapitalCommitted(ledger.marginAdjustments);
  const fees = entryFees + exitFees;
  const netPnl = fifo.realizedPnl + unrealizedPnl + fundingNet - fees - estimatedClosingCost;
  // net(M) = realized + s*(openQty*M - costBasis) + funding - fees - openQty*M*r = 0
  //   =>  M = (s*costBasis - realized - funding + fees) / (openQty * (s - r))
  const denominator = openQty * (dir - closeRate);
  const breakEvenPrice = openQty > 0 && denominator !== 0
    ? (dir * costBasis - fifo.realizedPnl - fundingNet + fees) / denominator
    : null;
  return {
    symbol: ledger.symbol,
    side: ledger.side,
    openQty,
    averageEntry: openQty > 0 ? costBasis / openQty : 0,
    openNotional: costBasis,
    entryFees,
    exitFees,
    fundingNet,
    realizedPnl: fifo.realizedPnl,
    unrealizedPnl,
    estimatedClosingCost,
    netPnl,
    collateralCommitted,
    peakCapitalCommitted: peak,
    netRoiPct: peak > 0 ? (netPnl / peak) * 100 : null,
    breakEvenPrice: breakEvenPrice !== null && Number.isFinite(breakEvenPrice) ? breakEvenPrice : null,
    impliedLeverage: collateralCommitted > 0 && costBasis > 0 ? costBasis / collateralCommitted : null,
    excessReductionQty: fifo.excessReductionQty,
  };
}

/** Net basket PnL if the remaining quantity were closed at `price` right now (closing cost priced at `price`). */
export function netPnlAtPrice(ledger: BasketLedger, price: number, costs: CostRates): number {
  return computeBasket(ledger, price, costs).netPnl;
}

/**
 * Planned loss if the basket is flattened at its emergency boundary price: the negative of the net
 * PnL at that price, floored at zero. Includes every fee, the funding paid so far and the estimated
 * cost of the closing leg — the number the risk engine compares against the budget.
 */
export function maxLossAtBoundary(ledger: BasketLedger, boundaryPrice: number, costs: CostRates): number {
  return Math.max(0, -netPnlAtPrice(ledger, boundaryPrice, costs));
}
