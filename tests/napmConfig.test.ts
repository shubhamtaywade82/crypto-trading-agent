import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_NAPM_BUDGET } from '../src/position/napm/napmBudget.js';
import { napmConfigFromEnv } from '../src/position/napm/napmConfig.js';

test('an empty environment runs on the design defaults', () => {
  const cfg = napmConfigFromEnv({});
  assert.deepEqual(cfg.budget, DEFAULT_NAPM_BUDGET);
  assert.equal(cfg.budget.strategyAccountInr, 10_000);
  assert.equal(cfg.budget.inrPerUsdt, 83);
  assert.equal(cfg.budget.maxConcurrentBaskets, 1);
  assert.equal(cfg.budget.maxBasketLeverage, 3);
  assert.equal(cfg.markMaxAgeMs, 30_000);
  assert.equal(cfg.tiersMaxAgeMs, 3_600_000);
  assert.equal(cfg.executorMaxAttempts, 3);
  assert.equal(cfg.advisoryEnabled, true);
});

test('every knob reads its variable', () => {
  const cfg = napmConfigFromEnv({
    NAPM_STRATEGY_ACCOUNT_INR: '20000',
    NAPM_INR_PER_USDT: '84.5',
    NAPM_MAX_CONCURRENT_BASKETS: '2',
    NAPM_UNALLOCATED_BUFFER_USDT: '5',
    NAPM_MARK_MAX_AGE_MS: '60000',
    NAPM_TIERS_MAX_AGE_MS: '120000',
    NAPM_EXECUTOR_MAX_ATTEMPTS: '5',
    NAPM_ADVISORY: 'off',
  });
  assert.equal(cfg.budget.strategyAccountInr, 20_000);
  assert.ok(Math.abs(cfg.budget.inrPerUsdt - 84.5) < 1e-9);
  assert.equal(cfg.budget.maxConcurrentBaskets, 2);
  assert.equal(cfg.budget.unallocatedBufferUsdt, 5);
  assert.equal(cfg.markMaxAgeMs, 60_000);
  assert.equal(cfg.tiersMaxAgeMs, 120_000);
  assert.equal(cfg.executorMaxAttempts, 5);
  assert.equal(cfg.advisoryEnabled, false);
});

test('unparseable values fall back to the default instead of aborting the session', () => {
  const bad = napmConfigFromEnv({
    NAPM_STRATEGY_ACCOUNT_INR: 'ten thousand',
    NAPM_INR_PER_USDT: '-3',
    NAPM_MARK_MAX_AGE_MS: 'soon',
    NAPM_UNALLOCATED_BUFFER_USDT: 'not-a-number',
  });
  assert.equal(bad.budget.strategyAccountInr, 10_000);
  assert.equal(bad.budget.inrPerUsdt, 83);
  assert.equal(bad.markMaxAgeMs, 30_000);
  assert.equal(bad.budget.unallocatedBufferUsdt, 0);
});
