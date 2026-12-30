/**
 * Thin HTTP client for the paper_exchange Rails broker.
 *
 * paper_exchange has no market-data connection of its own for crypto
 * symbols — this agent owns that (see its README's "Crypto market data
 * ownership"). This client is the other half of that contract: it pushes
 * mark prices / funding events the broker needs for margin and liquidation
 * math, and submits orders with the price this agent's own feed observed.
 */

export interface PaperExchangeAccountSnapshot {
  accountId: string;
  currency: string;
  margin: number;
  availableBalance: number;
  lockedMargin: number;
  positionLocked?: number;
  orderLocked?: number;
  equity: number;
  unrealizedPnl: number;
  realizedPnl: number;
  positionsCount: number;
  fxRate?: number;
}

export interface OpenOrderSnapshot {
  orderId: number | string;
  symbol: string;
  side: string;
  status: string;
  lockedMargin?: number;
  clientOrderId?: string;
}

export interface PaperExchangePosition {
  id: number;
  symbol: string;
  side: 'long' | 'short';
  netQuantity: number;
  averagePrice: number;
  currentPrice: number;
  leverage: number;
  marginType: 'cross' | 'isolated';
  liquidationPrice: number | null;
  unrealizedPnl: number;
  stopLoss?: number | null;
  takeProfit?: number | null;
}

export interface SubmitOrderParams {
  symbol: string;
  side: 'buy' | 'sell';
  quantity: number;
  leverage: number;
  /** Defaults to 'isolated' so one losing position cannot drain the whole wallet. */
  marginType?: 'cross' | 'isolated';
  /** Broker rejects the order unless it shrinks an existing position, so an exit can never open a new one. */
  reduceOnly?: boolean;
  /** Reference price this fill executes near — the broker has no price of its own for crypto. */
  executionPrice: number;
  /**
   * Limit for an entry: it fills at this price or better right away, or is cancelled (IOC). Required unless reduceOnly —
   * market orders are for closing only.
   */
  limitPrice?: number;
  /** Idempotency key: a retried submission with the same id replays the original order. */
  clientOrderId: string;
}

export interface SubmitOrderResult {
  /** paper_exchange uses integers; CoinDCX uses UUIDs. */
  orderId: number | string;
  status: string;
  /** Present when the broker reports it; the journal prefers it over the requested quantity. */
  filledQuantity?: number;
  /** The broker echoes the client_order_id it knows; absent means the broker build does not report it. */
  clientOrderId?: string;
}

export interface ExchangeRiskEvent {
  id: number;
  eventType: string;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface ExchangeApi {
  /** Null when the broker has no account for this id yet. */
  getAccount(): Promise<PaperExchangeAccountSnapshot | null>;
  createAccount(margin: number): Promise<void>;
  getPositions(): Promise<PaperExchangePosition[]>;
  submitOrder(params: SubmitOrderParams): Promise<SubmitOrderResult>;
  findOrder(clientOrderId: string): Promise<SubmitOrderResult | null>;
  listOpenOrders?(): Promise<OpenOrderSnapshot[]>;
  cancelOrder?(orderId: number | string, clientOrderId?: string): Promise<SubmitOrderResult>;
  /** Newest first; with `sinceMs`, paging stops once events older than it are reached. */
  getRiskEvents(sinceMs?: number): Promise<ExchangeRiskEvent[]>;
  pushMarkPrices(prices: Record<string, number>): Promise<void>;
  pushFundingEvent(symbol: string, fundingRate: number, markPrice: number, fundingTime: number): Promise<void>;
}

/** The broker could not be reached or kept failing (network, timeout, 5xx) — the request may or may not have been applied. */
export class VenueUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'VenueUnavailableError';
  }
}

/** The broker understood the request and refused it (4xx); retrying the same request cannot succeed. */
export class OrderRejectedError extends Error {
  constructor(message: string, readonly status: number, readonly body: string) {
    super(message);
    this.name = 'OrderRejectedError';
  }
}

/** No live lease covers this write, so it was not sent. Nothing reached the broker. */
export class LeaseRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LeaseRequiredError';
  }
}

/**
 * The broker refused the presented lease (409 lease_lost or lease_required). The write was not applied, and no retry can
 * succeed under this lease.
 */
export class LeaseRefusedError extends Error {
  constructor(message: string, readonly code: 'lease_lost' | 'lease_required') {
    super(message);
    this.name = 'LeaseRefusedError';
  }
}

/**
 * The single-writer lease behind a client's writes. A write presents the holder and fence it was granted under, and the broker
 * refuses a write whose fence is no longer live. A client holding a lease never sends a write it cannot back with a live one.
 */
export interface PaperExchangeLease {
  /** The headers a write presents. Throws LeaseRequiredError when no lease is live, including once its local deadline has passed. */
  writeHeaders(): Readonly<Record<string, string>>;
  /** True when a live lease is held and writes may proceed. */
  isHeld(): boolean;
  /** The broker refused the lease. No write may follow until a new lease is granted. */
  refused(reason: string): void;
}

export interface PaperExchangeClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Extra attempts after the first one. */
  retries?: number;
  /** First backoff delay; doubles on every further retry. */
  backoffMs?: number;
  apiKey?: string;
  /**
   * The account's lease. Without one, writes go out unfenced and the broker decides; with one, every write presents the lease
   * and is refused locally when no live lease covers it.
   */
  lease?: PaperExchangeLease;
}

type Raw = Record<string, unknown>;

/** Keyset envelope of the broker's list endpoints ({ data, next_cursor }, newest first); a bare array is a pre-pagination broker build. */
type ListReply = Raw[] | { data?: unknown; next_cursor?: unknown };

/** The broker's maximum page size (Api::CursorPagination::MAX_LIMIT). */
const PAGE_LIMIT = 500;
/** A lost submission is recent, so 2,500 orders back is ample; an older one is reported as not found. */
const MAX_ORDER_PAGES = 5;
/** 10,000 events back. Hitting it returns what was read: liquidation lookups keep the newest events, which is what they need. */
const MAX_RISK_EVENT_PAGES = 20;

/** The risk governors read equity and margin from this snapshot: a missing, blank or malformed number is an unusable
 *  account, not a zero balance — NaN equity would make the drawdown and daily-loss checks evaluate false and pass,
 *  and the circuit breaker would never trip. Blank strings must not coerce to 0. */
function finiteField(row: Raw, field: string, subject: string): number {
  const source = row[field];
  const blank = source === null || source === undefined || (typeof source === 'string' && source.trim() === '');
  const value = blank ? NaN : Number(source);
  if (!Number.isFinite(value)) throw new VenueUnavailableError(`paper_exchange ${subject} is missing a usable ${field}`);
  return value;
}

function optionalFinite(source: unknown): number | undefined {
  if (source === null || source === undefined || (typeof source === 'string' && source.trim() === '')) return undefined;
  const value = Number(source);
  return Number.isFinite(value) ? value : undefined;
}

function toAccount(raw: Raw): PaperExchangeAccountSnapshot {
  const wallet = raw.wallet && typeof raw.wallet === 'object' ? raw.wallet as Raw : undefined;
  const positionLocked = optionalFinite(wallet?.position_locked);
  const orderLocked = optionalFinite(wallet?.order_locked);
  return {
    accountId: String(raw.account_id),
    currency: String(raw.currency),
    margin: finiteField(raw, 'margin', 'account'),
    availableBalance: finiteField(raw, 'available_balance', 'account'),
    lockedMargin: finiteField(raw, 'locked_margin', 'account'),
    ...(positionLocked !== undefined ? { positionLocked } : {}),
    ...(orderLocked !== undefined ? { orderLocked } : {}),
    equity: finiteField(raw, 'equity', 'account'),
    unrealizedPnl: finiteField(raw, 'unrealized_pnl', 'account'),
    realizedPnl: finiteField(raw, 'realized_pnl', 'account'),
    positionsCount: finiteField(raw, 'positions_count', 'account'),
  };
}

function toPosition(p: Raw): PaperExchangePosition {
  // A position row feeds ownership, sizing and status decisions: netQuantity gates IN_POSITION vs IDLE, so a malformed
  // number must never become the NaN that makes an open position invisible to its owner.
  const liquidationPrice = p.liquidation_price === null || p.liquidation_price === undefined
    ? null
    : finiteField(p, 'liquidation_price', 'position');
  return {
    id: finiteField(p, 'id', 'position'),
    symbol: String(p.symbol),
    side: p.side as 'long' | 'short',
    netQuantity: finiteField(p, 'net_quantity', 'position'),
    averagePrice: finiteField(p, 'average_price', 'position'),
    currentPrice: finiteField(p, 'current_price', 'position'),
    leverage: finiteField(p, 'leverage', 'position'),
    marginType: p.margin_type as 'cross' | 'isolated',
    liquidationPrice,
    unrealizedPnl: finiteField(p, 'unrealized_pnl', 'position'),
  };
}

function toOrderResult(raw: Raw): SubmitOrderResult {
  // Rails serializes decimal columns as numeric strings, so Number() coercion is the venue contract, not an anomaly
  const filled = raw.filled_quantity === null || raw.filled_quantity === undefined ? NaN : Number(raw.filled_quantity);
  const clientOrderId = typeof raw.client_order_id === 'string' && raw.client_order_id !== '' ? raw.client_order_id : undefined;
  return {
    orderId: Number(raw.id),
    status: String(raw.status),
    ...(Number.isFinite(filled) ? { filledQuantity: filled } : {}),
    ...(clientOrderId ? { clientOrderId } : {}),
  };
}

/** Thrown before any network call: an order that opens or adds to a position must carry a limit price. */
export function assertEntryIsLimit(params: SubmitOrderParams): void {
  if (params.reduceOnly || params.limitPrice !== undefined) return;
  throw new OrderRejectedError(`market ${params.side} ${params.quantity} ${params.symbol} refused: entries must be limit orders, market is for closing only`, 400, '');
}

export class PaperExchangeClient implements ExchangeApi {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly backoffMs: number;
  private readonly apiKey?: string;
  private readonly lease?: PaperExchangeLease;

  constructor(
    private readonly baseUrl: string,
    private readonly accountId: string,
    opts: PaperExchangeClientOptions = {},
  ) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 5000;
    this.retries = opts.retries ?? 2;
    this.backoffMs = opts.backoffMs ?? 250;
    this.apiKey = opts.apiKey ?? process.env.PAPER_EXCHANGE_API_KEY;
    this.lease = opts.lease;
  }

  async getAccount(): Promise<PaperExchangeAccountSnapshot | null> {
    try {
      return toAccount(await this.request<Raw>('GET', '/api/account'));
    } catch (err) {
      if (err instanceof OrderRejectedError && err.status === 404) return null;
      throw err;
    }
  }

  async createAccount(margin: number): Promise<void> {
    await this.request('POST', `/api/account/reset?margin=${margin}`);
  }

  async getPositions(): Promise<PaperExchangePosition[]> {
    const raw = await this.request<Raw[]>('GET', '/api/positions');
    // The broker keeps a row with net_quantity 0 after a position is closed.
    return raw.map(toPosition).filter((p) => p.netQuantity > 0);
  }

  async submitOrder(params: SubmitOrderParams): Promise<SubmitOrderResult> {
    assertEntryIsLimit(params);
    const raw = await this.request<Raw>('POST', '/api/orders', {
      order: {
        symbol: params.symbol,
        side: params.side,
        quantity: params.quantity,
        // paper_exchange calls a limit order "bounded"
        ...(params.limitPrice === undefined ? { order_type: 'market' } : { order_type: 'bounded', price: params.limitPrice }),
        instrument_type: 'CRYPTO_PERPETUAL',
        leverage: params.leverage,
        margin_type: params.marginType ?? 'isolated',
        execution_price: params.executionPrice,
        client_order_id: params.clientOrderId,
        ...(params.reduceOnly ? { reduce_only: true } : {}),
      },
    });
    const result = toOrderResult(raw);
    return result.status === 'open' ? this.cancelUnfilled(result, params.clientOrderId) : result;
  }

  // IOC: an entry that did not fill at its limit must not rest, or it could fill later with nobody tracking it
  private async cancelUnfilled(result: SubmitOrderResult, clientOrderId: string): Promise<SubmitOrderResult> {
    try {
      return toOrderResult(await this.request<Raw>('DELETE', `/api/orders/${result.orderId}`));
    } catch (err) {
      // 409: it reached a terminal state (filled) between the submit and the cancel; report what it became
      if (err instanceof OrderRejectedError && err.status === 409) return (await this.findOrder(clientOrderId)) ?? result;
      throw err;
    }
  }

  /** Recovers the outcome of a submission whose response was lost, searching the newest MAX_ORDER_PAGES pages. */
  async findOrder(clientOrderId: string): Promise<SubmitOrderResult | null> {
    let match: Raw | undefined;
    await this.walkPages('/api/orders', MAX_ORDER_PAGES, (rows) => {
      match = rows.find((o) => o.client_order_id === clientOrderId);
      return match !== undefined;
    });
    return match ? toOrderResult(match) : null;
  }

  async listOpenOrders(): Promise<OpenOrderSnapshot[]> {
    const open: OpenOrderSnapshot[] = [];
    await this.walkPages('/api/orders', MAX_ORDER_PAGES, (rows) => {
      for (const row of rows) {
        if (String(row.status) !== 'open') continue;
        const lockedMargin = optionalFinite(row.locked_margin);
        const clientOrderId = typeof row.client_order_id === 'string' && row.client_order_id !== '' ? row.client_order_id : undefined;
        open.push({
          orderId: Number(row.id),
          symbol: String(row.symbol),
          side: String(row.side),
          status: 'open',
          ...(lockedMargin !== undefined ? { lockedMargin } : {}),
          ...(clientOrderId ? { clientOrderId } : {}),
        });
      }
      return false;
    });
    return open;
  }

  async cancelOrder(orderId: number | string, clientOrderId?: string): Promise<SubmitOrderResult> {
    try {
      return toOrderResult(await this.request<Raw>('DELETE', `/api/orders/${orderId}`));
    } catch (err) {
      // 409 means the order reached a terminal state before the cancel ran; resolve it when a client id is known.
      if (err instanceof OrderRejectedError && err.status === 409 && clientOrderId) {
        return (await this.findOrder(clientOrderId)) ?? { orderId, status: 'cancelled', clientOrderId };
      }
      throw err;
    }
  }

  async getRiskEvents(sinceMs?: number): Promise<ExchangeRiskEvent[]> {
    const events: ExchangeRiskEvent[] = [];
    await this.walkPages('/api/risk_events', MAX_RISK_EVENT_PAGES, (rows) => {
      for (const e of rows) {
        events.push({
          id: Number(e.id),
          eventType: String(e.event_type),
          details: (e.details ?? {}) as Record<string, unknown>,
          createdAt: String(e.created_at),
        });
      }
      if (sinceMs === undefined || events.length === 0) return false;
      // Pages are newest first: once the oldest event read predates `sinceMs`, every later page does too.
      const oldest = Date.parse(events[events.length - 1].createdAt);
      return Number.isFinite(oldest) && oldest < sinceMs;
    });
    return events;
  }

  /** Bulk mark-price push — drives the broker's liquidation checks. Safe to call repeatedly (idempotent per symbol). */
  async pushMarkPrices(prices: Record<string, number>): Promise<void> {
    await this.request('POST', '/api/mark_prices', { prices });
  }

  /** The broker dedupes funding on (position, funding_time), which is what makes the retry in `request` safe. */
  async pushFundingEvent(symbol: string, fundingRate: number, markPrice: number, fundingTime: number): Promise<void> {
    await this.request('POST', '/api/funding_events', {
      symbol,
      funding_rate: fundingRate,
      mark_price: markPrice,
      // The broker stores a datetime column; a bare epoch number would not parse and would silently disable the dedupe.
      funding_time: new Date(fundingTime).toISOString(),
    });
  }

  /**
   * Walks a newest-first list endpoint until `visit` returns true, the last page, or `maxPages`.
   * A reply that is neither an envelope nor an array throws VenueUnavailableError: "not found" must never be inferred from an unreadable list.
   */
  protected async walkPages(path: string, maxPages: number, visit: (rows: Raw[]) => boolean): Promise<void> {
    let cursor: string | null = null;
    for (let page = 0; page < maxPages; page += 1) {
      const query: string = cursor === null ? `limit=${PAGE_LIMIT}` : `limit=${PAGE_LIMIT}&cursor=${encodeURIComponent(cursor)}`;
      const reply: ListReply | undefined = await this.request<ListReply | undefined>('GET', `${path}?${query}`);
      const rows = Array.isArray(reply) ? reply : reply?.data;
      if (!Array.isArray(rows)) throw new VenueUnavailableError(`paper_exchange GET ${path} returned an unrecognised list body`);
      if (visit(rows as Raw[])) return;
      if (Array.isArray(reply) || typeof reply?.next_cursor !== 'string' || reply.next_cursor === '') return;
      cursor = reply.next_cursor;
    }
  }

  /** Retries only VenueUnavailableError. POSTs are safe to repeat because each carries a client_order_id or funding_time the broker dedupes. */
  protected async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let lastFailure: VenueUnavailableError | undefined;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      if (attempt > 0) await sleep(this.backoffMs * 2 ** (attempt - 1));
      try {
        return await this.send<T>(method, path, body);
      } catch (err) {
        if (!(err instanceof VenueUnavailableError)) throw err;
        lastFailure = err;
      }
    }
    throw lastFailure;
  }

  private async send<T>(method: string, path: string, body?: unknown): Promise<T> {
    // Writes are fenced and reads are not. The lease endpoints are the lease itself, so they are never fenced.
    const leaseHeaders: Readonly<Record<string, string>> =
      this.lease && method !== 'GET' && !path.startsWith('/api/account/lease') ? this.lease.writeHeaders() : {};
    let status: number;
    let text: string;
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Account-Id': this.accountId,
        ...leaseHeaders,
      };
      if (this.apiKey) headers['X-API-Key'] = this.apiKey;
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      status = res.status;
      text = await res.text();
    } catch (err) {
      throw new VenueUnavailableError(`paper_exchange ${method} ${path} unreachable: ${(err as Error).message}`, { cause: err });
    }
    if (status >= 200 && status < 300) return (text ? JSON.parse(text) : undefined) as T;
    const message = `paper_exchange ${method} ${path} -> ${status}: ${text}`;
    const refusal = leaseRefusalCode(status, text);
    if (refusal) {
      this.lease?.refused(message);
      throw new LeaseRefusedError(message, refusal);
    }
    if (status >= 500) throw new VenueUnavailableError(message);
    throw new OrderRejectedError(message, status, text);
  }
}

/** A 409 whose body names a lease refusal. Any other 409 is an ordinary conflict and stays an OrderRejectedError. */
function leaseRefusalCode(status: number, text: string): 'lease_lost' | 'lease_required' | null {
  if (status !== 409) return null;
  try {
    const code = (JSON.parse(text) as { error?: unknown }).error;
    return code === 'lease_lost' || code === 'lease_required' ? code : null;
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
