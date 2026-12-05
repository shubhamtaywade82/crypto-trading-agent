import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executedCommandIds, RecoveryJournal, replayLedger, type NapmEvent } from '../src/position/napm/RecoveryJournal.js';
import type { BasketLedger } from '../src/position/napm/BasketAccountant.js';

const open = (at: number): NapmEvent => ({
  type: 'POSITION_OPENED', at, symbol: 'SOLUSDT', side: 'LONG',
  fill: { qty: 1, price: 100, fee: 0, at, slot: 0 },
});
const close = (at: number): NapmEvent => ({ type: 'POSITION_CLOSED', at, symbol: 'SOLUSDT', reason: 'target exit' });

test('ledger-bearing events replay into exactly the ledger the accountant consumes', () => {
  const events: NapmEvent[] = [
    { type: 'POSITION_OPENED', at: 1, symbol: 'SOLUSDT', side: 'LONG', fill: { qty: 1, price: 100, fee: 0.1, at: 1, slot: 2 } },
    { type: 'MARGIN_ADJUSTED', at: 2, symbol: 'SOLUSDT', adjustment: { amount: 50, at: 2, reason: 'INITIAL' } },
    { type: 'FUNDING_SETTLED', at: 3, symbol: 'SOLUSDT', settlement: { amount: -0.05, at: 3 } },
    { type: 'ADD_ON_FILLED', at: 4, symbol: 'SOLUSDT', slot: 1, fill: { qty: 0.5, price: 90, fee: 0.05, at: 4, slot: 1 } },
    { type: 'REDUCTION_FILLED', at: 5, symbol: 'SOLUSDT', reduction: { qty: 0.5, price: 110, fee: 0.06, at: 5, reason: 'TP1' } },
    { type: 'MARGIN_ADJUSTED', at: 6, symbol: 'SOLUSDT', adjustment: { amount: 20, at: 6, reason: 'DEFENSE' } },
  ];
  const replay = replayLedger(events, 'SOLUSDT');
  const expected: BasketLedger = {
    symbol: 'SOLUSDT', side: 'LONG', openedAt: 1,
    fills: [
      { qty: 1, price: 100, fee: 0.1, at: 1, slot: 0 }, // POSITION_OPENED is slot 0 by definition
      { qty: 0.5, price: 90, fee: 0.05, at: 4, slot: 1 },
    ],
    reductions: [{ qty: 0.5, price: 110, fee: 0.06, at: 5, reason: 'TP1' }],
    marginAdjustments: [{ amount: 50, at: 2, reason: 'INITIAL' }, { amount: 20, at: 6, reason: 'DEFENSE' }],
    funding: [{ amount: -0.05, at: 3 }],
  };
  assert.deepEqual(replay.current, expected);
  assert.deepEqual(replay.closed, []);
  assert.deepEqual(replay.orphans, []);
  assert.equal(replayLedger(events, 'BTCUSDT').current, null); // other symbols are not folded
});

test('POSITION_CLOSED ends the epoch and a later open starts a fresh basket', () => {
  const replay = replayLedger([open(1), close(2), open(3)], 'SOLUSDT');
  assert.equal(replay.closed.length, 1);
  assert.equal(replay.closed[0].openedAt, 1);
  assert.equal(replay.current?.openedAt, 3);
  assert.deepEqual(replayLedger([], 'SOLUSDT'), { closed: [], current: null, orphans: [] });
});

test('ledger events without an open basket are surfaced as orphans, never folded or dropped', () => {
  const events: NapmEvent[] = [
    { type: 'REDUCTION_FILLED', at: 1, symbol: 'SOLUSDT', reduction: { qty: 1, price: 100, fee: 0, at: 1, reason: 'MANUAL' } },
    { type: 'POSITION_CLOSED', at: 2, symbol: 'SOLUSDT', reason: 'nothing to close' },
    open(3),
    open(4), // a second open while one is live is an inconsistency, not a second basket
  ];
  const replay = replayLedger(events, 'SOLUSDT');
  assert.equal(replay.orphans.length, 3);
  assert.equal(replay.current?.fills.length, 1);
  assert.equal(replay.closed.length, 0);
});

test('management events never touch the ledger but are kept for the audit', () => {
  const journal = new RecoveryJournal();
  const action = { type: 'ADD_MARGIN', amount: 10 } as const;
  journal.append(open(1));
  journal.append({ type: 'MARGIN_CALL', at: 2, symbol: 'SOLUSDT', band: 'HIGH_RISK', liqDistancePct: 12, marginRatioPct: 60 });
  journal.append({ type: 'ACTION_PROPOSED', at: 3, symbol: 'SOLUSDT', action, band: 'DEFENSE', source: 'MANDATE' });
  journal.append({ type: 'EMERGENCY_EXIT', at: 4, symbol: 'SOLUSDT', reason: 'band CRITICAL', band: 'CRITICAL' });
  const replay = journal.replayLedger('SOLUSDT');
  assert.equal(replay.current?.fills.length, 1); // control events changed nothing
  assert.equal(journal.forSymbol('SOLUSDT').length, 4);
  assert.equal(journal.entries()[0].seq, 1);
  // EMERGENCY_EXIT is the decision; only a REDUCTION_FILLED would book the exit
});

test('journal append is monotonic in seq and time; a backwards timestamp is refused', () => {
  const journal = new RecoveryJournal();
  journal.append({ type: 'DATA_DEGRADED', at: 10, reason: 'stale mark' });
  const second = journal.append({ type: 'DATA_RECOVERED', at: 10 }); // equal timestamps are one tick
  assert.equal(second.seq, 2);
  assert.throws(() => journal.append({ type: 'DATA_DEGRADED', at: 9, reason: 'backwards' }), /order violated/);
});

test('executedCommandIds is the idempotency set: executed once, executed once', () => {
  const journal = new RecoveryJournal();
  const action = { type: 'ADD_MARGIN', amount: 10 } as const;
  journal.append({ type: 'ACTION_EXECUTED', at: 1, symbol: 'SOLUSDT', commandId: 'cmd-1', action });
  journal.append({ type: 'ACTION_EXECUTED', at: 2, symbol: 'SOLUSDT', commandId: 'cmd-1', action }); // replayed duplicate
  journal.append({ type: 'ACTION_APPROVED', at: 3, symbol: 'SOLUSDT', commandId: 'cmd-2', action }); // never executed
  const ids = journal.executedCommandIds();
  assert.equal(ids.size, 1);
  assert.ok(ids.has('cmd-1'));
  assert.equal(executedCommandIds([]).size, 0);
});
