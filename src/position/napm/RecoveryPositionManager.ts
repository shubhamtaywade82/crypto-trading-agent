import type { DefenseBand } from './LiquidationRiskEngine.js';

/**
 * NAPM recovery position manager (rollout phase 3): the deterministic state machine a recovery
 * setup walks through, from structure forming to a managed basket and back to NO_TRADE.
 *
 *   NO_TRADE --SETUP_FORMED--> FORMING --SETUP_ARMED--> ARMED --TRIGGER_HIT--> TRIGGERED
 *   TRIGGERED --gate passed--> ENTRY_ELIGIBLE --ENTRY_FILLED--> (basket open, still ENTRY_ELIGIBLE)
 *   TRIGGERED --gate refused--> INVALIDATED      TRIGGERED --window expired--> ENTRY_MISSED
 *   ENTRY_ELIGIBLE --BASKET_CLOSED--> NO_TRADE  ENTRY_ELIGIBLE --SETUP_INVALIDATED--> INVALIDATED
 *
 * DATA_DEGRADED is an overlay, not a phase in the sequence: whatever the phase was, stale data
 * parks it there (resumePhase remembers where) and only DATA_FRESH returns it. While degraded the
 * machine accepts no market events — the defensive layers keep defending an open basket, but the
 * recovery lifecycle is frozen. Illegal events are rejected with a note and never move the phase:
 * the machine is fed raw market events and must not throw on them.
 */

export type NapmPhase =
  | 'NO_TRADE' | 'FORMING' | 'ARMED' | 'TRIGGERED'
  | 'ENTRY_ELIGIBLE' | 'ENTRY_MISSED' | 'INVALIDATED' | 'DATA_DEGRADED';

export type NapmPhaseEvent =
  | { readonly type: 'SETUP_FORMED'; readonly at: number }
  | { readonly type: 'SETUP_ARMED'; readonly at: number; readonly trigger: number }
  | { readonly type: 'TRIGGER_HIT'; readonly at: number; readonly price: number }
  | { readonly type: 'ENTRY_GATE_PASSED'; readonly at: number }
  | { readonly type: 'ENTRY_GATE_REFUSED'; readonly at: number; readonly reason: string }
  | { readonly type: 'ENTRY_FILLED'; readonly at: number }
  | { readonly type: 'ENTRY_WINDOW_EXPIRED'; readonly at: number }
  | { readonly type: 'BASKET_CLOSED'; readonly at: number }
  | { readonly type: 'BASKET_FLATTENED'; readonly at: number; readonly reason: string }
  | { readonly type: 'SETUP_INVALIDATED'; readonly at: number; readonly reason: string }
  | { readonly type: 'DATA_STALE'; readonly at: number; readonly reason: string }
  | { readonly type: 'DATA_FRESH'; readonly at: number };

export interface NapmPhaseState {
  readonly phase: NapmPhase;
  /** The phase to restore on DATA_FRESH; null outside DATA_DEGRADED. */
  readonly resumePhase: NapmPhase | null;
  /** True while a basket is open, even across INVALIDATED and DATA_DEGRADED. */
  readonly basketOpen: boolean;
  readonly trigger: number | null;
  readonly enteredAt: number;
  readonly lastNote: string;
  readonly transitions: number;
}

export const INITIAL_NAPM_PHASE: NapmPhaseState = {
  phase: 'NO_TRADE', resumePhase: null, basketOpen: false, trigger: null, enteredAt: 0, lastNote: '', transitions: 0,
};

const withPhase = (state: NapmPhaseState, phase: NapmPhase, note: string, at: number, over: Partial<NapmPhaseState> = {}): NapmPhaseState => ({
  ...state, phase, enteredAt: at, lastNote: note, transitions: state.transitions + 1, ...over,
});

/**
 * One transition. Pure: an accepted event moves the phase, an illegal one is recorded in `lastNote`
 * with the phase untouched. Events that carry no state of their own (ENTRY_FILLED, BASKET_CLOSED)
 * still matter: they flip `basketOpen`, which gates the allowed operations.
 */
export function advancePhase(state: NapmPhaseState, event: NapmPhaseEvent): NapmPhaseState {
  // DATA_DEGRADED: only data events and basket closes are accepted; the lifecycle is frozen.
  if (state.phase === 'DATA_DEGRADED') {
    if (event.type === 'DATA_STALE') return { ...state, lastNote: `still degraded: ${event.reason}` };
    if (event.type === 'DATA_FRESH') {
      const resume = state.resumePhase ?? 'NO_TRADE';
      return withPhase(state, resume, `data recovered: resuming ${resume}`, event.at, { resumePhase: null });
    }
    if (event.type === 'BASKET_CLOSED' || event.type === 'BASKET_FLATTENED') {
      // the basket is gone: whatever phase was parked must not resume in-trade
      return { ...state, basketOpen: false, resumePhase: 'NO_TRADE', lastNote: `basket closed while degraded (${event.type})`, transitions: state.transitions + 1 };
    }
    return { ...state, lastNote: `data degraded: ${event.type} ignored until data recovers` };
  }

  switch (event.type) {
    case 'DATA_STALE':
      return withPhase(state, 'DATA_DEGRADED', `data degraded: ${event.reason}`, event.at, { resumePhase: state.phase });
    case 'DATA_FRESH':
      return { ...state, lastNote: 'data fresh: nothing to resume' };

    case 'SETUP_FORMED':
      if (state.phase === 'NO_TRADE' || (state.phase === 'INVALIDATED' && !state.basketOpen) || state.phase === 'ENTRY_MISSED') {
        return withPhase(state, 'FORMING', 'setup forming', event.at);
      }
      return { ...state, lastNote: `SETUP_FORMED ignored in ${state.phase}` };

    case 'SETUP_ARMED':
      if (state.phase === 'FORMING') {
        return withPhase(state, 'ARMED', `armed at ${event.trigger}`, event.at, { trigger: event.trigger });
      }
      return { ...state, lastNote: `SETUP_ARMED ignored in ${state.phase}: a setup must form first` };

    case 'TRIGGER_HIT':
      if (state.phase === 'ARMED') return withPhase(state, 'TRIGGERED', `trigger hit at ${event.price}`, event.at);
      return { ...state, lastNote: `TRIGGER_HIT ignored in ${state.phase}` };

    case 'ENTRY_GATE_PASSED':
      if (state.phase === 'TRIGGERED') return withPhase(state, 'ENTRY_ELIGIBLE', 'entry gate passed: entry may execute', event.at);
      return { ...state, lastNote: `ENTRY_GATE_PASSED ignored in ${state.phase}` };

    case 'ENTRY_GATE_REFUSED':
      if (state.phase === 'TRIGGERED') return withPhase(state, 'INVALIDATED', `entry gate refused: ${event.reason}`, event.at);
      return { ...state, lastNote: `ENTRY_GATE_REFUSED ignored in ${state.phase}` };

    case 'ENTRY_FILLED':
      if (state.phase === 'ENTRY_ELIGIBLE') return { ...state, basketOpen: true, lastNote: 'entry filled: basket open', transitions: state.transitions + 1 };
      return { ...state, lastNote: `ENTRY_FILLED ignored in ${state.phase}` };

    case 'ENTRY_WINDOW_EXPIRED':
      if (state.phase === 'TRIGGERED' || state.phase === 'ENTRY_ELIGIBLE') {
        const note = state.phase === 'ENTRY_ELIGIBLE'
          ? 'entry window expired: order never filled, basket not opened'
          : 'entry window expired before the gate could pass';
        return withPhase(state, 'ENTRY_MISSED', note, event.at, { basketOpen: false });
      }
      return { ...state, lastNote: `ENTRY_WINDOW_EXPIRED ignored in ${state.phase}` };

    case 'SETUP_INVALIDATED':
      if (state.phase === 'ARMED' || state.phase === 'TRIGGERED') {
        return withPhase(state, 'INVALIDATED', `setup invalidated: ${event.reason}`, event.at);
      }
      if (state.phase === 'ENTRY_ELIGIBLE') {
        // the thesis is dead but the basket may still be open: management continues reduce-only
        return withPhase(state, 'INVALIDATED', `setup invalidated with basket open: ${event.reason}`, event.at);
      }
      return { ...state, lastNote: `SETUP_INVALIDATED ignored in ${state.phase}` };

    case 'BASKET_CLOSED':
    case 'BASKET_FLATTENED':
      if (state.basketOpen || state.phase === 'INVALIDATED' || state.phase === 'ENTRY_MISSED') {
        const note = event.type === 'BASKET_FLATTENED'
          ? `basket flattened: ${event.reason}`
          : 'basket closed: back to flat';
        return withPhase(state, 'NO_TRADE', note, event.at, { basketOpen: false, trigger: null });
      }
      return { ...state, lastNote: `${event.type} ignored in ${state.phase}` };

    default:
      return state;
  }
}

export interface NapmEntryGateInput {
  readonly band: DefenseBand;
  readonly dataStale: boolean;
  /** USDT still uncommitted in the strategy account. */
  readonly reserveUsdt: number;
  /** Whether the budget envelope still allows another basket (concurrency + reserve). */
  readonly budgetAllowsBasket: boolean;
  /** Leverage the planned entry would run at, or null while not yet sized. */
  readonly entryLeverage: number | null;
  readonly maxLeverage: number;
}

export interface NapmEntryGateResult { readonly pass: boolean; readonly reason: string }

/**
 * The pre-entry gate, evaluated once a trigger fires. An entry needs every condition at once:
 * fresh data, a NORMAL band, a funded reserve, budget headroom for the basket and a leverage
 * within the ceiling. One refusal is enough — the setup is invalidated and must re-form.
 */
export function entryGate(input: NapmEntryGateInput): NapmEntryGateResult {
  if (input.dataStale) return { pass: false, reason: 'data degraded: no entries while data is stale' };
  if (input.band !== 'NORMAL') return { pass: false, reason: `band ${input.band}: entries only from NORMAL` };
  if (!(input.reserveUsdt > 0)) return { pass: false, reason: 'no uncommitted reserve left in the strategy account' };
  if (!input.budgetAllowsBasket) return { pass: false, reason: 'budget envelope refuses another basket' };
  if (input.entryLeverage !== null && input.entryLeverage > input.maxLeverage) {
    return { pass: false, reason: `entry leverage ${input.entryLeverage.toFixed(2)}x exceeds the ceiling ${input.maxLeverage}x` };
  }
  return { pass: true, reason: `band NORMAL, reserve ${input.reserveUsdt.toFixed(2)} USDT, leverage ${input.entryLeverage === null ? 'unsized' : `${input.entryLeverage.toFixed(2)}x`}` };
}

export type NapmOperation = 'ADD_MARGIN' | 'ADD_POSITION' | 'REDUCE_POSITION';

/**
 * Which of the three operations may even be considered, given the lifecycle phase and the
 * defensive band. The band decides the mandate; the phase decides whether a basket exists at all
 * and whether new exposure is conceivable:
 *   - no basket: nothing to manage;
 *   - DATA_DEGRADED: defense only — ADD_MARGIN and REDUCE_POSITION, never a scale-in;
 *   - INVALIDATED: the thesis is dead — reduce-only until flat;
 *   - WARNING already freezes unplanned scale-ins; HIGH_RISK and beyond never average.
 */
export function allowedOperations(phase: NapmPhase, basketOpen: boolean, band: DefenseBand): readonly NapmOperation[] {
  if (!basketOpen) return [];
  if (phase === 'DATA_DEGRADED') return ['ADD_MARGIN', 'REDUCE_POSITION'];
  if (phase === 'INVALIDATED') return ['REDUCE_POSITION'];
  switch (band) {
    case 'NORMAL': return ['ADD_MARGIN', 'ADD_POSITION', 'REDUCE_POSITION'];
    case 'WARNING': return ['ADD_MARGIN', 'REDUCE_POSITION'];
    case 'DEFENSE': return ['ADD_MARGIN', 'REDUCE_POSITION'];
    case 'HIGH_RISK': return ['REDUCE_POSITION'];
    case 'CRITICAL': return ['REDUCE_POSITION'];
    case 'LIQUIDATION': return ['REDUCE_POSITION'];
    default: return ['ADD_MARGIN', 'REDUCE_POSITION'];
  }
}
