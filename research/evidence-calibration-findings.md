# Evidence-Score Calibration Findings

**Date:** 2026-12-23
**Data:** 151 completed trades from `data/decisions.jsonl`
**Tool:** `scripts/evidence-calibration.ts`

## Summary

The evidence score (0-100) used by `CandidateScorer` and `SignalFusion` is **not monotonically related to expectancy**. The score is currently used as a gate (min 50 in fusion) and as a size multiplier (×0.5 below 65, ×0.75 below 75), but it does not reliably predict which trades will be profitable.

## Evidence-Score Buckets

| Bucket | Trades | Win% | Avg R | Net PnL | Expect/$ |
|--------|--------|------|-------|---------|----------|
| 0-49   | 44     | 47.7 | -0.149 | -$809.98 | -$18.41 |
| 50-64  | 44     | 54.5 | -0.117 | +$640.40 | +$14.55 |
| 65-74  | 46     | 43.5 | -0.242 | -$1101.58 | -$23.95 |
| 75-84  | 12     | 50.0 | -0.147 | -$293.27 | -$24.44 |
| 85-100 | 5      | 40.0 | -0.362 | +$152.69 | +$30.54 |

**Monotonicity violations:**
- 65-74 (-$23.95) < 50-64 (+$14.55)
- 75-84 (-$24.44) < 65-74 (-$23.95)

The mid-range scores (65-84) are the **worst** performers, while low-mid (50-64) and high (85-100) are better. This suggests the scoring weights are misaligned with actual profitability.

## Factor-Level Analysis

| Factor | Best Score | Avg R at Best | Worst Score | Avg R at Worst | Insight |
|--------|-----------|---------------|-------------|----------------|---------|
| REGIME | 20 (trend-aligned) | +0.030 | 0 (non-aligned) | -0.213 | Trend alignment helps slightly |
| STRUCTURE | 20 (HTF+LTF+break) | +0.520 | 10 (partial) | -0.308 | **Best predictor** — but only 7 samples |
| LIQUIDITY | 20 (always) | -0.186 | — | — | No variation; can't assess |
| LOCATION | 3 (outside preferred) | +0.164 | 15 (in preferred) | -0.319 | **INVERTED** — preferred location is worse |
| DERIVATIVES | 6 (stronger) | -0.097 | 2 (weaker) | -0.329 | Higher is slightly better |

## Key Insights

1. **LOCATION is inverted**: Being in the "preferred" HTF location (discount for longs, premium for shorts) produces *worse* trades (-$31.9R vs +$16.4R per 100 trades). This may be because:
   - Price has already moved significantly toward the zone, reducing reward
   - "Preferred location" is a lagging indicator, not a leading one
   - Or the sample is small and this is noise

2. **STRUCTURE score 20** (HTF trend + LTF structure + break confirmation) is the best predictor (+0.520 avg R, 71% win rate), but with only 7 samples, this is not statistically significant.

3. **The evidence gate (min 50 in fusion)** is letting through bad entries at 65-84 while blocking potentially good ones at 0-49. The gate threshold should be reconsidered.

4. **The size multiplier** (×0.5 below 65, ×0.75 below 75) is penalizing the best bucket (50-64 gets ×0.75) while rewarding the worst (65-74 gets ×1.0).

## Recommendations

1. **Do NOT recalibrate weights yet** — 151 trades is insufficient for reliable weight adjustment. Overfitting to this sample would make things worse.

2. **Collect more data** — run the bot for 30+ more days with the current scoring to build a larger sample (target: 500+ trades).

3. **Consider replacing the score gate** with a per-regime/per-strategy expectancy lookup from the journal, rather than using the composite score as a gate. The journal already links decisions to outcomes.

4. **Investigate the LOCATION inversion** — this is the most surprising finding. Check whether "discount for longs" entries are chasing a move that has already happened, rather than anticipating one.

5. **Investigate STRUCTURE score 20** — if the 7 samples hold up with more data, the structure alignment (HTF + LTF + break) may be the real edge, and the other factors (regime, location, derivatives) may be adding noise.

## Tools

- `scripts/evidence-calibration.ts` — run periodically to check calibration as more data accumulates
- `scripts/analyze-expectancy.ts` — per-strategy/symbol/regime/evidence-bucket expectancy
- `scripts/walk-forward.ts` — chronological fold stability
- `scripts/cost-curve.ts` — execution-cost robustness
