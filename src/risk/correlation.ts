/**
 * Realized correlation between symbols from recent price returns.
 *
 * The cluster-based exposure cap (`clusterOf`) treats BTC, ETH, SOL and XRP as
 * independent buckets, which understates concentration risk when majors move
 * together. This module computes Pearson correlations from closed-candle
 * returns so the risk gate can reject an entry that would stack correlated
 * exposure beyond the configured threshold.
 */

const MIN_RETURNS = 20;
const MAX_RETURNS = 96;

/** Computes log returns from an array of close prices. */
export function logReturns(closes: readonly number[]): number[] {
  const returns: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    const prev = closes[i - 1];
    if (prev <= 0) continue;
    returns.push(Math.log(closes[i] / prev));
  }
  return returns;
}

/** Pearson correlation coefficient between two return series. Returns 0 when
 *  there is not enough data or the variance is zero (no correlation signal). */
export function pearsonCorrelation(x: readonly number[], y: readonly number[]): number {
  const n = Math.min(x.length, y.length);
  if (n < MIN_RETURNS) return 0;

  const xs = x.slice(-n);
  const ys = y.slice(-n);

  let sumX = 0, sumY = 0;
  for (let i = 0; i < n; i++) { sumX += xs[i]; sumY += ys[i]; }
  const meanX = sumX / n;
  const meanY = sumY / n;

  let num = 0, denX = 0, denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const denom = Math.sqrt(denX * denY);
  return denom === 0 ? 0 : num / denom;
}

/**
 * Average absolute correlation between a candidate symbol and all symbols
 * that currently have open positions. Returns 0 when there are no positions
 * or not enough price history.
 */
export function averageCorrelationWithPositions(
  candidate: string,
  positionSymbols: readonly string[],
  candles: Record<string, readonly { close: number }[]>,
): number {
  if (positionSymbols.length === 0) return 0;

  const candidateCloses = candles[candidate]?.map((c) => c.close) ?? [];
  if (candidateCloses.length < MIN_RETURNS + 1) return 0;
  const candidateReturns = logReturns(candidateCloses);

  let total = 0;
  let count = 0;
  for (const sym of positionSymbols) {
    if (sym === candidate) continue;
    const posCloses = candles[sym]?.map((c) => c.close) ?? [];
    if (posCloses.length < MIN_RETURNS + 1) continue;
    const posReturns = logReturns(posCloses);
    const corr = pearsonCorrelation(candidateReturns, posReturns);
    total += Math.abs(corr);
    count++;
  }

  return count === 0 ? 0 : total / count;
}
