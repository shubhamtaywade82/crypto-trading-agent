import type { MaintenanceTier } from '../../risk/liquidation.js';
import type { Side } from '../../types.js';

/**
 * NAPM venue gateway (rollout phase 3): the Binance USD-M surface the position layer reads and
 * writes, reduced to the five calls the design names — positionRisk (V3) for the position view,
 * leverageBracket for the maintenance tiers, positionMargin (type 1/2) for isolated-collateral
 * moves, market orders (reduce-only and scale-in entries), and userTrades for the fills the
 * ledger rebuilds from.
 *
 * Everything raw arrives here and everything interpreted leaves here. The mappers are pure and
 * total: a flat position is a null view, a zero or unparseable liquidation price is null, an
 * unusable entry or mark is a null view — never a zero the deterministic layers would happily
 * compute with. The class is a thin shell with exactly one piece of state (the bracket cache:
 * tiers change at most daily and every fetch costs the rate limit); every failure propagates to
 * the caller unchanged.
 */

/** Raw row of GET /fapi/v3/positionRisk: numbers as strings, exactly as the venue sends them. */
export interface RawPositionRisk {
  readonly symbol: string;
  /** Hedge-mode side ('LONG' | 'SHORT') or 'BOTH' in one-way mode. */
  readonly positionSide: string;
  readonly positionAmt: string;
  readonly entryPrice: string;
  readonly markPrice: string;
  readonly liquidationPrice: string;
  readonly isolatedWallet: string;
  readonly notional?: string;
  readonly maintMargin?: string;
  readonly updateTime: number;
}

/** The venue's position, interpreted once: no strings, no zeros standing in for unknowns. */
export interface NapmPositionRiskView {
  readonly symbol: string;
  readonly side: Side;
  /** Absolute open quantity. */
  readonly qty: number;
  readonly entryPrice: number;
  readonly markPrice: number;
  /** Null when the venue reports none (0), e.g. cross margin or no liquidation risk. */
  readonly liquidationPrice: number | null;
  readonly isolatedWallet: number;
  readonly maintenanceMargin: number | null;
  readonly updateTime: number;
}

/** Parses a venue number; null for anything that is not one (empty string, 'NaN', missing). */
const num = (raw: unknown): number | null => {
  const v = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  return Number.isFinite(v) ? v : null;
};

/**
 * One positionRisk row as a view, or null when there is nothing to manage: flat rows, and rows
 * whose entry or mark does not parse to a positive number (the layers above would compute with
 * zeros otherwise). The side comes from `positionSide` in hedge mode and from the sign of
 * `positionAmt` in one-way mode.
 */
export function toPositionRiskView(raw: RawPositionRisk): NapmPositionRiskView | null {
  const amt = num(raw.positionAmt);
  const entry = num(raw.entryPrice);
  const mark = num(raw.markPrice);
  if (amt === null || amt === 0) return null;
  if (entry === null || entry <= 0 || mark === null || mark <= 0) return null;
  const side: Side = raw.positionSide === 'LONG' ? 'LONG' : raw.positionSide === 'SHORT' ? 'SHORT' : amt > 0 ? 'LONG' : 'SHORT';
  const liq = num(raw.liquidationPrice);
  const wallet = num(raw.isolatedWallet);
  const mm = raw.maintMargin === undefined ? null : num(raw.maintMargin);
  return {
    symbol: raw.symbol, side, qty: Math.abs(amt), entryPrice: entry, markPrice: mark,
    liquidationPrice: liq !== null && liq > 0 ? liq : null,
    isolatedWallet: wallet !== null ? wallet : 0,
    maintenanceMargin: mm !== null && mm > 0 ? mm : null,
    updateTime: raw.updateTime,
  };
}

/** Raw row of GET /fapi/v1/leverageBracket: brackets arrive as numbers already. */
export interface RawLeverageBracket {
  readonly symbol: string;
  readonly brackets: readonly {
    readonly bracket: number;
    readonly initialLeverage: number;
    readonly notionalCap: number;
    readonly notionalFloor: number;
    readonly maintMarginRatio: number;
    readonly cum: number;
  }[];
}

/** Venue brackets as maintenance tiers, sorted by notional floor. */
export function toMaintenanceTiers(raw: RawLeverageBracket): readonly MaintenanceTier[] {
  return [...raw.brackets]
    .map((b) => ({
      notionalFloor: b.notionalFloor, notionalCap: b.notionalCap, maintMarginRatio: b.maintMarginRatio,
      cumMaintenance: b.cum, maxLeverage: b.initialLeverage,
    }))
    .sort((a, b) => a.notionalFloor - b.notionalFloor);
}

/** POST /fapi/v1/positionMargin direction: 1 commits collateral, 2 releases it. */
export type IsolatedMarginDirection = 1 | 2;

export function marginAdjustmentRequest(symbol: string, amountUsdt: number, direction: IsolatedMarginDirection) {
  if (!(amountUsdt > 0)) throw new Error(`margin adjustment amount must be positive, got ${amountUsdt}`);
  return { symbol, amount: amountUsdt, type: direction };
}

/** A reduce-only market order: reducing a LONG sells, reducing a SHORT buys. */
export function reduceOnlyRequest(symbol: string, side: Side, qty: number) {
  if (!(qty > 0)) throw new Error(`reduce quantity must be positive, got ${qty}`);
  return { symbol, side: side === 'LONG' ? 'SELL' as const : 'BUY' as const, quantity: qty, type: 'MARKET' as const, reduceOnly: true };
}

/** A scale-in market order in the basket's direction. */
export function entryRequest(symbol: string, side: Side, qty: number) {
  if (!(qty > 0)) throw new Error(`entry quantity must be positive, got ${qty}`);
  return { symbol, side: side === 'LONG' ? 'BUY' as const : 'SELL' as const, quantity: qty, type: 'MARKET' as const };
}

/** Raw row of GET /fapi/v1/userTrades. */
export interface RawUserTrade {
  readonly id: number;
  readonly symbol: string;
  readonly orderId: number;
  readonly side: 'BUY' | 'SELL';
  readonly price: string;
  readonly qty: string;
  readonly commission: string;
  readonly commissionAsset: string;
  readonly realizedPnl: string;
  readonly time: number;
}

/** Venue fills split by their role in the basket; commissions counted only in USDT. */
export interface NapmVenueFills {
  readonly entries: readonly { readonly qty: number; readonly price: number; readonly feeUsdt: number; readonly at: number }[];
  readonly exits: readonly { readonly qty: number; readonly price: number; readonly feeUsdt: number; readonly at: number; readonly realizedPnl: number }[];
  readonly nonUsdtFees: readonly { readonly asset: string; readonly amount: number }[];
}

/**
 * Splits userTrades into entry and exit legs for a basket of `basketSide`, oldest-first (the
 * venue returns the most recent page first; FIFO settlement needs chronological order). Rows
 * whose price or quantity does not parse are skipped, never traded on; commissions in assets
 * other than USDT are surfaced instead of booked.
 */
export function splitUserTrades(basketSide: Side, trades: readonly RawUserTrade[]): NapmVenueFills {
  const entrySide = basketSide === 'LONG' ? 'BUY' : 'SELL';
  const entries: { qty: number; price: number; feeUsdt: number; at: number }[] = [];
  const exits: { qty: number; price: number; feeUsdt: number; at: number; realizedPnl: number }[] = [];
  const nonUsdtFees = new Map<string, number>();
  for (const t of [...trades].sort((a, b) => a.time - b.time)) {
    const qty = num(t.qty);
    const price = num(t.price);
    const fee = num(t.commission);
    if (qty === null || qty <= 0 || price === null || price <= 0) continue;
    const feeUsdt = fee !== null && t.commissionAsset === 'USDT' ? fee : 0;
    if (fee !== null && fee > 0 && t.commissionAsset !== 'USDT') {
      nonUsdtFees.set(t.commissionAsset, (nonUsdtFees.get(t.commissionAsset) ?? 0) + fee);
    }
    if (t.side === entrySide) entries.push({ qty, price, feeUsdt, at: t.time });
    else exits.push({ qty, price, feeUsdt, at: t.time, realizedPnl: num(t.realizedPnl) ?? 0 });
  }
  return { entries, exits, nonUsdtFees: [...nonUsdtFees].map(([asset, amount]) => ({ asset, amount })) };
}

/** A MARGIN_CALL user-data frame reduced to what the defensive workflow reacts to. */
export interface NapmMarginCallNotice {
  readonly symbol: string;
  readonly isolatedWallet: number | null;
  readonly maintenanceMargin: number | null;
}

/** Parses a futures MARGIN_CALL frame ({e:'MARGIN_CALL', s, i:{USDT:{iw, mm}}}); null for anything else. */
export function toMarginCallNotice(raw: unknown): NapmMarginCallNotice | null {
  const frame = raw as { e?: unknown; s?: unknown; i?: Record<string, unknown> };
  if (frame?.e !== 'MARGIN_CALL' || typeof frame.s !== 'string') return null;
  const usdt = (frame.i ?? {})['USDT'] as { iw?: unknown; mm?: unknown } | undefined;
  return {
    symbol: frame.s,
    isolatedWallet: usdt ? num(usdt.iw) : null,
    maintenanceMargin: usdt ? num(usdt.mm) : null,
  };
}

/** The slice of the Binance client the gateway calls; injectable so tests never open a socket. */
export interface NapmBinanceApi {
  positionRisk(params?: { symbol?: string }): Promise<readonly RawPositionRisk[]>;
  leverageBracket(params: { symbol: string }): Promise<readonly RawLeverageBracket[]>;
  positionMargin(params: { symbol: string; amount: number; type: IsolatedMarginDirection }): Promise<unknown>;
  newOrder(params: { symbol: string; side: 'BUY' | 'SELL'; quantity: number; type: string; reduceOnly?: boolean }): Promise<{ orderId: number | string; status: string }>;
  userTrades(params: { symbol: string; startTime?: number; limit?: number }): Promise<readonly RawUserTrade[]>;
}

const TIERS_MAX_AGE_MS = 60 * 60 * 1000;

/** Thin stateful shell over the port: one cached piece of venue state (the tiers), nothing else. */
export class NapmPositionGateway {
  private readonly tiersCache = new Map<string, { tiers: readonly MaintenanceTier[]; at: number }>();
  private readonly tiersMaxAgeMs: number;
  private readonly now: () => number;

  constructor(private readonly api: NapmBinanceApi, opts?: { now?: () => number; tiersMaxAgeMs?: number }) {
    this.now = opts?.now ?? Date.now;
    this.tiersMaxAgeMs = opts?.tiersMaxAgeMs ?? TIERS_MAX_AGE_MS;
  }

  /** The symbol's open isolated position as a view, or null when flat or unusable. */
  async positionView(symbol: string): Promise<NapmPositionRiskView | null> {
    const rows = await this.api.positionRisk({ symbol });
    for (const row of rows) if (row.symbol === symbol) return toPositionRiskView(row);
    return null;
  }

  /** Maintenance tiers, cached for `tiersMaxAgeMs`; an empty venue answer is never cached. */
  async maintenanceTiers(symbol: string): Promise<readonly MaintenanceTier[]> {
    const cached = this.tiersCache.get(symbol);
    if (cached && this.now() - cached.at <= this.tiersMaxAgeMs) return cached.tiers;
    const rows = await this.api.leverageBracket({ symbol });
    const row = rows.find((r) => r.symbol === symbol);
    const tiers = row ? toMaintenanceTiers(row) : [];
    if (tiers.length > 0) this.tiersCache.set(symbol, { tiers, at: this.now() });
    return tiers;
  }

  /** Commits USDT to the position's isolated wallet (positionMargin type 1). */
  async addIsolatedMargin(symbol: string, amountUsdt: number): Promise<void> {
    await this.api.positionMargin(marginAdjustmentRequest(symbol, amountUsdt, 1));
  }

  /** Releases USDT from the isolated wallet (type 2); the defense ladder never calls this. */
  async withdrawIsolatedMargin(symbol: string, amountUsdt: number): Promise<void> {
    await this.api.positionMargin(marginAdjustmentRequest(symbol, amountUsdt, 2));
  }

  async submitReduceOnly(symbol: string, side: Side, qty: number): Promise<{ orderId: string; status: string }> {
    const res = await this.api.newOrder(reduceOnlyRequest(symbol, side, qty));
    return { orderId: String(res.orderId), status: res.status };
  }

  async submitEntry(symbol: string, side: Side, qty: number): Promise<{ orderId: string; status: string }> {
    const res = await this.api.newOrder(entryRequest(symbol, side, qty));
    return { orderId: String(res.orderId), status: res.status };
  }

  /** Fills since a timestamp (most recent page when omitted), oldest-first. */
  async userTradesSince(symbol: string, sinceMs?: number): Promise<readonly RawUserTrade[]> {
    const rows = await this.api.userTrades({ symbol, startTime: sinceMs, limit: 1000 });
    return [...rows].sort((a, b) => a.time - b.time);
  }
}
