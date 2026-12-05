import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  entryRequest, marginAdjustmentRequest, NapmPositionGateway, reduceOnlyRequest, splitUserTrades,
  toMaintenanceTiers, toMarginCallNotice, toPositionRiskView,
  type NapmBinanceApi, type RawLeverageBracket, type RawPositionRisk, type RawUserTrade,
} from '../src/position/napm/BinancePositionGateway.js';

const row = (over: Partial<RawPositionRisk>): RawPositionRisk => ({
  symbol: 'SOLUSDT', positionSide: 'BOTH', positionAmt: '1', entryPrice: '100', markPrice: '95',
  liquidationPrice: '80', isolatedWallet: '50', updateTime: 1000, ...over,
});

test('positionRisk rows become views: one-way sign, hedge sides, flat rows to null', () => {
  const view = toPositionRiskView(row({}));
  assert.ok(view !== null);
  assert.equal(view.side, 'LONG');
  assert.equal(view.qty, 1);
  assert.equal(view.liquidationPrice, 80);
  assert.equal(view.isolatedWallet, 50);
  const short = toPositionRiskView(row({ positionAmt: '-2', positionSide: 'BOTH' }));
  assert.equal(short?.side, 'SHORT');
  assert.equal(short?.qty, 2);
  const hedged = toPositionRiskView(row({ positionSide: 'SHORT' }));
  assert.equal(hedged?.side, 'SHORT');
  assert.equal(toPositionRiskView(row({ positionAmt: '0' })), null); // flat: nothing to manage
  assert.equal(toPositionRiskView(row({ liquidationPrice: '0' }))?.liquidationPrice, null); // no venue liquidation
  assert.equal(toPositionRiskView(row({ entryPrice: '0' })), null); // unusable numbers never become zeros
  assert.equal(toPositionRiskView(row({ markPrice: 'abc' })), null);
  assert.ok(Math.abs((toPositionRiskView(row({ maintMargin: '0.36' }))?.maintenanceMargin ?? 0) - 0.36) < 1e-9);
});

const brackets: RawLeverageBracket = {
  symbol: 'SOLUSDT',
  brackets: [
    { bracket: 2, initialLeverage: 25, notionalCap: 100_000, notionalFloor: 5_000, maintMarginRatio: 0.05, cum: 25 },
    { bracket: 1, initialLeverage: 50, notionalCap: 5_000, notionalFloor: 0, maintMarginRatio: 0.01, cum: 0 },
  ],
};

test('leverage brackets become maintenance tiers, sorted by notional floor', () => {
  const tiers = toMaintenanceTiers(brackets);
  assert.equal(tiers.length, 2);
  assert.equal(tiers[0].notionalFloor, 0);
  assert.equal(tiers[0].maintMarginRatio, 0.01);
  assert.equal(tiers[0].cumMaintenance, 0);
  assert.equal(tiers[0].maxLeverage, 50);
  assert.equal(tiers[1].maintMarginRatio, 0.05);
  assert.equal(tiers[1].cumMaintenance, 25);
});

test('venue request builders carry the positionMargin types and the reduce-only sides', () => {
  assert.deepEqual(marginAdjustmentRequest('SOLUSDT', 10.5, 1), { symbol: 'SOLUSDT', amount: 10.5, type: 1 });
  assert.deepEqual(marginAdjustmentRequest('SOLUSDT', 5, 2), { symbol: 'SOLUSDT', amount: 5, type: 2 });
  assert.throws(() => marginAdjustmentRequest('SOLUSDT', 0, 1), /positive/);
  assert.deepEqual(reduceOnlyRequest('SOLUSDT', 'LONG', 0.5), { symbol: 'SOLUSDT', side: 'SELL', quantity: 0.5, type: 'MARKET', reduceOnly: true });
  assert.deepEqual(reduceOnlyRequest('SOLUSDT', 'SHORT', 0.5), { symbol: 'SOLUSDT', side: 'BUY', quantity: 0.5, type: 'MARKET', reduceOnly: true });
  assert.deepEqual(entryRequest('SOLUSDT', 'LONG', 0.25), { symbol: 'SOLUSDT', side: 'BUY', quantity: 0.25, type: 'MARKET' });
  assert.throws(() => reduceOnlyRequest('SOLUSDT', 'LONG', 0), /positive/);
  assert.throws(() => entryRequest('SOLUSDT', 'LONG', -1), /positive/);
});

const trade = (over: Partial<RawUserTrade>): RawUserTrade => ({
  id: 1, symbol: 'SOLUSDT', orderId: 10, side: 'BUY', price: '100', qty: '1',
  commission: '0.1', commissionAsset: 'USDT', realizedPnl: '0', time: 1, ...over,
});

test('userTrades split by side, oldest first, USDT fees only', () => {
  const fills = splitUserTrades('LONG', [
    trade({ id: 2, side: 'SELL', price: '110', qty: '0.5', realizedPnl: '5', time: 3 }),
    trade({ id: 1, time: 1 }), // BUY: the entry
    trade({ id: 3, side: 'BUY', price: '98', qty: '0.5', commission: '0.001', commissionAsset: 'BNB', time: 2 }),
    trade({ id: 4, price: 'bad', qty: '0', time: 4 }), // unparseable: skipped, never traded on
  ]);
  assert.deepEqual(fills.entries.map((f) => f.price), [100, 98]); // chronological despite the venue's page order
  assert.deepEqual(fills.exits.map((e) => e.price), [110]);
  assert.ok(Math.abs(fills.exits[0].realizedPnl - 5) < 1e-9);
  assert.ok(Math.abs(fills.entries[0].feeUsdt - 0.1) < 1e-9);
  assert.equal(fills.entries[1].feeUsdt, 0); // the BNB commission is not booked as USDT
  assert.deepEqual(fills.nonUsdtFees, [{ asset: 'BNB', amount: 0.001 }]); // ...but it is surfaced
  const mirrored = splitUserTrades('SHORT', [trade({}), trade({ id: 2, side: 'SELL', time: 2 })]);
  assert.equal(mirrored.entries.length, 1); // a short basket enters on SELL...
  assert.equal(mirrored.exits.length, 1); // ...and closes on BUY
  assert.equal(mirrored.entries[0].price, 100);
});

test('MARGIN_CALL frames parse and foreign frames do not', () => {
  const frame = {
    e: 'MARGIN_CALL', E: 1, s: 'SOLUSDT', p: 'BOTH',
    i: { USDT: { ps: 'BOTH', pa: '1', mt: 'isolated', iw: '12.34', mp: '95', up: '-2', mm: '0.5' } },
  };
  const notice = toMarginCallNotice(frame);
  assert.ok(notice !== null);
  assert.equal(notice.symbol, 'SOLUSDT');
  assert.ok(Math.abs((notice.isolatedWallet ?? 0) - 12.34) < 1e-9);
  assert.ok(Math.abs((notice.maintenanceMargin ?? 0) - 0.5) < 1e-9);
  assert.equal(toMarginCallNotice({ e: 'ORDER_TRADE_UPDATE', s: 'SOLUSDT' }), null);
  assert.equal(toMarginCallNotice('not a frame'), null);
});

const api = (over: Partial<NapmBinanceApi> = {}): NapmBinanceApi & { calls: string[] } => {
  const calls: string[] = [];
  return {
    calls,
    positionRisk: async (params) => { calls.push(`positionRisk:${params?.symbol}`); return [row({ positionSide: 'LONG' })]; },
    leverageBracket: async () => { calls.push('leverageBracket'); return [brackets]; },
    positionMargin: async (params) => { calls.push(`positionMargin:${params.type}:${params.amount}`); },
    newOrder: async (params) => {
      calls.push(`newOrder:${params.side}:${params.quantity}:reduce=${params.reduceOnly ?? false}`);
      return { orderId: 99, status: 'NEW' };
    },
    userTrades: async () => { calls.push('userTrades'); return [trade({ time: 2 }), trade({ time: 1 })]; },
    ...over,
  } as NapmBinanceApi & { calls: string[] };
};

test('the gateway maps port calls and caches the maintenance tiers', async () => {
  const fake = api();
  const gateway = new NapmPositionGateway(fake, { now: () => 1_000 });
  const view = await gateway.positionView('SOLUSDT');
  assert.equal(view?.qty, 1);
  assert.equal(view?.side, 'LONG');
  assert.equal((await gateway.maintenanceTiers('SOLUSDT')).length, 2);
  await gateway.maintenanceTiers('SOLUSDT');
  assert.equal(fake.calls.filter((c) => c === 'leverageBracket').length, 1); // cached
  await gateway.addIsolatedMargin('SOLUSDT', 10);
  assert.ok(fake.calls.includes('positionMargin:1:10'));
  await gateway.withdrawIsolatedMargin('SOLUSDT', 4);
  assert.ok(fake.calls.includes('positionMargin:2:4'));
  const reduce = await gateway.submitReduceOnly('SOLUSDT', 'LONG', 0.5);
  assert.deepEqual(reduce, { orderId: '99', status: 'NEW' });
  assert.ok(fake.calls.includes('newOrder:SELL:0.5:reduce=true'));
  const entry = await gateway.submitEntry('SOLUSDT', 'SHORT', 0.25);
  assert.equal(entry.orderId, '99');
  assert.ok(fake.calls.includes('newOrder:SELL:0.25:reduce=false')); // a short scale-in sells
  const trades = await gateway.userTradesSince('SOLUSDT');
  assert.deepEqual(trades.map((t) => t.time), [1, 2]); // oldest-first despite the venue's newest-first page
});

test('a flat venue answer is a null view; the tier cache expires after its max age', async () => {
  const flat = api({ positionRisk: async () => [row({ positionAmt: '0' })] });
  assert.equal(await new NapmPositionGateway(flat).positionView('SOLUSDT'), null);

  let clock = 1_000;
  const fake = api();
  const gateway = new NapmPositionGateway(fake, { now: () => clock, tiersMaxAgeMs: 100 });
  await gateway.maintenanceTiers('SOLUSDT');
  clock += 50;
  await gateway.maintenanceTiers('SOLUSDT');
  assert.equal(fake.calls.filter((c) => c === 'leverageBracket').length, 1); // still fresh
  clock += 60;
  await gateway.maintenanceTiers('SOLUSDT');
  assert.equal(fake.calls.filter((c) => c === 'leverageBracket').length, 2); // expired: refetched
});
