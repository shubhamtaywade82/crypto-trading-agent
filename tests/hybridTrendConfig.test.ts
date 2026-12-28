import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentId } from '../src/types.js';
import {
  DEFAULT_HYBRID_TREND_CONFIG,
  orderSymbolsByPriority,
  parseHybridTrendConfig,
} from '../src/strategy/hybrid-trend/HybridTrendConfig.js';

describe('HybridTrendConfig', () => {
  it('should expose HYBRID-TREND as a valid AgentId and default to ETHUSDT/SOLUSDT priority', () => {
    const id: AgentId = 'HYBRID-TREND';
    assert.equal(id, 'HYBRID-TREND');
    assert.deepEqual(DEFAULT_HYBRID_TREND_CONFIG.prioritySymbols, ['ETHUSDT', 'SOLUSDT']);
    assert.equal(DEFAULT_HYBRID_TREND_CONFIG.maxLeverage, 5);
    assert.equal(DEFAULT_HYBRID_TREND_CONFIG.marginMode, 'ISOLATED');
    assert.equal(DEFAULT_HYBRID_TREND_CONFIG.maxAdditions, 2);
    assert.equal(DEFAULT_HYBRID_TREND_CONFIG.targetNetReturnPct, 10);
    assert.equal(DEFAULT_HYBRID_TREND_CONFIG.partialClosePct, 80);
    assert.equal(DEFAULT_HYBRID_TREND_CONFIG.runnerPct, 20);
  });

  it('should accept any valid multi-symbol USD-M universe beyond ETHUSDT and SOLUSDT', () => {
    const cfg = parseHybridTrendConfig({
      symbols: ['BTCUSDT', 'AVAXUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT'],
      prioritySymbols: ['ETHUSDT', 'SOLUSDT'],
      maxLeverage: 5,
      marginMode: 'ISOLATED',
    });
    assert.deepEqual(cfg.symbols, ['BTCUSDT', 'AVAXUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT']);
    assert.deepEqual(cfg.prioritySymbols, ['ETHUSDT', 'SOLUSDT']);
  });

  it('should order priority symbols first and deduplicate case-insensitively', () => {
    const ordered = orderSymbolsByPriority(
      ['BTCUSDT', 'avaxusdt', 'SOLUSDT', 'ETHUSDT', 'btcusdt'],
      ['ETHUSDT', 'SOLUSDT'],
    );
    assert.deepEqual(ordered, ['ETHUSDT', 'SOLUSDT', 'BTCUSDT', 'AVAXUSDT']);
  });

  it('should omit priority symbols that are not present in the configured universe', () => {
    const ordered = orderSymbolsByPriority(['BTCUSDT', 'SOLUSDT', 'AVAXUSDT'], ['ETHUSDT', 'SOLUSDT']);
    assert.deepEqual(ordered, ['SOLUSDT', 'BTCUSDT', 'AVAXUSDT']);
  });

  it('should reject invalid leverage, cross margin, excessive additions, and empty universe', () => {
    assert.throws(() => parseHybridTrendConfig({ symbols: [] }));
    assert.throws(() => parseHybridTrendConfig({ symbols: ['ETHUSDT'], maxLeverage: 6 }));
    assert.throws(() => parseHybridTrendConfig({ symbols: ['ETHUSDT'], marginMode: 'CROSS' }));
    assert.throws(() => parseHybridTrendConfig({ symbols: ['ETHUSDT'], maxAdditions: 3 }));
  });

  it('should reject invalid regime threshold ordering and partial/runner split not summing to 100', () => {
    assert.throws(() => parseHybridTrendConfig({
      symbols: ['ETHUSDT'],
      regime: { entryThreshold: 70, directionalThreshold: 65, remainThreshold: 75, exitThreshold: 60, confirmationCandles: 2 },
    }));
    assert.throws(() => parseHybridTrendConfig({
      symbols: ['ETHUSDT'],
      regime: { entryThreshold: 75, directionalThreshold: 65, remainThreshold: 60, exitThreshold: 60, confirmationCandles: 2 },
    }));
    assert.throws(() => parseHybridTrendConfig({
      symbols: ['ETHUSDT'],
      partialClosePct: 70,
      runnerPct: 20,
    }));
  });
});
