import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  availableReserveUsdt, budgetLine, budgetUsdt, canCommit, canOpenBasket, capitalUsedInr,
  DEFAULT_NAPM_BUDGET, type NapmBudgetState,
} from '../src/position/napm/napmBudget.js';

const state = (baskets: { symbol: string; committedUsdt: number }[]): NapmBudgetState => ({
  baskets: baskets.map((b) => ({ ...b, peakCommittedUsdt: b.committedUsdt })),
});

test('the INR 10,000 envelope converts once through the session rate', () => {
  assert.ok(Math.abs(budgetUsdt(DEFAULT_NAPM_BUDGET) - 10_000 / 83) < 1e-9);
  const halved = { ...DEFAULT_NAPM_BUDGET, strategyAccountInr: 5_000 };
  assert.ok(Math.abs(budgetUsdt(halved) - 5_000 / 83) < 1e-9);
});

test('the reserve is budget minus committed minus buffer, floored at zero', () => {
  const budget = { ...DEFAULT_NAPM_BUDGET, unallocatedBufferUsdt: 10 };
  assert.ok(Math.abs(availableReserveUsdt(budget, state([])) - (10_000 / 83 - 10)) < 1e-9);
  const one = state([{ symbol: 'SOLUSDT', committedUsdt: 50 }]);
  assert.ok(Math.abs(availableReserveUsdt(budget, one) - (10_000 / 83 - 10 - 50)) < 1e-9);
  // an over-committed account never reports a negative reserve
  const tiny = { ...budget, strategyAccountInr: 5_000 };
  assert.equal(availableReserveUsdt(tiny, state([{ symbol: 'SOLUSDT', committedUsdt: 5_000 / 83 }])), 0);
});

test('commit checks refuse anything beyond the reserve', () => {
  const one = state([{ symbol: 'SOLUSDT', committedUsdt: 100 }]);
  const reserve = 10_000 / 83 - 100;
  assert.equal(canCommit(DEFAULT_NAPM_BUDGET, one, 10).ok, true);
  assert.equal(canCommit(DEFAULT_NAPM_BUDGET, one, reserve + 0.01).ok, false);
  assert.match(canCommit(DEFAULT_NAPM_BUDGET, one, reserve + 0.01).reason, /exceeds the uncommitted reserve/);
  assert.equal(canCommit(DEFAULT_NAPM_BUDGET, one, 0).ok, false); // not positive
  assert.equal(canCommit(DEFAULT_NAPM_BUDGET, one, -5).ok, false);
});

test('the concurrency cap blocks a second basket while one is open', () => {
  assert.equal(canOpenBasket(DEFAULT_NAPM_BUDGET, state([])).ok, true);
  const one = state([{ symbol: 'SOLUSDT', committedUsdt: 20 }]);
  assert.equal(canOpenBasket(DEFAULT_NAPM_BUDGET, one).ok, false);
  assert.match(canOpenBasket(DEFAULT_NAPM_BUDGET, one).reason, /baskets already open/);
  assert.equal(canOpenBasket({ ...DEFAULT_NAPM_BUDGET, maxConcurrentBaskets: 2 }, one).ok, true);
  // an empty envelope with a free slot still refuses: no reserve left
  const drained = { ...DEFAULT_NAPM_BUDGET, unallocatedBufferUsdt: 10_000 / 83 };
  assert.equal(canOpenBasket(drained, state([])).ok, false);
  assert.match(canOpenBasket(drained, state([])).reason, /no uncommitted reserve/);
});

test('INR reporting reflects committed capital and the budget line carries both units', () => {
  const one = state([{ symbol: 'SOLUSDT', committedUsdt: 50 }]);
  assert.ok(Math.abs(capitalUsedInr(DEFAULT_NAPM_BUDGET, one) - 50 * 83) < 1e-9);
  const line = budgetLine(DEFAULT_NAPM_BUDGET, one);
  assert.match(line, /committed 50\.00 USDT/);
  assert.match(line, /4150 INR/);
  assert.match(line, /10000 INR/);
});
