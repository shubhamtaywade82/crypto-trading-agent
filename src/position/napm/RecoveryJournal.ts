import type { Side } from '../../types.js';
import type {
  BasketFill, BasketLedger, BasketReduction, FundingSettlement, MarginAdjustment, ScaleInSlot,
} from './BasketAccountant.js';
import type { DefenseBand, NapmActionRequest } from './LiquidationRiskEngine.js';

/**
 * NAPM recovery journal (rollout phase 3): the append-only audit trail of a managed basket. Every
 * state change — the fills the venue answered, the proposals the deterministic layers and the AI
 * advisor made, the approvals, executions and verifications, the margin calls and the emergency
 * exits — is one event, recorded in order and never interpreted on the way in.
 *
 * `replayLedger` folds the ledger-bearing events back into exactly the `BasketLedger` the
 * accountant consumes, so there is a single bookkeeping path: a restart (or an ambiguous venue
 * response) is answered by replaying the journal, never by trusting cached state. Ledger events
 * that arrive where no basket is open (a fill before POSITION_OPENED, a close after
 * POSITION_CLOSED) are surfaced as orphans — an inconsistency to reconcile, never silently
 * folded or dropped, the same rule the accountant applies to phantom reductions.
 */

export type NapmProposalSource = 'MANDATE' | 'ADVISOR' | 'MANUAL';

export type NapmEvent =
  // -- basket events: folded by `replayLedger` into the accountant's ledger
  | { readonly type: 'POSITION_OPENED'; readonly at: number; readonly symbol: string; readonly side: Side; readonly fill: BasketFill }
  | { readonly type: 'ADD_ON_FILLED'; readonly at: number; readonly symbol: string; readonly slot: ScaleInSlot; readonly fill: BasketFill }
  | { readonly type: 'REDUCTION_FILLED'; readonly at: number; readonly symbol: string; readonly reduction: BasketReduction }
  | { readonly type: 'MARGIN_ADJUSTED'; readonly at: number; readonly symbol: string; readonly adjustment: MarginAdjustment }
  | { readonly type: 'FUNDING_SETTLED'; readonly at: number; readonly symbol: string; readonly settlement: FundingSettlement }
  | { readonly type: 'POSITION_CLOSED'; readonly at: number; readonly symbol: string; readonly reason: string }
  // -- management events: audit trail only, never folded into the ledger
  | { readonly type: 'ACTION_PROPOSED'; readonly at: number; readonly symbol: string; readonly action: NapmActionRequest; readonly band: DefenseBand; readonly source: NapmProposalSource }
  | { readonly type: 'ACTION_APPROVED'; readonly at: number; readonly symbol: string; readonly commandId: string; readonly action: NapmActionRequest }
  | { readonly type: 'ACTION_REJECTED'; readonly at: number; readonly symbol: string; readonly action: NapmActionRequest; readonly rejections: readonly string[] }
  | { readonly type: 'ACTION_EXECUTED'; readonly at: number; readonly symbol: string; readonly commandId: string; readonly action: NapmActionRequest }
  | { readonly type: 'ACTION_FAILED'; readonly at: number; readonly symbol: string; readonly commandId: string; readonly action: NapmActionRequest; readonly error: string; readonly retryable: boolean }
  | { readonly type: 'ACTION_VERIFIED'; readonly at: number; readonly symbol: string; readonly commandId: string; readonly expectedQty: number; readonly actualQty: number; readonly expectedWallet: number; readonly actualWallet: number }
  | { readonly type: 'RECONCILIATION_REQUIRED'; readonly at: number; readonly symbol: string; readonly reason: string }
  | { readonly type: 'MARGIN_CALL'; readonly at: number; readonly symbol: string; readonly band: DefenseBand; readonly liqDistancePct: number | null; readonly marginRatioPct: number | null }
  | { readonly type: 'EMERGENCY_EXIT'; readonly at: number; readonly symbol: string; readonly reason: string; readonly band: DefenseBand }
  | { readonly type: 'DATA_DEGRADED'; readonly at: number; readonly reason: string }
  | { readonly type: 'DATA_RECOVERED'; readonly at: number };

export interface NapmJournalEntry {
  /** 1-based, strictly increasing, assigned by the journal on append. */
  readonly seq: number;
  readonly at: number;
  readonly event: NapmEvent;
}

/**
 * The result of folding one symbol's journal: closed basket epochs oldest-first, the currently
 * open basket, and the ledger events that had no basket to land in.
 */
export interface NapmLedgerReplay {
  readonly closed: readonly BasketLedger[];
  readonly current: BasketLedger | null;
  readonly orphans: readonly NapmEvent[];
}

/** Folds one symbol's ledger-bearing events into basket epochs; management events are skipped. */
export function replayLedger(events: readonly NapmEvent[], symbol: string): NapmLedgerReplay {
  const closed: BasketLedger[] = [];
  const orphans: NapmEvent[] = [];
  // the assertion defeats the literal-narrowing of `= null` (tsc would type the else branches as unreachable)
  let current: BasketLedger | null = null as BasketLedger | null;
  for (const event of events) {
    if (!('symbol' in event) || event.symbol !== symbol) continue;
    switch (event.type) {
      case 'POSITION_OPENED':
        // a second open while one is live is an inconsistency, not a second basket
        if (current !== null) { orphans.push(event); break; }
        current = {
          symbol, side: event.side, openedAt: event.at,
          // POSITION_OPENED is by definition the slot-0 fill, whatever the caller passed
          fills: [{ ...event.fill, slot: 0 }], reductions: [], marginAdjustments: [], funding: [],
        };
        break;
      case 'ADD_ON_FILLED':
        if (current === null) orphans.push(event);
        else current = { ...current, fills: [...current.fills, { ...event.fill, slot: event.slot }] };
        break;
      case 'REDUCTION_FILLED':
        if (current === null) orphans.push(event);
        else current = { ...current, reductions: [...current.reductions, event.reduction] };
        break;
      case 'MARGIN_ADJUSTED':
        if (current === null) orphans.push(event);
        else current = { ...current, marginAdjustments: [...current.marginAdjustments, event.adjustment] };
        break;
      case 'FUNDING_SETTLED':
        if (current === null) orphans.push(event);
        else current = { ...current, funding: [...current.funding, event.settlement] };
        break;
      case 'POSITION_CLOSED':
        if (current === null) { orphans.push(event); break; }
        closed.push(current);
        current = null;
        break;
      default:
        break; // management events are audit-only: they never touch the ledger
    }
  }
  return { closed, current, orphans };
}

/** Command ids the journal has already recorded as executed: the executor's idempotency set. */
export function executedCommandIds(events: readonly NapmEvent[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const event of events) if (event.type === 'ACTION_EXECUTED') ids.add(event.commandId);
  return ids;
}

/** In-memory recovery journal. Append-only, strictly time-ordered; persistence is a later rollout phase. */
export class RecoveryJournal {
  private readonly log: NapmJournalEntry[] = [];

  /** Appends one event; a timestamp that precedes the last entry is a caller bug and throws. */
  append(event: NapmEvent): NapmJournalEntry {
    const last = this.log[this.log.length - 1];
    if (last && event.at < last.at) {
      throw new Error(`journal order violated: event at ${event.at} precedes the last entry at ${last.at}`);
    }
    const entry: NapmJournalEntry = { seq: this.log.length + 1, at: event.at, event };
    this.log.push(entry);
    return entry;
  }

  entries(): readonly NapmJournalEntry[] { return this.log; }

  forSymbol(symbol: string): readonly NapmJournalEntry[] {
    return this.log.filter((e) => 'symbol' in e.event && e.event.symbol === symbol);
  }

  replayLedger(symbol: string): NapmLedgerReplay {
    return replayLedger(this.log.map((e) => e.event), symbol);
  }

  executedCommandIds(): ReadonlySet<string> { return executedCommandIds(this.log.map((e) => e.event)); }
}
