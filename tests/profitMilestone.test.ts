import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Position } from '../src/types.js';
import { applyFill, applyFunding, createEmptyCampaign } from '../src/position/CampaignAccounting.js';
import { evaluateMilestoneStep, reconcilePartialClose } from '../src/strategy/hybrid-trend/ProfitMilestoneHandler.js';
import { PositionDriver } from '../src/position/PositionDriver.js';
import { PositionManagerStore } from '../src/position/PositionManagerStore.js';
import { DEFAULT_PM_CONFIG } from '../src/position/PositionManager.js';

const LOT = { step: 0.01, minQty: 0.01, minNotional: 10 };

function enteredLong() {
  const base = createEmptyCampaign({
    campaignId: 'c1', symbol: 'ETHUSDT', direction: 'LONG', additionPolicy: 'HYBRID_SELECTED',
    allocatedCapital: '1000', leverage: 5, createdAt: 1000,
  });
  let camp = applyFill(base, { fillId: 'e1', kind: 'ENTRY', side: 'LONG', price: '2000', qty: '2', fee: '2', timestamp: 1001 });
  camp = applyFunding(camp, { fundingId: 'f1', amount: '-1', timestamp: 1002 });
  return { ...camp, status: 'OPEN_INITIAL' as const };
}

describe('ProfitMilestoneHandler & PositionDriver delegation', () => {
  it('should not trigger milestone before net PnL (after fees and funding) reaches 10% of allocatedCapital', () => {
    const camp = enteredLong(); // fees=2, funding=-1 -> net cost=3. Need gross >= 103 -> mark >= 2051.5
    const before = evaluateMilestoneStep({
      campaign: camp, markPrice: 2050, currentStop: 1960, targetNetReturnPct: 10,
      partialClosePct: 80, trailingAtrMultiple: 2, atr1h: 20, lot: LOT,
    });
    assert.equal(before.campaign.profitMilestoneReached, false);
    assert.equal(before.actions.length, 0);

    const hit = evaluateMilestoneStep({
      campaign: camp, markPrice: 2052, currentStop: 1960, targetNetReturnPct: 10,
      partialClosePct: 80, trailingAtrMultiple: 2, atr1h: 20, lot: LOT,
    });
    assert.equal(hit.campaign.profitMilestoneReached, true);
    assert.equal(hit.campaign.status, 'PARTIAL_EXIT_PENDING');
    assert.deepEqual(hit.actions, [
      { type: 'CANCEL_PENDING_ADDS' },
      { type: 'PARTIAL_CLOSE', qty: 1.6 },
    ]);
    assert.ok(Math.abs((hit.targetRunnerQty ?? 0) - 0.4) < 1e-9);
  });

  it('should reconcile partial exit fills accurately and transition to RUNNER_ACTIVE only when reached', () => {
    const camp = { ...enteredLong(), profitMilestoneReached: true, status: 'PARTIAL_EXIT_PENDING' as const };
    // Only 1.0 of 1.6 executed -> remaining = 1.0, still need to close 0.6 to reach runner 0.4
    const afterFirst = applyFill(camp, { fillId: 'p1', kind: 'PARTIAL_EXIT', side: 'SHORT', price: '2055', qty: '1.0', fee: '0.8', timestamp: 2000 });
    const partial = reconcilePartialClose(afterFirst, 0.4, 1.0, 2000);
    assert.equal(partial.campaign.status, 'PARTIAL_EXIT_PENDING');
    assert.ok(Math.abs(partial.remainingToClose - 0.6) < 1e-9);

    // Second fill executes 0.6 -> remaining = 0.4 -> RUNNER_ACTIVE
    const afterSecond = applyFill(partial.campaign, { fillId: 'p2', kind: 'PARTIAL_EXIT', side: 'SHORT', price: '2056', qty: '0.6', fee: '0.5', timestamp: 2001 });
    const done = reconcilePartialClose(afterSecond, 0.4, 0.6, 2001);
    assert.equal(done.campaign.status, 'RUNNER_ACTIVE');
    assert.equal(done.remainingToClose, 0);
  });

  it('should ratchet closed-1h ATR stop monotonically in RUNNER_ACTIVE and exit on stop or reversal', () => {
    const base = { ...enteredLong(), profitMilestoneReached: true, status: 'RUNNER_ACTIVE' as const };
    const runner = applyFill(base, { fillId: 'p1', kind: 'PARTIAL_EXIT', side: 'SHORT', price: '2055', qty: '1.6', fee: '1', timestamp: 2000 });

    // mark 2100 - 2*20 = 2060 > currentStop 2000 -> ratchets up
    const tightened = evaluateMilestoneStep({
      campaign: runner, markPrice: 2100, currentStop: 2000, targetNetReturnPct: 10,
      partialClosePct: 80, trailingAtrMultiple: 2, atr1h: 20, lot: LOT,
    });
    assert.deepEqual(tightened.actions, [{ type: 'MOVE_STOP', stop: 2060 }]);

    // Never loosens stop
    const flat = evaluateMilestoneStep({
      campaign: runner, markPrice: 2080, currentStop: 2060, targetNetReturnPct: 10,
      partialClosePct: 80, trailingAtrMultiple: 2, atr1h: 20, lot: LOT,
    });
    assert.equal(flat.actions.length, 0);

    // Breached trailing stop exits all
    const stopped = evaluateMilestoneStep({
      campaign: runner, markPrice: 2059, currentStop: 2060, targetNetReturnPct: 10,
      partialClosePct: 80, trailingAtrMultiple: 2, atr1h: 20, lot: LOT,
    });
    assert.deepEqual(stopped.actions, [{ type: 'EXIT_ALL', reason: 'TRAILING_STOP' }]);
    assert.equal(stopped.campaign.status, 'EXIT_PENDING');

    // Trend reversal exits all even above trailing stop
    const reversed = evaluateMilestoneStep({
      campaign: runner, markPrice: 2100, currentStop: 2060, targetNetReturnPct: 10,
      partialClosePct: 80, trailingAtrMultiple: 2, atr1h: 20, trendReversed: true, lot: LOT,
    });
    assert.deepEqual(reversed.actions, [{ type: 'EXIT_ALL', reason: 'TREND_REVERSAL' }]);
  });

  it('should delegate campaign-managed positions via PositionDriver without touching non-campaign positions', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pm-driver-'));
    try {
      const store = new PositionManagerStore('paper', path.join(dir, 'pm.json'));
      const handled: string[] = [];
      const driver = new PositionDriver({
        venue: { reducePosition: async () => {}, updateStops: async () => {} },
        store, cfg: DEFAULT_PM_CONFIG, lotOf: () => LOT, log: () => {},
        manageCampaign: async (pos) => {
          if (pos.strategy !== 'HYBRID-TREND') return false;
          handled.push(pos.symbol);
          return true;
        },
      });
      const hybridPos: Position = {
        id: 'ETHUSDT_HYBRID-TREND', symbol: 'ETHUSDT', side: 'LONG', strategy: 'HYBRID-TREND',
        entry: 2000, qty: 2, mark: 2060, upnl: 120, upnlPct: 3, leverage: 5, marginType: 'ISOLATED',
        liqDistancePct: 19, serverSl: '1960', serverTp: '—',
      };
      await driver.manage([hybridPos]);
      assert.deepEqual(handled, ['ETHUSDT']);
      assert.equal(store.keys().length, 0); // delegated, not duplicated in legacy PM store
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
