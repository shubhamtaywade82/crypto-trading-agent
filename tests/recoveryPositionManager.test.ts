import assert from 'node:assert/strict';
import { test } from 'node:test';
import { advancePhase, allowedOperations, entryGate, INITIAL_NAPM_PHASE } from '../src/position/napm/RecoveryPositionManager.js';

test('the recovery lifecycle walks NO_TRADE -> FORMING -> ARMED -> TRIGGERED -> ENTRY_ELIGIBLE -> closed', () => {
  let s = advancePhase(INITIAL_NAPM_PHASE, { type: 'SETUP_FORMED', at: 1 });
  assert.equal(s.phase, 'FORMING');
  s = advancePhase(s, { type: 'SETUP_ARMED', at: 2, trigger: 100 });
  assert.equal(s.phase, 'ARMED');
  assert.equal(s.trigger, 100);
  s = advancePhase(s, { type: 'TRIGGER_HIT', at: 3, price: 100.5 });
  assert.equal(s.phase, 'TRIGGERED');
  s = advancePhase(s, { type: 'ENTRY_GATE_PASSED', at: 4 });
  assert.equal(s.phase, 'ENTRY_ELIGIBLE');
  s = advancePhase(s, { type: 'ENTRY_FILLED', at: 5 });
  assert.equal(s.phase, 'ENTRY_ELIGIBLE'); // the in-trade phase
  assert.ok(s.basketOpen);
  s = advancePhase(s, { type: 'BASKET_CLOSED', at: 6 });
  assert.equal(s.phase, 'NO_TRADE');
  assert.equal(s.basketOpen, false);
  assert.equal(s.trigger, null);
});

test('illegal transitions are rejected with a note, the phase untouched', () => {
  // arming without forming
  let s = advancePhase(INITIAL_NAPM_PHASE, { type: 'SETUP_ARMED', at: 1, trigger: 100 });
  assert.equal(s.phase, 'NO_TRADE');
  assert.match(s.lastNote, /must form first/);
  // a trigger while merely forming
  s = advancePhase(advancePhase(INITIAL_NAPM_PHASE, { type: 'SETUP_FORMED', at: 1 }), { type: 'TRIGGER_HIT', at: 2, price: 100 });
  assert.equal(s.phase, 'FORMING');
  // a fill without eligibility
  s = advancePhase(INITIAL_NAPM_PHASE, { type: 'ENTRY_FILLED', at: 1 });
  assert.equal(s.phase, 'NO_TRADE');
  assert.equal(s.basketOpen, false);
  // closing with no basket is a no-op, not a transition
  const closed = advancePhase(INITIAL_NAPM_PHASE, { type: 'BASKET_CLOSED', at: 1 });
  assert.equal(closed.transitions, INITIAL_NAPM_PHASE.transitions);
});

test('DATA_DEGRADED parks the lifecycle and DATA_FRESH resumes it exactly', () => {
  let s = advancePhase(INITIAL_NAPM_PHASE, { type: 'SETUP_FORMED', at: 1 });
  s = advancePhase(s, { type: 'SETUP_ARMED', at: 2, trigger: 100 });
  s = advancePhase(s, { type: 'DATA_STALE', at: 3, reason: 'mark age 90s' });
  assert.equal(s.phase, 'DATA_DEGRADED');
  assert.equal(s.resumePhase, 'ARMED');
  s = advancePhase(s, { type: 'TRIGGER_HIT', at: 4, price: 100 }); // market events are frozen
  assert.equal(s.phase, 'DATA_DEGRADED');
  assert.match(s.lastNote, /data degraded/);
  s = advancePhase(s, { type: 'DATA_STALE', at: 5, reason: 'still 90s' });
  assert.match(s.lastNote, /still degraded/);
  s = advancePhase(s, { type: 'DATA_FRESH', at: 6 });
  assert.equal(s.phase, 'ARMED');
  assert.equal(s.resumePhase, null);
  s = advancePhase(s, { type: 'DATA_FRESH', at: 7 }); // fresh while healthy is a no-op
  assert.match(s.lastNote, /nothing to resume/);
});

test('a basket close while degraded lands immediately: the defense layer never waits for data', () => {
  let s = advancePhase(INITIAL_NAPM_PHASE, { type: 'SETUP_FORMED', at: 1 });
  s = advancePhase(s, { type: 'SETUP_ARMED', at: 2, trigger: 100 });
  s = advancePhase(s, { type: 'TRIGGER_HIT', at: 3, price: 100 });
  s = advancePhase(s, { type: 'ENTRY_GATE_PASSED', at: 4 });
  s = advancePhase(s, { type: 'ENTRY_FILLED', at: 5 });
  s = advancePhase(s, { type: 'DATA_STALE', at: 6, reason: 'ws down' });
  s = advancePhase(s, { type: 'BASKET_FLATTENED', at: 7, reason: 'emergency exit' });
  assert.equal(s.phase, 'DATA_DEGRADED');
  assert.equal(s.basketOpen, false);
  assert.equal(s.resumePhase, 'NO_TRADE'); // never resume in-trade after the basket is gone
  s = advancePhase(s, { type: 'DATA_FRESH', at: 8 });
  assert.equal(s.phase, 'NO_TRADE');
});

test('a missed entry drops to ENTRY_MISSED and needs a fresh setup to re-arm', () => {
  let s = advancePhase(INITIAL_NAPM_PHASE, { type: 'SETUP_FORMED', at: 1 });
  s = advancePhase(s, { type: 'SETUP_ARMED', at: 2, trigger: 100 });
  s = advancePhase(s, { type: 'TRIGGER_HIT', at: 3, price: 100 });
  s = advancePhase(s, { type: 'ENTRY_WINDOW_EXPIRED', at: 4 });
  assert.equal(s.phase, 'ENTRY_MISSED');
  assert.equal(s.basketOpen, false);
  s = advancePhase(s, { type: 'SETUP_ARMED', at: 5, trigger: 99 }); // re-arming directly is refused
  assert.equal(s.phase, 'ENTRY_MISSED');
  s = advancePhase(s, { type: 'SETUP_FORMED', at: 6 });
  assert.equal(s.phase, 'FORMING');
});

test('a refused entry gate invalidates the setup; the account stays intact', () => {
  let s = advancePhase(INITIAL_NAPM_PHASE, { type: 'SETUP_FORMED', at: 1 });
  s = advancePhase(s, { type: 'SETUP_ARMED', at: 2, trigger: 100 });
  s = advancePhase(s, { type: 'TRIGGER_HIT', at: 3, price: 100 });
  s = advancePhase(s, { type: 'ENTRY_GATE_REFUSED', at: 4, reason: 'band WARNING: entries only from NORMAL' });
  assert.equal(s.phase, 'INVALIDATED');
  assert.equal(s.basketOpen, false);
  s = advancePhase(s, { type: 'SETUP_FORMED', at: 5 }); // no basket opened: a fresh setup may form
  assert.equal(s.phase, 'FORMING');
});

test('invalidation while the basket is open freezes adds: management goes reduce-only until flat', () => {
  let s = advancePhase(INITIAL_NAPM_PHASE, { type: 'SETUP_FORMED', at: 1 });
  s = advancePhase(s, { type: 'SETUP_ARMED', at: 2, trigger: 100 });
  s = advancePhase(s, { type: 'TRIGGER_HIT', at: 3, price: 100 });
  s = advancePhase(s, { type: 'ENTRY_GATE_PASSED', at: 4 });
  s = advancePhase(s, { type: 'ENTRY_FILLED', at: 5 });
  s = advancePhase(s, { type: 'SETUP_INVALIDATED', at: 6, reason: 'structure broke' });
  assert.equal(s.phase, 'INVALIDATED');
  assert.ok(s.basketOpen);
  assert.deepEqual(allowedOperations(s.phase, s.basketOpen, 'NORMAL'), ['REDUCE_POSITION']);
  s = advancePhase(s, { type: 'BASKET_CLOSED', at: 7 });
  assert.equal(s.phase, 'NO_TRADE');
  s = advancePhase(s, { type: 'SETUP_FORMED', at: 8 }); // flat again: re-forming is allowed
  assert.equal(s.phase, 'FORMING');
});

test('the entry gate passes only with fresh data, a NORMAL band, a funded reserve and headroom', () => {
  const base = { band: 'NORMAL' as const, dataStale: false, reserveUsdt: 50, budgetAllowsBasket: true, entryLeverage: 2, maxLeverage: 3 };
  assert.equal(entryGate(base).pass, true);
  assert.match(entryGate(base).reason, /band NORMAL/);
  assert.equal(entryGate({ ...base, dataStale: true }).pass, false);
  assert.match(entryGate({ ...base, dataStale: true }).reason, /data degraded/);
  assert.equal(entryGate({ ...base, band: 'WARNING' as const }).pass, false);
  assert.equal(entryGate({ ...base, reserveUsdt: 0 }).pass, false);
  assert.equal(entryGate({ ...base, budgetAllowsBasket: false }).pass, false);
  assert.equal(entryGate({ ...base, entryLeverage: 3.5 }).pass, false);
  assert.match(entryGate({ ...base, entryLeverage: 3.5 }).reason, /exceeds the ceiling/);
  assert.equal(entryGate({ ...base, entryLeverage: null }).pass, true); // unsized: the gate bounds only what it knows
});

test('allowed operations follow the phase and the band ladder', () => {
  assert.deepEqual(allowedOperations('ENTRY_ELIGIBLE', false, 'NORMAL'), []); // no basket: nothing to manage
  assert.deepEqual(allowedOperations('ENTRY_ELIGIBLE', true, 'NORMAL'), ['ADD_MARGIN', 'ADD_POSITION', 'REDUCE_POSITION']);
  assert.deepEqual(allowedOperations('ENTRY_ELIGIBLE', true, 'WARNING'), ['ADD_MARGIN', 'REDUCE_POSITION']); // scale-ins frozen
  assert.deepEqual(allowedOperations('ENTRY_ELIGIBLE', true, 'DEFENSE'), ['ADD_MARGIN', 'REDUCE_POSITION']);
  assert.deepEqual(allowedOperations('ENTRY_ELIGIBLE', true, 'HIGH_RISK'), ['REDUCE_POSITION']); // reduce, never average
  assert.deepEqual(allowedOperations('ENTRY_ELIGIBLE', true, 'CRITICAL'), ['REDUCE_POSITION']);
  assert.deepEqual(allowedOperations('ENTRY_ELIGIBLE', true, 'LIQUIDATION'), ['REDUCE_POSITION']);
  assert.deepEqual(allowedOperations('DATA_DEGRADED', true, 'NORMAL'), ['ADD_MARGIN', 'REDUCE_POSITION']); // defense only
  assert.deepEqual(allowedOperations('INVALIDATED', true, 'NORMAL'), ['REDUCE_POSITION']); // thesis dead: reduce-only
});
