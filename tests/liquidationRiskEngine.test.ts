import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isolatedLiquidationPrice, type MaintenanceTier } from '../src/risk/liquidation.js';
import {
  classifyBand, DEFAULT_NAPM_POLICY, liquidationDistancePct, maintenanceMarginFor,
  marginRatioPct, simulateAction, walletLiquidationPrice,
  type NapmSimulationInput,
} from '../src/position/napm/LiquidationRiskEngine.js';

const flat: MaintenanceTier[] = [{ notionalFloor: 0, notionalCap: Infinity, maintMarginRatio: 0.004, cumMaintenance: 0, maxLeverage: 125 }];
const tiered: MaintenanceTier[] = [
  { notionalFloor: 0, notionalCap: 1000, maintMarginRatio: 0.004, cumMaintenance: 0, maxLeverage: 125 },
  { notionalFloor: 1000, notionalCap: Infinity, maintMarginRatio: 0.05, cumMaintenance: 25, maxLeverage: 20 },
];

const simInput = (
  over: Partial<NapmSimulationInput> & { openQty: number; averageEntry: number; isolatedWallet: number },
): NapmSimulationInput => ({ side: 'LONG', markPrice: 100, tiers: flat, addOnsUsed: 0, baseQty: over.openQty, ...over });

test('liquidation distance follows the design table for both directions', () => {
  const eps = 1e-9;
  assert.ok(Math.abs((liquidationDistancePct('LONG', 100, 75) ?? NaN) - 25) < eps);
  assert.ok(Math.abs((liquidationDistancePct('LONG', 100, 85) ?? NaN) - 15) < eps);
  assert.ok(Math.abs((liquidationDistancePct('LONG', 100, 90) ?? NaN) - 10) < eps);
  assert.ok(Math.abs((liquidationDistancePct('SHORT', 100, 125) ?? NaN) - 25) < eps);
  assert.equal(liquidationDistancePct('LONG', 0, 75), null);
  assert.equal(liquidationDistancePct('LONG', 100, 0), null);
  // a long already through its liquidation price reports a negative buffer, not a distance
  assert.ok((liquidationDistancePct('LONG', 90, 100) ?? 0) < 0);
});

test('margin ratio and bracket-based maintenance margin', () => {
  assert.ok(Math.abs((marginRatioPct(40, 50) ?? NaN) - 80) < 1e-9);
  assert.equal(marginRatioPct(40, 0), null);
  assert.ok(Math.abs((maintenanceMarginFor(500, tiered) ?? NaN) - 2) < 1e-9); // 500 * 0.004
  assert.ok(Math.abs((maintenanceMarginFor(1500, tiered) ?? NaN) - 50) < 1e-9); // 1500 * 0.05 - 25
  assert.ok(Math.abs((maintenanceMarginFor(200, tiered) ?? NaN) - 0.8) < 1e-9);
  assert.equal(maintenanceMarginFor(500, []), null);
});

test('the wallet-based solver reproduces the leverage-based one when wallet = notional / leverage', () => {
  for (const side of ['LONG', 'SHORT'] as const) {
    const leverageBased = isolatedLiquidationPrice({ side, entry: 100, qty: 2, leverage: 10, tiers: flat });
    const walletBased = walletLiquidationPrice({ side, entry: 100, qty: 2, wallet: 20, tiers: flat });
    assert.ok(leverageBased !== null && walletBased !== null);
    assert.ok(Math.abs(walletBased - leverageBased) < 1e-9, `side ${side}`);
  }
  // cumulative maintenance shifts the price by cum / quantity, same as the venue math
  const cum: MaintenanceTier[] = [{ notionalFloor: 0, notionalCap: Infinity, maintMarginRatio: 0.01, cumMaintenance: 50, maxLeverage: 50 }];
  const price = walletLiquidationPrice({ side: 'LONG', entry: 100, qty: 10, wallet: 100, tiers: cum });
  assert.ok(price !== null);
  assert.ok(Math.abs(price - (1000 - 100 - 50) / (10 * 0.99)) < 1e-9);
  assert.equal(walletLiquidationPrice({ side: 'LONG', entry: 100, qty: 1, wallet: 10, tiers: [] }), null);
  assert.equal(walletLiquidationPrice({ side: 'LONG', entry: 100, qty: 1, wallet: -1, tiers: flat }), null);
});

test('defensive bands follow the distance thresholds with closed lower edges', () => {
  const bands = DEFAULT_NAPM_POLICY.bands;
  assert.equal(classifyBand(30, null, bands), 'NORMAL');
  assert.equal(classifyBand(25, null, bands), 'WARNING'); // 25-20 includes 25
  assert.equal(classifyBand(20.01, null, bands), 'WARNING');
  assert.equal(classifyBand(20, null, bands), 'DEFENSE');
  assert.equal(classifyBand(15, null, bands), 'HIGH_RISK');
  assert.equal(classifyBand(10, null, bands), 'HIGH_RISK'); // 15-10 includes 10
  assert.equal(classifyBand(9.99, null, bands), 'CRITICAL');
  assert.equal(classifyBand(null, null, bands), 'CRITICAL'); // an unmeasured buffer is not a buffer
});

test('the margin-ratio override escalates but never relaxes the band', () => {
  const bands = DEFAULT_NAPM_POLICY.bands;
  assert.equal(classifyBand(30, 50, bands), 'NORMAL');
  assert.equal(classifyBand(30, 85, bands), 'DEFENSE'); // comfortable distance, defensive ratio
  assert.equal(classifyBand(30, 95, bands), 'CRITICAL');
  assert.equal(classifyBand(30, 100, bands), 'LIQUIDATION');
  assert.equal(classifyBand(17, 85, bands), 'DEFENSE');
  assert.equal(classifyBand(12, 50, bands), 'HIGH_RISK');
  assert.equal(classifyBand(12, 85, bands), 'HIGH_RISK'); // already above DEFENSE: no relaxation
});

test('adding collateral moves the liquidation price away and improves the band', () => {
  // wallet 10 on a 1-SOL position entered at 100: liq = 90/0.996 = 90.36 -> distance 9.64% (CRITICAL)
  const sim = simulateAction({ type: 'ADD_MARGIN', amount: 20 }, simInput({ openQty: 1, averageEntry: 100, isolatedWallet: 10 }));
  assert.equal(sim.approved, true);
  assert.equal(sim.before.openQty, sim.after.openQty); // collateral never changes quantity
  assert.equal(sim.before.averageEntry, sim.after.averageEntry); // nor the average entry
  assert.ok(sim.before.theoreticalLiquidationPrice !== null && sim.after.theoreticalLiquidationPrice !== null);
  assert.ok(sim.after.theoreticalLiquidationPrice < sim.before.theoreticalLiquidationPrice); // farther from the mark
  assert.ok((sim.after.liqDistancePct ?? 0) > (sim.before.liqDistancePct ?? 0));
  assert.equal(sim.before.band, 'CRITICAL');
  assert.equal(sim.after.band, 'NORMAL');
});

test('adding collateral beyond the uncommitted reserve is rejected', () => {
  const tight = simulateAction(
    { type: 'ADD_MARGIN', amount: 15 },
    simInput({ openQty: 1, averageEntry: 100, isolatedWallet: 10, availableReserve: 10 }),
  );
  assert.equal(tight.approved, false);
  assert.ok(tight.rejections.some((r) => r.includes('reserve')));
  // an unreported reserve is skipped with a note, never silently enforced
  const open = simulateAction({ type: 'ADD_MARGIN', amount: 15 }, simInput({ openQty: 1, averageEntry: 100, isolatedWallet: 10 }));
  assert.equal(open.approved, true);
  assert.ok(open.notes.some((n) => n.includes('reserve not supplied')));
  assert.equal(simulateAction({ type: 'ADD_MARGIN', amount: 0 }, simInput({ openQty: 1, averageEntry: 100, isolatedWallet: 10 })).approved, false);
});

test('scale-ins are capped per add-on slot against the base quantity', () => {
  const input = simInput({ openQty: 1, averageEntry: 100, isolatedWallet: 100, baseQty: 1, addOnsUsed: 0 });
  // slot 1 ceiling: 0.5 x base quantity
  const tooBig = simulateAction({ type: 'ADD_POSITION', qty: 0.6, price: 100 }, input);
  assert.equal(tooBig.approved, false);
  assert.ok(tooBig.rejections.some((r) => r.includes('ceiling')));
  const ok = simulateAction({ type: 'ADD_POSITION', qty: 0.5, price: 100 }, input);
  assert.equal(ok.approved, true);
  assert.ok(Math.abs(ok.after.openQty - 1.5) < 1e-9);
  assert.ok(Math.abs(ok.after.averageEntry - 100) < 1e-9);
  // the third add-on is rejected outright, whatever its size
  const exhausted = simulateAction(
    { type: 'ADD_POSITION', qty: 0.1, price: 100 },
    simInput({ openQty: 1.5, averageEntry: 100, isolatedWallet: 100, baseQty: 1, addOnsUsed: 2 }),
  );
  assert.equal(exhausted.approved, false);
  assert.ok(exhausted.rejections.some((r) => r.includes('exhausted')));
});

test('a scale-in that pushes implied leverage past the ceiling is rejected until collateral is committed', () => {
  // wallet 45: 150 / 45 = 3.33x after the add, above the 3x ceiling; distance and ratio stay fine
  const sim = simulateAction(
    { type: 'ADD_POSITION', qty: 0.5, price: 100 },
    simInput({ openQty: 1, averageEntry: 100, isolatedWallet: 45, baseQty: 1, addOnsUsed: 0 }),
  );
  assert.equal(sim.approved, false);
  assert.equal(sim.rejections.length, 1, `only the leverage rule should reject: ${sim.rejections.join('; ')}`);
  assert.ok(sim.rejections[0].includes('leverage'));
});

test('a scale-in that would eat the liquidation buffer below the floor is rejected', () => {
  // adding into strength at 160: average entry rises to 120, liquidation creeps to 80.3 -> 19.7% < 25%
  const sim = simulateAction(
    { type: 'ADD_POSITION', qty: 0.5, price: 160 },
    simInput({ openQty: 1, averageEntry: 100, isolatedWallet: 60, baseQty: 1, addOnsUsed: 0 }),
  );
  assert.equal(sim.approved, false);
  assert.equal(sim.rejections.length, 1, `only the floor rule should reject: ${sim.rejections.join('; ')}`);
  assert.ok(sim.rejections[0].includes('scale-in floor'));
  assert.ok(Math.abs((sim.after.liqDistancePct ?? 0) - 19.68) < 0.02);
});

test('reductions respect lot rules and always allow a full close', () => {
  const lot = { step: 0.1, minQty: 0.5, minNotional: 5 };
  const base = simInput({ openQty: 2, averageEntry: 100, isolatedWallet: 100, lot });
  const partial = simulateAction({ type: 'REDUCE_POSITION', qty: 0.5, price: 105 }, base);
  assert.equal(partial.approved, true);
  assert.ok(Math.abs(partial.after.openQty - 1.5) < 1e-9);
  assert.ok(partial.after.maintenanceMargin !== null && partial.after.maintenanceMargin < partial.before.maintenanceMargin!);
  // below the minimum after lot flooring
  const tiny = simulateAction({ type: 'REDUCE_POSITION', qty: 0.05, price: 105 }, base);
  assert.equal(tiny.approved, false);
  assert.ok(tiny.rejections.some((r) => r.includes('floors to zero')));
  // a remainder below the exchange minimum is refused: close fully instead
  const awkward = simulateAction({ type: 'REDUCE_POSITION', qty: 1.8, price: 105 }, base);
  assert.equal(awkward.approved, false);
  assert.ok(awkward.rejections.some((r) => r.includes('close fully instead')));
  // more than open is refused
  const over = simulateAction({ type: 'REDUCE_POSITION', qty: 2.5, price: 105 }, base);
  assert.equal(over.approved, false);
  assert.ok(over.rejections.some((r) => r.includes('beyond the open quantity')));
  // the full close is always permitted, whatever the minimums
  const full = simulateAction({ type: 'REDUCE_POSITION', qty: 2, price: 105 }, base);
  assert.equal(full.approved, true);
  assert.equal(full.after.openQty, 0);
  assert.equal(full.after.band, 'NORMAL'); // a flat basket carries no liquidation risk
});

test('a partial reduce whose own notional is below the exchange minimum is refused', () => {
  const lot = { step: 0.1, minQty: 0.1, minNotional: 60 };
  const sim = simulateAction(
    { type: 'REDUCE_POSITION', qty: 0.1, price: 105 },
    simInput({ openQty: 2, averageEntry: 100, isolatedWallet: 100, lot }),
  );
  assert.equal(sim.approved, false);
  assert.ok(sim.rejections.some((r) => r.includes('below the exchange minimums')));
});

test('no action is approved against a closed basket', () => {
  const input = simInput({ openQty: 0, averageEntry: 0, isolatedWallet: 0, baseQty: 1, addOnsUsed: 0 });
  for (const action of [
    { type: 'ADD_MARGIN', amount: 10 },
    { type: 'ADD_POSITION', qty: 0.5, price: 100 },
    { type: 'REDUCE_POSITION', qty: 0.5, price: 100 },
  ] as const) {
    const sim = simulateAction(action, input);
    assert.equal(sim.approved, false);
    assert.ok(sim.rejections.includes('no open basket to manage'));
  }
});

test('the before view classifies from the exchange-reported liquidation price, the after view never reuses it', () => {
  const sim = simulateAction(
    { type: 'ADD_MARGIN', amount: 5 },
    simInput({ openQty: 1, averageEntry: 100, isolatedWallet: 10, exchangeLiquidationPrice: 88, availableReserve: 50 }),
  );
  assert.equal(sim.approved, true);
  assert.equal(sim.before.exchangeLiquidationPrice, 88);
  // before: distance from the exchange price (100 - 88) / 100 = 12% -> HIGH_RISK, though the
  // theoretical solver would have said 9.64% (CRITICAL): the venue number wins while it is fresh
  assert.ok(Math.abs((sim.before.liqDistancePct ?? 0) - 12) < 1e-9);
  assert.equal(sim.before.band, 'HIGH_RISK');
  // after: only the theoretical solver, never the stale exchange price
  assert.equal(sim.after.exchangeLiquidationPrice, null);
  assert.ok(Math.abs((sim.after.liqDistancePct ?? 0) - 14.66) < 0.02); // (100 - 85.34) / 100
});

test('projections carry maintenance margin, balance and ratio consistent with the venue math', () => {
  const sim = simulateAction(
    { type: 'ADD_MARGIN', amount: 0 }, // never approved; we only read the before view
    simInput({ openQty: 1, averageEntry: 100, isolatedWallet: 50, markPrice: 90 }),
  );
  assert.equal(sim.approved, false); // zero amount is not a valid action
  const before = sim.before;
  // maintenance follows the position at the MARK: 90 * 0.004 = 0.36, not the 100 cost basis
  assert.ok(before.maintenanceMargin !== null && Math.abs(before.maintenanceMargin - 0.36) < 1e-9);
  assert.ok(Math.abs(before.marginBalance - 40) < 1e-9); // wallet 50 + unrealized -10
  assert.ok(before.marginRatioPct !== null && Math.abs(before.marginRatioPct - 0.9) < 1e-6);
  assert.ok(before.impliedLeverage !== null && Math.abs(before.impliedLeverage - 2) < 1e-9); // 100 / 50
  assert.ok(before.theoreticalLiquidationPrice !== null
    && Math.abs(before.theoreticalLiquidationPrice - 50 / 0.996) < 1e-9);
  assert.ok(Math.abs((before.liqDistancePct ?? 0) - 44.22) < 0.02);
});

test('a short basket is simulated with the mirrored liquidation direction', () => {
  const sim = simulateAction(
    { type: 'ADD_MARGIN', amount: 20 },
    simInput({ side: 'SHORT', openQty: 1, averageEntry: 100, isolatedWallet: 10, markPrice: 100 }),
  );
  assert.equal(sim.approved, true);
  // SHORT: liq = (100 + 10) / 1.004 = 109.56, distance (109.56 - 100) / 100 = 9.56% -> CRITICAL
  assert.equal(sim.before.band, 'CRITICAL');
  assert.ok(sim.after.theoreticalLiquidationPrice !== null && sim.after.theoreticalLiquidationPrice > sim.before.theoreticalLiquidationPrice!); // farther above the mark
  assert.equal(sim.after.band, 'NORMAL');
});
