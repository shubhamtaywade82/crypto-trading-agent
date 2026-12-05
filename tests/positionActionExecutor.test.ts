import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NapmSimulationInput } from '../src/position/napm/LiquidationRiskEngine.js';
import {
  PositionActionExecutor, verifyAgainst,
  type NapmExecutionPort, type NapmExecutorDeps,
} from '../src/position/napm/PositionActionExecutor.js';
import { RecoveryJournal } from '../src/position/napm/RecoveryJournal.js';
import type { MaintenanceTier } from '../src/risk/liquidation.js';

const tiers: MaintenanceTier[] = [{ notionalFloor: 0, notionalCap: Infinity, maintMarginRatio: 0.004, cumMaintenance: 0, maxLeverage: 125 }];

const simInput = (over: Partial<NapmSimulationInput> = {}): NapmSimulationInput => ({
  side: 'LONG', openQty: 1, averageEntry: 100, isolatedWallet: 10, markPrice: 100,
  tiers, baseQty: 1, addOnsUsed: 0, availableReserve: 100, ...over,
});

const fakePort = (): NapmExecutionPort & { calls: string[] } => {
  const calls: string[] = [];
  return {
    calls,
    addIsolatedMargin: async (symbol, amount) => { calls.push(`add:${symbol}:${amount}`); },
    withdrawIsolatedMargin: async (symbol, amount) => { calls.push(`withdraw:${symbol}:${amount}`); },
    submitEntry: async (symbol, side, qty) => { calls.push(`entry:${symbol}:${side}:${qty}`); return { orderId: '1', status: 'NEW' }; },
    submitReduceOnly: async (symbol, side, qty) => { calls.push(`reduce:${symbol}:${side}:${qty}`); return { orderId: '2', status: 'NEW' }; },
  };
};

const retryableError = (message: string): Error => {
  const err = new Error(message);
  (err as { retryable?: boolean }).retryable = true;
  return err;
};

test('a rejected simulation never touches the venue', async () => {
  const port = fakePort();
  const journal = new RecoveryJournal();
  const executor = new PositionActionExecutor({ port, journal, now: () => 1_000, refresh: async () => ({ openQty: 1, isolatedWallet: 10 }) });
  const res = await executor.execute({ type: 'ADD_MARGIN', amount: -5 }, simInput(), { symbol: 'SOLUSDT' });
  assert.equal(res.outcome, 'REJECTED');
  assert.ok(res.simulation !== null && res.simulation.approved === false);
  assert.equal(port.calls.length, 0);
  const types = journal.entries().map((e) => e.event.type);
  assert.deepEqual(types, ['ACTION_PROPOSED', 'ACTION_REJECTED']);
  assert.equal(journal.executedCommandIds().size, 0);
});

test('an approved ADD_MARGIN is executed and verified against the projection', async () => {
  const port = fakePort();
  const journal = new RecoveryJournal();
  const executor = new PositionActionExecutor({
    port, journal, now: () => 1_000,
    refresh: async () => ({ openQty: 1, isolatedWallet: 30 }), // wallet 10 + committed 20
  });
  const res = await executor.execute({ type: 'ADD_MARGIN', amount: 20 }, simInput(), { symbol: 'SOLUSDT', commandId: 'cmd-1' });
  assert.equal(res.outcome, 'EXECUTED');
  assert.deepEqual(port.calls, ['add:SOLUSDT:20']);
  assert.deepEqual(journal.entries().map((e) => e.event.type), ['ACTION_PROPOSED', 'ACTION_APPROVED', 'ACTION_EXECUTED', 'ACTION_VERIFIED']);
  const verified = journal.entries().at(-1);
  assert.ok(verified?.event.type === 'ACTION_VERIFIED');
  assert.ok(Math.abs(verified.event.expectedWallet - 30) < 1e-9);
  assert.ok(Math.abs(verified.event.actualWallet - 30) < 1e-9);

  // a retried command id is refused without touching the venue: crash recovery cannot double-apply
  const dup = await executor.execute({ type: 'ADD_MARGIN', amount: 5 }, simInput(), { symbol: 'SOLUSDT', commandId: 'cmd-1' });
  assert.equal(dup.outcome, 'DUPLICATE');
  assert.equal(port.calls.length, 1);
});

test('a venue state that misses the projection journals RECONCILIATION_REQUIRED', async () => {
  const port = fakePort();
  const journal = new RecoveryJournal();
  const executor = new PositionActionExecutor({
    port, journal, now: () => 1_000,
    refresh: async () => ({ openQty: 1, isolatedWallet: 25 }), // projection says 30
  });
  const res = await executor.execute({ type: 'ADD_MARGIN', amount: 20 }, simInput(), { symbol: 'SOLUSDT' });
  assert.equal(res.outcome, 'RECONCILE');
  assert.match(res.detail, /mismatch/);
  const types = journal.entries().map((e) => e.event.type);
  assert.deepEqual(types, ['ACTION_PROPOSED', 'ACTION_APPROVED', 'ACTION_EXECUTED', 'ACTION_VERIFIED', 'RECONCILIATION_REQUIRED']);
});

test('transport failures retry with the same command id; venue rejections never do', async () => {
  let attempts = 0;
  const retrying: NapmExecutionPort = {
    ...fakePort(),
    addIsolatedMargin: async () => {
      attempts++;
      if (attempts < 3) throw retryableError('request timeout');
    },
  };
  const first = new PositionActionExecutor({ port: retrying, journal: new RecoveryJournal(), now: () => 1, refresh: async () => ({ openQty: 1, isolatedWallet: 30 }) });
  assert.equal((await first.execute({ type: 'ADD_MARGIN', amount: 20 }, simInput(), { symbol: 'SOLUSDT', commandId: 'r1' })).outcome, 'EXECUTED');
  assert.equal(attempts, 3);

  const refused: NapmExecutionPort = { ...fakePort(), addIsolatedMargin: async () => { throw new Error('insufficient available balance'); } };
  const second = new PositionActionExecutor({ port: refused, journal: new RecoveryJournal(), now: () => 1, refresh: async () => ({ openQty: 1, isolatedWallet: 10 }) });
  const res = await second.execute({ type: 'ADD_MARGIN', amount: 20 }, simInput(), { symbol: 'SOLUSDT' });
  assert.equal(res.outcome, 'FAILED');
  assert.match(res.detail, /venue refused/);
});

test('exhausted transport retries fail with the attempt count in the detail', async () => {
  let attempts = 0;
  const port: NapmExecutionPort = {
    ...fakePort(),
    addIsolatedMargin: async () => { attempts++; throw retryableError('connection reset'); },
  };
  const executor = new PositionActionExecutor({ port, journal: new RecoveryJournal(), now: () => 1, refresh: async () => ({ openQty: 1, isolatedWallet: 30 }) });
  const res = await executor.execute({ type: 'ADD_MARGIN', amount: 20 }, simInput(), { symbol: 'SOLUSDT' });
  assert.equal(res.outcome, 'FAILED');
  assert.equal(attempts, 3);
  assert.match(res.detail, /after 3 attempt/);
});

test('reduces send the reduce-only side; entries send the basket side; the wallet is not the check there', async () => {
  const port = fakePort();
  const executor = new PositionActionExecutor({
    port, journal: new RecoveryJournal(), now: () => 1_000,
    refresh: async () => ({ openQty: 0, isolatedWallet: 999 }), // realized PnL stays in the wallet
  });
  const reduce = await executor.execute({ type: 'REDUCE_POSITION', qty: 1, price: 105 }, simInput(), { symbol: 'SOLUSDT' });
  assert.equal(reduce.outcome, 'EXECUTED');
  assert.deepEqual(port.calls, ['reduce:SOLUSDT:LONG:1']);

  const entryPort = fakePort();
  const entryExecutor = new PositionActionExecutor({
    port: entryPort, journal: new RecoveryJournal(), now: () => 1_000,
    refresh: async () => ({ openQty: 1.5, isolatedWallet: 100 }),
  });
  // wallet 100 keeps the projected implied leverage at 1.5x, under the 3x ceiling
  const entry = await entryExecutor.execute({ type: 'ADD_POSITION', qty: 0.5, price: 100 }, simInput({ isolatedWallet: 100 }), { symbol: 'SOLUSDT' });
  assert.equal(entry.outcome, 'EXECUTED');
  assert.deepEqual(entryPort.calls, ['entry:SOLUSDT:LONG:0.5']);
});

test('verifyAgainst checks the wallet only for margin adds', () => {
  const after = { openQty: 1, isolatedWallet: 30 };
  assert.equal(verifyAgainst({ type: 'ADD_MARGIN', amount: 20 }, { openQty: 1, isolatedWallet: 30 }, after).ok, true);
  assert.equal(verifyAgainst({ type: 'ADD_MARGIN', amount: 20 }, { openQty: 1, isolatedWallet: 29.5 }, after).ok, false);
  assert.ok(verifyAgainst({ type: 'ADD_MARGIN', amount: 20 }, { openQty: 1, isolatedWallet: 29.5 }, after).mismatches[0].includes('wallet'));
  // a reduce books realized PnL into the isolated wallet: the quantity is the check there
  assert.equal(verifyAgainst({ type: 'REDUCE_POSITION', qty: 1, price: 105 }, { openQty: 0, isolatedWallet: 999 }, { openQty: 0, isolatedWallet: 30 }).ok, true);
  assert.equal(verifyAgainst({ type: 'REDUCE_POSITION', qty: 1, price: 105 }, { openQty: 0.2, isolatedWallet: 30 }, { openQty: 0, isolatedWallet: 30 }).ok, false);
});
