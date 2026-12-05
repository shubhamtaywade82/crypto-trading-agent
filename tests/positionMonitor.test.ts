import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BasketLedger } from '../src/position/napm/BasketAccountant.js';
import type { NapmPositionRiskView } from '../src/position/napm/BinancePositionGateway.js';
import { walletLiquidationPrice } from '../src/position/napm/LiquidationRiskEngine.js';
import {
  buildSnapshot, defensiveMandate, marginToRestoreDistance, reduceToRestoreDistance,
  type NapmMarketInput,
} from '../src/position/napm/PositionMonitor.js';
import type { MaintenanceTier } from '../src/risk/liquidation.js';
import type { CostRates } from '../src/risk/rrProfile.js';

const ZERO: CostRates = { feeRate: 0, slippageRate: 0 };
const tiers: MaintenanceTier[] = [{ notionalFloor: 0, notionalCap: Infinity, maintMarginRatio: 0.004, cumMaintenance: 0, maxLeverage: 125 }];

const ledger: BasketLedger = {
  symbol: 'SOLUSDT', side: 'LONG', openedAt: 1,
  fills: [{ qty: 1, price: 100, fee: 0, at: 1, slot: 0 }],
  reductions: [], marginAdjustments: [{ amount: 50, at: 1, reason: 'INITIAL' }], funding: [],
};

const venue = (over: Partial<NapmPositionRiskView> = {}): NapmPositionRiskView => ({
  symbol: 'SOLUSDT', side: 'LONG', qty: 1, entryPrice: 100, markPrice: 95, liquidationPrice: 90,
  isolatedWallet: 50, maintenanceMargin: 0.38, updateTime: 1000, ...over,
});

const market = (over: Partial<NapmMarketInput> = {}): NapmMarketInput => ({
  markPrice: 95, markAgeMs: 100, tiers, tiersStale: false, venue: venue(), ...over,
});

test('the snapshot joins ledger and venue: the band classifies from the exchange liquidation price', () => {
  const snap = buildSnapshot(ledger, market(), ZERO);
  assert.equal(snap.flat, false);
  assert.equal(snap.ledgerQty, 1);
  assert.equal(snap.venueQty, 1);
  assert.equal(snap.qtyDrift, 0);
  assert.equal(snap.exchangeLiquidationPrice, 90);
  assert.ok(Math.abs((snap.liqDistancePct ?? 0) - ((95 - 90) / 95) * 100) < 1e-9); // 5.26%
  assert.equal(snap.band, 'CRITICAL');
  assert.equal(snap.mandate.kind, 'EMERGENCY_REDUCE');
  assert.deepEqual(snap.alerts, []);
  assert.equal(snap.needsReconciliation, false);
  // maintenance follows the MARK (95 * 0.004 = 0.38); balance is wallet 50 + unrealized -5
  assert.ok(Math.abs((snap.maintenanceMargin ?? 0) - 0.38) < 1e-9);
  assert.ok(Math.abs((snap.marginBalance ?? 0) - 45) < 1e-9);
  assert.ok(Math.abs((snap.marginRatioPct ?? 0) - (0.38 / 45) * 100) < 1e-9);
});

test('a comfortable buffer classifies NORMAL and mandates nothing', () => {
  const snap = buildSnapshot(ledger, market({ venue: venue({ liquidationPrice: 70 }) }), ZERO);
  assert.equal(snap.band, 'NORMAL');
  assert.equal(snap.mandate.kind, 'NONE');
});

test('a missing venue liquidation falls back to the theoretical solver', () => {
  const snap = buildSnapshot(ledger, market({ venue: venue({ liquidationPrice: null }) }), ZERO);
  assert.equal(snap.exchangeLiquidationPrice, null);
  assert.ok(snap.theoreticalLiquidationPrice !== null);
  assert.ok(Math.abs(snap.theoreticalLiquidationPrice - 50 / 0.996) < 1e-9); // (100-50)/0.996
  assert.ok(Math.abs((snap.liqDistancePct ?? 0) - ((95 - 50 / 0.996) / 95) * 100) < 1e-9);
  assert.equal(snap.band, 'NORMAL');
});

test('a venue/ledger quantity drift sets the reconciliation flag; a wallet drift is informational', () => {
  const drift = buildSnapshot(ledger, market({ venue: venue({ qty: 0.9 }) }), ZERO);
  assert.ok(Math.abs((drift.qtyDrift ?? 0) - -0.1) < 1e-9);
  assert.equal(drift.needsReconciliation, true);
  assert.ok(drift.alerts.some((a) => a.includes('differs from the ledger')));

  const wallet = buildSnapshot(ledger, market({ venue: venue({ isolatedWallet: 55 }) }), ZERO);
  assert.ok(Math.abs((wallet.walletDrift ?? 0) - 5) < 1e-9);
  assert.equal(wallet.needsReconciliation, false); // quantities agree: no reconciliation
  assert.ok(wallet.alerts.some((a) => a.includes('realized PnL'))); // explained, not ignored
});

test('stale data degrades the snapshot and escalates the band to CRITICAL', () => {
  const stale = buildSnapshot(ledger, market({ markAgeMs: 90_000, venue: venue({ liquidationPrice: 70 }) }), ZERO);
  assert.equal(stale.dataStale, true);
  assert.equal(stale.staleReason, 'stale mark');
  assert.equal(stale.band, 'CRITICAL'); // 26% distance would read NORMAL: an unmeasured buffer is not a buffer
  assert.equal(stale.mandate.kind, 'EMERGENCY_REDUCE');

  const missing = buildSnapshot(ledger, market({ venue: null }), ZERO);
  assert.equal(missing.dataStale, true);
  assert.equal(missing.staleReason, 'venue row missing');
  assert.equal(missing.band, 'CRITICAL');

  const flatLedger: BasketLedger = {
    ...ledger,
    reductions: [{ qty: 1, price: 95, fee: 0, at: 2, reason: 'TARGET_EXIT' }],
  };
  const flat = buildSnapshot(flatLedger, market({ markAgeMs: 90_000, venue: null }), ZERO);
  assert.equal(flat.flat, true);
  assert.equal(flat.dataStale, false); // a flat basket has nothing to defend
  assert.equal(flat.band, 'NORMAL');
  assert.equal(flat.mandate.kind, 'NONE');
});

test('the mandate ladder follows the defensive bands', () => {
  assert.equal(defensiveMandate('NORMAL').kind, 'NONE');
  assert.equal(defensiveMandate('WARNING').kind, 'FREEZE_SCALE_INS');
  assert.equal(defensiveMandate('DEFENSE').kind, 'ADD_MARGIN');
  assert.equal(defensiveMandate('HIGH_RISK').kind, 'REDUCE');
  assert.equal(defensiveMandate('CRITICAL').kind, 'EMERGENCY_REDUCE');
  assert.equal(defensiveMandate('LIQUIDATION').kind, 'FLATTEN');
  assert.match(defensiveMandate('HIGH_RISK').rationale, /never average/);
});

test('marginToRestoreDistance inverts the wallet solver and verifies its own answer', () => {
  // wallet 10 on 1 SOL entered at 100, mark 95: liquidation (100-10)/0.996 = 90.36 -> 4.9% (CRITICAL)
  const repair = marginToRestoreDistance('LONG', 100, 1, 10, tiers, 95, 25);
  assert.ok(repair.amountUsdt !== null);
  assert.ok(repair.projectedLiquidationPrice !== null);
  const verified = walletLiquidationPrice({ side: 'LONG', entry: 100, qty: 1, wallet: 10 + repair.amountUsdt, tiers });
  assert.ok(verified !== null);
  assert.ok(Math.abs(verified - repair.projectedLiquidationPrice) < 1e-9);
  assert.ok(Math.abs(((95 - verified) / 95) * 100 - 25) < 1e-6); // exactly the target distance

  const beyond = marginToRestoreDistance('LONG', 100, 1, 60, tiers, 95, 25);
  assert.equal(beyond.amountUsdt, null); // 60 USDT already puts liquidation farther than the target
  assert.match(beyond.note, /already beyond/);
  assert.equal(marginToRestoreDistance('LONG', 100, 1, 10, tiers, 95, 150).amountUsdt, null); // target crosses zero
  assert.equal(marginToRestoreDistance('LONG', 100, 1, 10, [], 95, 25).amountUsdt, null); // no tiers

  // the SHORT mirror: wallet 10 entered at 100, mark 95, target 25% puts liquidation at 118.75
  const short = marginToRestoreDistance('SHORT', 100, 1, 10, tiers, 95, 25);
  assert.ok(short.amountUsdt !== null);
  assert.ok(short.projectedLiquidationPrice !== null);
  assert.ok(Math.abs(short.projectedLiquidationPrice - 118.75) < 1e-6);
});

test('reduceToRestoreDistance sizes the reduce and verifies it; impossible geometry closes fully', () => {
  // LONG 2 SOL at 100, wallet 40, mark 95, target 25%
  const plan = reduceToRestoreDistance('LONG', 100, 2, 40, tiers, 95, 25);
  assert.ok(plan.qty !== null && !plan.fullClose);
  const remaining = 2 - plan.qty;
  const verify = walletLiquidationPrice({ side: 'LONG', entry: 100, qty: remaining, wallet: 40, tiers });
  assert.ok(verify !== null);
  assert.ok(Math.abs(((95 - verify) / 95) * 100 - 25) < 1e-6);

  const beyond = reduceToRestoreDistance('LONG', 100, 1, 60, tiers, 95, 25);
  assert.equal(beyond.qty, null); // comfortable already
  assert.equal(beyond.fullClose, false);

  // a deep-profit long entered at 70 cannot put liquidation above entry by reducing: close fully
  const impossible = reduceToRestoreDistance('LONG', 70, 1, 5, tiers, 95, 25);
  assert.equal(impossible.qty, null);
  assert.equal(impossible.fullClose, true);

  // the SHORT mirror
  const short = reduceToRestoreDistance('SHORT', 100, 1, 10, tiers, 95, 25);
  assert.ok(short.qty !== null && !short.fullClose);
  assert.ok(Math.abs(short.qty - 0.48) < 0.01); // q_t = 10 / (1.004*118.75 - 100) = 0.52, reduce 0.48
});
