/**
 * NAPM strategy-account budget (rollout phase 3): the INR 10,000 envelope every basket draws
 * from. The venue keeps USDT, the account is denominated in INR, so every envelope check converts
 * once through `inrPerUsdt` and reports back in both units.
 *
 * The budget is margin money, not equity: `committed` is the net collateral currently inside open
 * baskets (the accountant's collateralCommitted), which unrealized PnL does not move. Realized
 * results only reach the envelope when a basket closes and the returned capital is measured —
 * until then a loss that has not been realized still shows as committed. Withdrawals inside a
 * basket release commitment back to the reserve, exactly like the accountant's running sum.
 */

export interface NapmBudget {
  /** Total strategy-account budget in INR (design: 10,000). */
  readonly strategyAccountInr: number;
  /** INR per USDT used to express the envelope on the venue; overridden per session, never guessed per trade. */
  readonly inrPerUsdt: number;
  /** Baskets allowed open at once (design start: one basket at a time). */
  readonly maxConcurrentBaskets: number;
  /** Unallocated USDT kept out of every basket — the last line before the reserve goes negative. */
  readonly unallocatedBufferUsdt: number;
  /** Highest implied leverage any single basket may run; mirrors the scale-in policy ceiling. */
  readonly maxBasketLeverage: number;
}

export const DEFAULT_NAPM_BUDGET: NapmBudget = {
  strategyAccountInr: 10_000, inrPerUsdt: 83, maxConcurrentBaskets: 1, unallocatedBufferUsdt: 0, maxBasketLeverage: 3,
};

/** One open basket's footprint in the envelope. */
export interface NapmBudgetBasket {
  readonly symbol: string;
  /** Net collateral committed (margin adjustments summed), floored at zero. */
  readonly committedUsdt: number;
  /** Highest capital ever committed to this basket (the ROI denominator), for reporting. */
  readonly peakCommittedUsdt: number;
}

export interface NapmBudgetState {
  readonly baskets: readonly NapmBudgetBasket[];
}

export interface NapmBudgetCheck { readonly ok: boolean; readonly reason: string }

/** The whole envelope in USDT. */
export function budgetUsdt(budget: NapmBudget): number {
  return budget.strategyAccountInr / budget.inrPerUsdt;
}

/** Net margin money currently inside open baskets. */
export function totalCommittedUsdt(state: NapmBudgetState): number {
  return state.baskets.reduce((sum, b) => sum + Math.max(0, b.committedUsdt), 0);
}

/**
 * Uncommitted USDT. Floored at zero: the buffer is subtracted before the floor so the reported
 * reserve is money that can actually leave the account, never a negative reminder.
 */
export function availableReserveUsdt(budget: NapmBudget, state: NapmBudgetState): number {
  return Math.max(0, budgetUsdt(budget) - budget.unallocatedBufferUsdt - totalCommittedUsdt(state));
}

/** Committed capital expressed in the account's own currency, for reporting. */
export function capitalUsedInr(budget: NapmBudget, state: NapmBudgetState): number {
  return totalCommittedUsdt(state) * budget.inrPerUsdt;
}

/** True when `amountUsdt` more can still be committed (a margin add or a new basket's collateral). */
export function canCommit(budget: NapmBudget, state: NapmBudgetState, amountUsdt: number): NapmBudgetCheck {
  if (!(amountUsdt > 0)) return { ok: false, reason: `commit amount ${amountUsdt} is not positive` };
  const reserve = availableReserveUsdt(budget, state);
  if (amountUsdt > reserve) {
    return { ok: false, reason: `commit ${amountUsdt.toFixed(2)} USDT exceeds the uncommitted reserve ${reserve.toFixed(2)} USDT` };
  }
  return { ok: true, reason: `reserve ${reserve.toFixed(2)} USDT covers the commit` };
}

/** True when the envelope allows one more open basket: a concurrency slot and a positive reserve. */
export function canOpenBasket(budget: NapmBudget, state: NapmBudgetState): NapmBudgetCheck {
  if (state.baskets.length >= budget.maxConcurrentBaskets) {
    return { ok: false, reason: `${state.baskets.length} baskets already open; the account allows ${budget.maxConcurrentBaskets}` };
  }
  const reserve = availableReserveUsdt(budget, state);
  if (!(reserve > 0)) return { ok: false, reason: 'no uncommitted reserve left in the strategy account' };
  return { ok: true, reason: `slot free, reserve ${reserve.toFixed(2)} USDT` };
}

/** The whole envelope as one human-readable line, both currencies, for the journal and the brief. */
export function budgetLine(budget: NapmBudget, state: NapmBudgetState): string {
  const committed = totalCommittedUsdt(state);
  return `budget ${(budgetUsdt(budget)).toFixed(2)} USDT (${budget.strategyAccountInr} INR), committed ${committed.toFixed(2)} USDT (${capitalUsedInr(budget, state).toFixed(0)} INR), reserve ${(availableReserveUsdt(budget, state)).toFixed(2)} USDT`;
}
