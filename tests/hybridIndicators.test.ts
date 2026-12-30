import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Candle } from '../src/types.js';
import { atrRatio, choppinessIndex, superTrend } from '../src/binance/indicators.js';

function makeCandles(rows: Array<[number, number, number, number]>): Candle[] {
  return rows.map(([open, high, low, close], i) => ({
    openTime: 1_700_000_000_000 + i * 3_600_000,
    open, high, low, close, volume: 100,
  }));
}

describe('hybridIndicators', () => {
  it('should compute bounded choppinessIndex and return null on insufficient or flat history', () => {
    const flat = makeCandles(Array.from({ length: 20 }, () => [100, 100, 100, 100]));
    assert.equal(choppinessIndex(flat, 14), null);
    assert.equal(choppinessIndex(flat.slice(0, 10), 14), null);

    // Smooth monotonic uptrend should have low choppiness (closer to 0 than choppy range)
    const trending = makeCandles(Array.from({ length: 25 }, (_, i) => [100 + i * 2, 102 + i * 2, 100 + i * 2, 102 + i * 2]));
    const choppy = makeCandles(Array.from({ length: 25 }, (_, i) => i % 2 === 0 ? [100, 110, 99, 109] : [109, 111, 100, 101]));
    const trendChop = choppinessIndex(trending, 14);
    const rangeChop = choppinessIndex(choppy, 14);
    assert.ok(trendChop !== null && trendChop >= 0 && trendChop <= 100);
    assert.ok(rangeChop !== null && rangeChop >= 0 && rangeChop <= 100);
    assert.ok(trendChop! < rangeChop!, `expected trend chop (${trendChop}) < range chop (${rangeChop})`);
  });

  it('should compute atrRatio against baseline mean and return null when history is short or zero', () => {
    assert.equal(atrRatio([1, 2, 3], 5), null);
    assert.equal(atrRatio(Array.from({ length: 10 }, () => 0), 10), null);
    const series = [...Array.from({ length: 9 }, () => 2), 4];
    // Mean of last 10 = (18 + 4) / 10 = 2.2 -> ratio = 4 / 2.2
    const ratio = atrRatio(series, 10);
    assert.ok(ratio !== null);
    assert.ok(Math.abs(ratio! - 4 / 2.2) < 1e-9);
    // NaN entries are ignored before checking baselinePeriod count
    assert.equal(atrRatio([NaN, NaN, ...series], 10), ratio);
  });

  it('should compute standard superTrend direction for clear uptrend and downtrend', () => {
    assert.equal(superTrend(makeCandles([[100, 101, 99, 100]]), 10, 3), null);

    const upCandles = makeCandles(Array.from({ length: 40 }, (_, i) => {
      const base = 100 + i * 3;
      return [base, base + 2, base - 1, base + 1.5];
    }));
    const up = superTrend(upCandles, 10, 2);
    assert.ok(up !== null);
    assert.equal(up!.direction, 'BULLISH');
    assert.ok(up!.line < upCandles.at(-1)!.close);

    const downCandles = makeCandles(Array.from({ length: 40 }, (_, i) => {
      const base = 300 - i * 3;
      return [base, base + 1, base - 2, base - 1.5];
    }));
    const down = superTrend(downCandles, 10, 2);
    assert.ok(down !== null);
    assert.equal(down!.direction, 'BEARISH');
    assert.ok(down!.line > downCandles.at(-1)!.close);
  });
});
