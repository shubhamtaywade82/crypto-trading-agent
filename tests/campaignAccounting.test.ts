import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { dec } from '../src/risk/primitives.js';
import {
  applyFill,
  applyFunding,
  computeMilestoneTargetPrice,
  computeNetPnl,
  computePartialCloseQty,
  createEmptyCampaign,
  reconstructCampaign,
} from '../src/position/CampaignAccounting.js';
import type { CampaignFill, CampaignFundingEvent } from '../src/strategy/hybrid-trend/types.js';

const baseLong = () => createEmptyCampaign({
  campaignId: 'camp-eth-1',
  symbol: 'ETHUSDT',
  direction: 'LONG',
  additionPolicy: 'HYBRID_SELECTED',
  allocatedCapital: '1000',
  leverage: 5,
  createdAt: 1000,
});

const baseShort = () => createEmptyCampaign({
  campaignId: 'camp-sol-1',
  symbol: 'SOLUSDT',
  direction: 'SHORT',
  additionPolicy: 'AVERAGING_ONLY',
  allocatedCapital: '1000',
  leverage: 5,
  createdAt: 1000,
});

describe('CampaignAccounting', () => {
  it('should compute exact Decimal weighted average entry across multiple fills and partial fills', () => {
    const fills: CampaignFill[] = [
      { fillId: 'f1', kind: 'ENTRY', side: 'LONG', price: '3000', qty: '0.10', fee: '0.12', timestamp: 1001 },
      { fillId: 'f2', kind: 'ADDITION', side: 'LONG', price: '2950', qty: '0.05', fee: '0.06', timestamp: 1002 },
      { fillId: 'f3', kind: 'ADDITION', side: 'LONG', price: '3050', qty: '0.05', fee: '0.06', timestamp: 1003 },
    ];
    let camp = baseLong();
    for (const fill of fills) camp = applyFill(camp, fill);

    assert.equal(dec(camp.weightedAverageEntry).toString(), '3000');
    assert.equal(dec(camp.totalQty).toString(), '0.2');
    assert.equal(dec(camp.remainingQty).toString(), '0.2');
    assert.equal(dec(camp.totalFees).toString(), '0.24');

    // Floating-point classic trap: 0.1 + 0.2 should be exact 0.3
    let fpCamp = createEmptyCampaign({
      campaignId: 'camp-fp', symbol: 'ETHUSDT', direction: 'LONG',
      additionPolicy: 'AVERAGING_ONLY', allocatedCapital: '500', leverage: 5, createdAt: 1000,
    });
    fpCamp = applyFill(fpCamp, { fillId: 'a1', kind: 'ENTRY', side: 'LONG', price: '100', qty: '0.1', fee: '0.01', timestamp: 1001 });
    fpCamp = applyFill(fpCamp, { fillId: 'a2', kind: 'ADDITION', side: 'LONG', price: '200', qty: '0.2', fee: '0.02', timestamp: 1002 });
    assert.equal(dec(fpCamp.remainingQty).toString(), '0.3');
    assert.equal(dec(fpCamp.totalFees).toString(), '0.03');
  });

  it('should ignore duplicate fillId and fundingId events without double counting', () => {
    const entry: CampaignFill = { fillId: 'f1', kind: 'ENTRY', side: 'LONG', price: '3000', qty: '1', fee: '1.2', timestamp: 1001 };
    const funding: CampaignFundingEvent = { fundingId: 'fund-1', amount: '-0.5', timestamp: 2000 };

    let camp = baseLong();
    camp = applyFill(camp, entry);
    camp = applyFill(camp, entry);
    camp = applyFunding(camp, funding);
    camp = applyFunding(camp, funding);

    assert.equal(camp.fills.length, 1);
    assert.equal(camp.fundingEvents.length, 1);
    assert.equal(dec(camp.totalQty).toString(), '1');
    assert.equal(dec(camp.totalFees).toString(), '1.2');
    assert.equal(dec(camp.totalFunding).toString(), '-0.5');
  });

  it('should compute accurate LONG and SHORT net PnL including realized legs, fees, and funding', () => {
    // LONG: buy 2 @ 3000 (fee 2.4), partial exit 1 @ 3050 (fee 1.22), funding -0.8, mark 3100
    let longCamp = baseLong();
    longCamp = applyFill(longCamp, { fillId: 'l1', kind: 'ENTRY', side: 'LONG', price: '3000', qty: '2', fee: '2.4', timestamp: 1001 });
    longCamp = applyFill(longCamp, { fillId: 'l2', kind: 'PARTIAL_EXIT', side: 'SHORT', price: '3050', qty: '1', fee: '1.22', timestamp: 1002 });
    longCamp = applyFunding(longCamp, { fundingId: 'lf1', amount: '-0.8', timestamp: 1003 });
    // Realized gross = 50, unrealized = 100, fees = 3.62, funding = -0.8 -> net = 145.58
    assert.equal(computeNetPnl(longCamp, '3100').toString(), '145.58');
    assert.equal(dec(longCamp.realizedQty).toString(), '1');
    assert.equal(dec(longCamp.remainingQty).toString(), '1');

    // SHORT: sell 10 @ 200 (fee 0.8), funding +1.5 received, mark 190
    let shortCamp = baseShort();
    shortCamp = applyFill(shortCamp, { fillId: 's1', kind: 'ENTRY', side: 'SHORT', price: '200', qty: '10', fee: '0.8', timestamp: 1001 });
    shortCamp = applyFunding(shortCamp, { fundingId: 'sf1', amount: '1.5', timestamp: 1002 });
    // Gross = 100, fees = 0.8, funding = +1.5 -> net = 100.7
    assert.equal(computeNetPnl(shortCamp, '190').toString(), '100.7');
  });

  it('should solve dynamic 10% milestone target price for LONG and SHORT after fees, funding, and estimated costs', () => {
    let longCamp = baseLong(); // allocatedCapital = 1000 -> target net = 100
    longCamp = applyFill(longCamp, { fillId: 'l1', kind: 'ENTRY', side: 'LONG', price: '2000', qty: '2.5', fee: '2', timestamp: 1001 });
    longCamp = applyFunding(longCamp, { fundingId: 'lf1', amount: '-1', timestamp: 1002 });
    const longTp = computeMilestoneTargetPrice(longCamp, 10, '2');
    assert.ok(longTp !== null);
    const longNetAtTp = computeNetPnl(longCamp, longTp).minus(2);
    assert.ok(longNetAtTp.minus(100).abs().lt('1e-8'));

    let shortCamp = baseShort(); // allocatedCapital = 1000 -> target net = 100
    shortCamp = applyFill(shortCamp, { fillId: 's1', kind: 'ENTRY', side: 'SHORT', price: '200', qty: '25', fee: '2', timestamp: 1001 });
    shortCamp = applyFunding(shortCamp, { fundingId: 'sf1', amount: '0.5', timestamp: 1002 });
    const shortTp = computeMilestoneTargetPrice(shortCamp, 10, '1.5');
    assert.ok(shortTp !== null);
    assert.ok(shortTp.lt(200));
    const shortNetAtTp = computeNetPnl(shortCamp, shortTp).minus('1.5');
    assert.ok(shortNetAtTp.minus(100).abs().lt('1e-8'));
  });

  it('should return null target price when remaining quantity is zero and reject over-closing', () => {
    const empty = baseLong();
    assert.equal(computeMilestoneTargetPrice(empty, 10), null);
    const entered = applyFill(empty, { fillId: 'e1', kind: 'ENTRY', side: 'LONG', price: '2000', qty: '1', fee: '0.8', timestamp: 1001 });
    assert.throws(() => applyFill(entered, { fillId: 'x1', kind: 'EXIT', side: 'SHORT', price: '2100', qty: '1.5', fee: '1', timestamp: 1002 }));
  });

  it('should enforce step size, minQty, minNotional, and runner remainder on partial closes', () => {
    const lot = { step: 0.01, minQty: 0.01, minNotional: 20 };
    const closeQty = computePartialCloseQty({ remainingQty: '0.256', closePct: 80, markPrice: '2000', lot });
    assert.equal(closeQty?.toString(), '0.2');

    // Too small to meet minNotional
    assert.equal(computePartialCloseQty({ remainingQty: '0.02', closePct: 80, markPrice: '500', lot }), null);
    // Remainder falls below minQty
    assert.equal(computePartialCloseQty({ remainingQty: '0.015', closePct: 80, markPrice: '3000', lot }), null);
  });

  it('should deterministically reconstruct identical campaign state across duplicate out-of-order events', () => {
    const fills: CampaignFill[] = [
      { fillId: 'f2', kind: 'ADDITION', side: 'LONG', price: '2950', qty: '0.5', fee: '0.6', timestamp: 1002 },
      { fillId: 'f1', kind: 'ENTRY', side: 'LONG', price: '3000', qty: '1.0', fee: '1.2', timestamp: 1001 },
      { fillId: 'f1', kind: 'ENTRY', side: 'LONG', price: '3000', qty: '1.0', fee: '1.2', timestamp: 1001 },
      { fillId: 'f3', kind: 'PARTIAL_EXIT', side: 'SHORT', price: '3100', qty: '0.5', fee: '0.62', timestamp: 1003 },
    ];
    const funding: CampaignFundingEvent[] = [
      { fundingId: 'u1', amount: '-0.3', timestamp: 1004 },
      { fundingId: 'u1', amount: '-0.3', timestamp: 1004 },
    ];

    const reconstructed = reconstructCampaign(baseLong(), fills, funding);
    let sequential = baseLong();
    sequential = applyFill(sequential, fills[1]!);
    sequential = applyFill(sequential, fills[0]!);
    sequential = applyFill(sequential, fills[3]!);
    sequential = applyFunding(sequential, funding[0]!);

    assert.equal(reconstructed.weightedAverageEntry, sequential.weightedAverageEntry);
    assert.equal(reconstructed.totalQty, sequential.totalQty);
    assert.equal(reconstructed.realizedQty, sequential.realizedQty);
    assert.equal(reconstructed.remainingQty, sequential.remainingQty);
    assert.equal(reconstructed.grossRealizedPnl, sequential.grossRealizedPnl);
    assert.equal(reconstructed.totalFees, sequential.totalFees);
    assert.equal(reconstructed.totalFunding, sequential.totalFunding);
    assert.equal(reconstructed.fills.length, 3);
    assert.equal(reconstructed.fundingEvents.length, 1);
  });
});
