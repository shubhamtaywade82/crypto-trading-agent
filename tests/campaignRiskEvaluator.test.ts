import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { BinanceService } from '../src/binance/client.js';
import type { MarketContext } from '../src/agents/BaseAgent.js';
import { RiskAgent } from '../src/agents/RiskAgent.js';
import { REPLAY_MAINTENANCE_TIERS } from '../src/risk/liquidation.js';
import { createEmptyCampaign, applyFill } from '../src/position/CampaignAccounting.js';
import {
  classifyLiquidationTier,
  evaluateCampaignRisk,
  liquidationDistancePct,
} from '../src/risk/CampaignRiskEvaluator.js';

function makeCampaign(allocatedCapital = '2000') {
  return createEmptyCampaign({
    campaignId: 'c-eth-1', symbol: 'ETHUSDT', direction: 'LONG', additionPolicy: 'HYBRID_SELECTED',
    allocatedCapital, leverage: 5, createdAt: 1000,
  });
}

function makeCtx(overrides: Partial<MarketContext> = {}): MarketContext {
  return {
    candles: { ETHUSDT: [{ close: 3000 }], SOLUSDT: [{ close: 150 }] },
    funding: { ETHUSDT: 0.0001 }, marks: { ETHUSDT: 3000 }, spot: {}, equity: 10_000,
    positions: [],
    maintenance: { ETHUSDT: REPLAY_MAINTENANCE_TIERS },
    ...overrides,
  };
}

describe('CampaignRiskEvaluator & RiskAgent.gateCampaignAction', () => {
  it('should approve valid 5x isolated entry within 1% campaign and 1.5% portfolio risk caps', () => {
    const res = evaluateCampaignRisk({
      campaign: makeCampaign('2000'), action: 'ENTRY', equity: 10_000, markPrice: 3000,
      entryPrice: 3000, qty: 1, stopPrice: 2920, leverage: 5, marginType: 'ISOLATED',
      tiers: REPLAY_MAINTENANCE_TIERS, otherPortfolioRiskUsd: 50, estimatedExtraCostsUsd: 5,
    });
    // Risk = (3000 - 2920) * 1 + 5 = 85 <= 100 (1%); portfolio = 135 <= 150 (1.5%)
    assert.equal(res.approved, true);
    assert.equal(res.liqTier, 'NORMAL');
    assert.equal(res.campaignRiskUsd, 85);
    assert.equal(res.portfolioRiskUsd, 135);
    assert.ok(res.liqPrice !== null && res.liqPrice < 2920);
  });

  it('should reject leverage > 5, cross margin, missing tiers, stale mark, and over-allocation', () => {
    const base = {
      campaign: makeCampaign('200'), action: 'ENTRY' as const, equity: 10_000, markPrice: 3000,
      entryPrice: 3000, qty: 1, stopPrice: 2920, leverage: 5, marginType: 'ISOLATED' as const,
      tiers: REPLAY_MAINTENANCE_TIERS, otherPortfolioRiskUsd: 0,
    };
    assert.ok(evaluateCampaignRisk({ ...base, leverage: 6 }).reasons.includes('LEVERAGE_EXCEEDS_MAX'));
    assert.ok(evaluateCampaignRisk({ ...base, marginType: 'CROSS' }).reasons.includes('MARGIN_NOT_ISOLATED'));
    assert.ok(evaluateCampaignRisk({ ...base, tiers: [] }).reasons.includes('MAINTENANCE_TIERS_MISSING'));
    assert.ok(evaluateCampaignRisk({ ...base, markPrice: null }).reasons.includes('MARK_PRICE_UNAVAILABLE'));
    // Margin required = 3000 / 5 = 600 > allocatedCapital 200
    assert.ok(evaluateCampaignRisk(base).reasons.includes('EXCEEDS_ALLOCATED_CAPITAL'));
  });

  it('should enforce aggregate 1% campaign risk and 1.5% portfolio risk across additions', () => {
    const entered = applyFill(makeCampaign('2000'), {
      fillId: 'e1', kind: 'ENTRY', side: 'LONG', price: '3000', qty: '1', fee: '1.2', timestamp: 1001,
    });
    const overCampaign = evaluateCampaignRisk({
      campaign: entered, action: 'ADDITION', equity: 10_000, markPrice: 2960,
      entryPrice: 2960, qty: 1, stopPrice: 2900, leverage: 5, marginType: 'ISOLATED',
      tiers: REPLAY_MAINTENANCE_TIERS, otherPortfolioRiskUsd: 0,
    });
    // Aggregate loss = (3000 - 2900)*1 + (2960 - 2900)*1 = 160 > 100 (1%)
    assert.equal(overCampaign.approved, false);
    assert.ok(overCampaign.reasons.includes('CAMPAIGN_RISK_EXCEEDED'));

    const overPortfolio = evaluateCampaignRisk({
      campaign: makeCampaign('2000'), action: 'ENTRY', equity: 10_000, markPrice: 3000,
      entryPrice: 3000, qty: 1, stopPrice: 2920, leverage: 5, marginType: 'ISOLATED',
      tiers: REPLAY_MAINTENANCE_TIERS, otherPortfolioRiskUsd: 80,
    });
    // 80 + 80 = 160 > 150 (1.5%)
    assert.equal(overPortfolio.approved, false);
    assert.ok(overPortfolio.reasons.includes('PORTFOLIO_RISK_EXCEEDED'));
  });

  it('should classify Mark Price liquidation tiers and block additions at <= 15% and flag emergency at <= 5%', () => {
    assert.ok(Math.abs(liquidationDistancePct('LONG', 3000, 2400)! - 20) < 1e-9);
    assert.ok(Math.abs(liquidationDistancePct('SHORT', 100, 112)! - 12) < 1e-9);
    assert.equal(classifyLiquidationTier(20), 'NORMAL');
    assert.equal(classifyLiquidationTier(12), 'WARNING');
    assert.equal(classifyLiquidationTier(8), 'CRITICAL');
    assert.equal(classifyLiquidationTier(4), 'EMERGENCY');

    const entered = applyFill(makeCampaign('5000'), {
      fillId: 'e1', kind: 'ENTRY', side: 'LONG', price: '3000', qty: '1', fee: '1.2', timestamp: 1001,
    });
    // Mark 2500 near 5x long liq ~2424 -> distance ~3.0% -> EMERGENCY, MUST NOT add
    const nearLiq = evaluateCampaignRisk({
      campaign: entered, action: 'ADDITION', equity: 50_000, markPrice: 2500,
      entryPrice: 2500, qty: 0.1, stopPrice: 2450, leverage: 5, marginType: 'ISOLATED',
      tiers: REPLAY_MAINTENANCE_TIERS, otherPortfolioRiskUsd: 0,
    });
    assert.equal(nearLiq.approved, false);
    assert.equal(nearLiq.liqTier, 'EMERGENCY');
    assert.ok(nearLiq.reasons.includes('LIQUIDATION_EMERGENCY'));
  });

  it('should preserve outer RiskAgent kill-switch and safety gates without applying the 0.7 correlation veto', () => {
    const haltedAgent = new RiskAgent({} as BinanceService, {
      killSwitch: { state: () => ({ halted: true, reason: 'manual halt', at: 1 }) },
    });
    const halted = haltedAgent.gateCampaignAction({
      campaign: makeCampaign('2000'), action: 'ENTRY', equity: 10_000, markPrice: 3000,
      entryPrice: 3000, qty: 1, stopPrice: 2920, leverage: 5, marginType: 'ISOLATED',
      tiers: REPLAY_MAINTENANCE_TIERS, otherPortfolioRiskUsd: 0,
    }, makeCtx());
    assert.equal(halted.approved, false);
    assert.ok(halted.reasons.some((r) => r.includes('KILL_SWITCH')));

    const safetyAgent = new RiskAgent({} as BinanceService);
    const unsafe = safetyAgent.gateCampaignAction({
      campaign: makeCampaign('2000'), action: 'ENTRY', equity: 10_000, markPrice: 3000,
      entryPrice: 3000, qty: 1, stopPrice: 2920, leverage: 5, marginType: 'ISOLATED',
      tiers: REPLAY_MAINTENANCE_TIERS, otherPortfolioRiskUsd: 0,
    }, makeCtx({ safety: { ETHUSDT: { level: 'HALT', reasons: ['stale mark'] } } }));
    assert.equal(unsafe.approved, false);
    assert.ok(unsafe.reasons.some((r) => r.includes('SAFETY_HALT')));
  });
});
