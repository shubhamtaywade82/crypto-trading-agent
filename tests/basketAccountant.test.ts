import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addOnsUsed, baseQty, computeBasket, matchFifo, maxLossAtBoundary, peakCapitalCommitted,
  type BasketLedger, type MarginAdjustment,
} from '../src/position/napm/BasketAccountant.js';
import type { CostRates } from '../src/risk/rrProfile.js';

const ZERO: CostRates = { feeRate: 0, slippageRate: 0 };
const COSTS: CostRates = { feeRate: 0.001, slippageRate: 0 };

const ledgerOf = (over: Partial<BasketLedger>): BasketLedger => ({
  symbol: 'SOLUSDT', side: 'LONG', openedAt: 0,
  fills: [], reductions: [], marginAdjustments: [], funding: [], ...over,
});

test('averaging down improves the average entry but never hides the existing loss', () => {
  const ledger = ledgerOf({
    fills: [
      { qty: 1, price: 100, fee: 0, at: 1, slot: 0 },
      { qty: 1, price: 90, fee: 0, at: 2, slot: 1 },
    ],
  });
  const b = computeBasket(ledger, 90, ZERO);
  assert.ok(Math.abs(b.averageEntry - 95) < 1e-9); // (100 + 90) / 2
  // the design's example: the original lot is -10, the add-on is 0, the combined PnL is still -10
  assert.ok(Math.abs(b.unrealizedPnl - (-10)) < 1e-9);
  assert.ok(Math.abs(b.openNotional - 190) < 1e-9);
});

test('FIFO reductions book realized PnL against the oldest fill and keep the later lot open', () => {
  const ledger = ledgerOf({
    fills: [
      { qty: 1, price: 100, fee: 0, at: 1, slot: 0 },
      { qty: 1, price: 90, fee: 0, at: 2, slot: 1 },
    ],
    reductions: [{ qty: 1, price: 110, fee: 0, at: 3, reason: 'TP1' }],
  });
  const b = computeBasket(ledger, 95, ZERO);
  assert.ok(Math.abs(b.realizedPnl - 10) < 1e-9); // (110 - 100) * 1, the add-on lot was not touched
  assert.equal(b.openQty, 1);
  assert.ok(Math.abs(b.averageEntry - 90) < 1e-9); // the later fill is the open one
  assert.ok(Math.abs(b.unrealizedPnl - 5) < 1e-9); // (95 - 90) * 1
});

test('a reduction split across two fills books each matched lot at its own entry', () => {
  const ledger = ledgerOf({
    fills: [
      { qty: 1, price: 100, fee: 0, at: 1, slot: 0 },
      { qty: 1, price: 90, fee: 0, at: 2, slot: 1 },
    ],
    reductions: [{ qty: 1.5, price: 96, fee: 0, at: 3, reason: 'TP2' }],
  });
  const b = computeBasket(ledger, 96, ZERO);
  // matched 1 @ 100 -> -4 and 0.5 @ 90 -> +3, realized = -1
  assert.ok(Math.abs(b.realizedPnl - (-1)) < 1e-9);
  assert.equal(b.openQty, 0.5);
  assert.ok(Math.abs(b.unrealizedPnl - 3) < 1e-9); // (96 - 90) * 0.5
});

test('short baskets mirror every PnL sign', () => {
  const ledger = ledgerOf({
    side: 'SHORT',
    fills: [
      { qty: 1, price: 100, fee: 0, at: 1, slot: 0 },
      { qty: 1, price: 110, fee: 0, at: 2, slot: 1 },
    ],
    reductions: [{ qty: 1, price: 90, fee: 0, at: 3, reason: 'TP1' }],
  });
  const b = computeBasket(ledger, 95, ZERO);
  assert.ok(Math.abs(b.realizedPnl - 10) < 1e-9); // (100 - 90) * 1 closed short
  assert.ok(Math.abs(b.averageEntry - 110) < 1e-9); // the reduction consumed the 100-lot; only the 110 add-on stays open
  assert.ok(Math.abs(b.unrealizedPnl - 15) < 1e-9); // (110 - 95) * 1 still open
});

test('net PnL counts funding once and subtracts both fee legs and the estimated close', () => {
  const ledger = ledgerOf({
    fills: [{ qty: 2, price: 100, fee: 0.1, at: 1, slot: 0 }],
    funding: [{ amount: -0.05, at: 2 }, { amount: -0.05, at: 3 }],
  });
  const b = computeBasket(ledger, 105, COSTS);
  assert.ok(Math.abs(b.unrealizedPnl - 10) < 1e-9); // 2 * (105 - 100)
  assert.ok(Math.abs(b.estimatedClosingCost - 0.21) < 1e-9); // 2 * 105 * 0.001
  // 10 - entryFees 0.1 - funding 0.1 - close 0.21
  assert.ok(Math.abs(b.netPnl - (10 - 0.1 - 0.1 - 0.21)) < 1e-9);
});

test('peak capital committed is a high-water mark that withdrawals never reduce', () => {
  const adjustments: MarginAdjustment[] = [
    { amount: 1000, at: 1, reason: 'INITIAL' },
    { amount: -400, at: 2, reason: 'WITHDRAW' },
    { amount: 600, at: 3, reason: 'DEFENSE' },
  ];
  assert.equal(peakCapitalCommitted(adjustments), 1200); // 1000 -> 600 -> 1200, peak 1200
  assert.equal(peakCapitalCommitted([]), 0);
  const b = computeBasket(ledgerOf({
    fills: [{ qty: 1, price: 100, fee: 0, at: 1, slot: 0 }],
    marginAdjustments: adjustments,
  }), 100, ZERO);
  assert.ok(Math.abs(b.collateralCommitted - 1200) < 1e-9); // net collateral: 1000 - 400 + 600
  assert.ok(Math.abs(b.peakCapitalCommitted - 1200) < 1e-9);
});

test('net ROI is measured against peak capital committed, not the original margin', () => {
  const ledger = ledgerOf({
    fills: [{ qty: 1, price: 100, fee: 0, at: 1, slot: 0 }],
    marginAdjustments: [
      { amount: 1000, at: 1, reason: 'INITIAL' },
      { amount: 500, at: 2, reason: 'DEFENSE' },
    ],
  });
  const b = computeBasket(ledger, 145, ZERO);
  assert.ok(Math.abs(b.netPnl - 45) < 1e-9);
  assert.ok(b.netRoiPct !== null && Math.abs(b.netRoiPct - 3) < 1e-9); // 45 / 1500, not 45 / 1000
  // before the collateral add, the same PnL would read as 4.5%: adding capital must not inflate ROI
  const earlier = computeBasket({ ...ledger, marginAdjustments: ledger.marginAdjustments.slice(0, 1) }, 145, ZERO);
  assert.ok(earlier.netRoiPct !== null && Math.abs(earlier.netRoiPct - 4.5) < 1e-9);
  // no capital committed yet: no ROI to report
  assert.equal(computeBasket(ledgerOf({ fills: [{ qty: 1, price: 100, fee: 0, at: 1, slot: 0 }] }), 145, ZERO).netRoiPct, null);
});

test('break-even price sits above entry for a long with costs and below entry for a short', () => {
  const long = computeBasket(ledgerOf({ fills: [{ qty: 1, price: 100, fee: 0, at: 1, slot: 0 }] }), 100, COSTS);
  assert.ok(long.breakEvenPrice !== null);
  assert.ok(Math.abs(long.breakEvenPrice - 100 / 0.999) < 1e-9); // M * (1 - 0.001) = 100
  const short = computeBasket(ledgerOf({ side: 'SHORT', fills: [{ qty: 1, price: 100, fee: 0, at: 1, slot: 0 }] }), 100, COSTS);
  assert.ok(short.breakEvenPrice !== null);
  assert.ok(Math.abs(short.breakEvenPrice - 100 / 1.001) < 1e-9); // M * (1 + 0.001) = 100
});

test('realized profit, funding and fees pull the break-even toward the current price', () => {
  const ledger = ledgerOf({
    fills: [{ qty: 2, price: 100, fee: 0.2, at: 1, slot: 0 }],
    reductions: [{ qty: 1, price: 110, fee: 0.1, at: 2, reason: 'TP1' }],
    funding: [{ amount: 0.05, at: 3 }],
  });
  const b = computeBasket(ledger, 105, ZERO);
  // net(M) = 10 + (M - 100) + 0.05 - 0.3 = 0  =>  M = 90.25
  assert.ok(b.breakEvenPrice !== null);
  assert.ok(Math.abs(b.breakEvenPrice - 90.25) < 1e-9);
});

test('max loss at the emergency boundary prices the whole basket including every cost', () => {
  const ledger = ledgerOf({
    fills: [{ qty: 2, price: 100, fee: 0.2, at: 1, slot: 0 }],
    funding: [{ amount: -0.1, at: 2 }],
  });
  const loss = maxLossAtBoundary(ledger, 95, COSTS);
  // open loss 2 * (100 - 95) = 10, plus funding 0.1, fees 0.2, close 2 * 95 * 0.001 = 0.19
  assert.ok(Math.abs(loss - (10 + 0.1 + 0.2 + 0.19)) < 1e-9);
  // a profitable boundary reports zero planned loss, never a negative one
  assert.equal(maxLossAtBoundary(ledger, 130, ZERO), 0);
});

test('a fully reduced basket is flat and reductions beyond the fills are surfaced, not booked', () => {
  const ledger = ledgerOf({
    fills: [{ qty: 1, price: 100, fee: 0, at: 1, slot: 0 }],
    reductions: [{ qty: 1.5, price: 90, fee: 0, at: 2, reason: 'EMERGENCY_EXIT' }],
  });
  const b = computeBasket(ledger, 90, ZERO);
  assert.equal(b.openQty, 0);
  assert.equal(b.breakEvenPrice, null);
  assert.equal(b.estimatedClosingCost, 0);
  assert.equal(b.unrealizedPnl, 0);
  assert.ok(Math.abs(b.realizedPnl - (-10)) < 1e-9); // only the 1 that existed was booked
  assert.ok(Math.abs(b.excessReductionQty - 0.5) < 1e-9); // the phantom 0.5 is surfaced
  assert.deepEqual(matchFifo('LONG', [], []), { openLots: [], realizedPnl: 0, excessReductionQty: 0 });
});

test('base quantity and add-on slots come from the slot-zero fills', () => {
  const ledger = ledgerOf({
    fills: [
      { qty: 2, price: 100, fee: 0, at: 1, slot: 0 },
      { qty: 1, price: 100, fee: 0, at: 2, slot: 0 },
      { qty: 0.5, price: 90, fee: 0, at: 3, slot: 1 },
      { qty: 0.25, price: 88, fee: 0, at: 4, slot: 2 },
    ],
  });
  assert.ok(Math.abs(baseQty(ledger) - 3) < 1e-9); // 2 + 1 at slot 0
  assert.equal(addOnsUsed(ledger), 2); // slots 1 and 2 consumed
  assert.equal(addOnsUsed(ledgerOf({ fills: [{ qty: 1, price: 100, fee: 0, at: 1, slot: 0 }] })), 0);
});

test('implied leverage is open notional over committed collateral', () => {
  const funded = ledgerOf({
    fills: [{ qty: 1, price: 100, fee: 0, at: 1, slot: 0 }],
    marginAdjustments: [{ amount: 50, at: 1, reason: 'INITIAL' }],
  });
  const b = computeBasket(funded, 100, ZERO);
  assert.ok(b.impliedLeverage !== null && Math.abs(b.impliedLeverage - 2) < 1e-9);
  const unfunded = ledgerOf({ fills: [{ qty: 1, price: 100, fee: 0, at: 1, slot: 0 }] });
  assert.equal(computeBasket(unfunded, 100, ZERO).impliedLeverage, null);
});
