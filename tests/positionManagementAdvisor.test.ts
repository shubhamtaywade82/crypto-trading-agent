import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NapmSimulationInput } from '../src/position/napm/LiquidationRiskEngine.js';
import {
  PositionManagementAdvisor,
  type NapmAdvisorBrief, type NapmAdvisorPort,
} from '../src/position/napm/PositionManagementAdvisor.js';
import type { MaintenanceTier } from '../src/risk/liquidation.js';

const tiers: MaintenanceTier[] = [{ notionalFloor: 0, notionalCap: Infinity, maintMarginRatio: 0.004, cumMaintenance: 0, maxLeverage: 125 }];

const brief = (over: Partial<NapmAdvisorBrief> = {}): NapmAdvisorBrief => ({
  symbol: 'SOLUSDT', side: 'LONG', openQty: 1, averageEntry: 100, markPrice: 95,
  liqDistancePct: 26, marginRatioPct: 1, band: 'NORMAL', netPnl: -5, netRoiPct: -10,
  impliedLeverage: 2, availableReserve: 50,
  allowedOperations: ['ADD_MARGIN', 'ADD_POSITION', 'REDUCE_POSITION'],
  mandate: { kind: 'NONE', rationale: 'buffer comfortable' }, ...over,
});

const input = (over: Partial<NapmSimulationInput> = {}): NapmSimulationInput => ({
  side: 'LONG', openQty: 1, averageEntry: 100, isolatedWallet: 10, markPrice: 95,
  tiers, baseQty: 1, addOnsUsed: 0, availableReserve: 50, ...over,
});

const countingPort = (reply: string): NapmAdvisorPort & { calls: number } => {
  const port = { calls: 0, generate: async (_prompt: string): Promise<string> => { port.calls++; return reply; } };
  return port;
};

const failingPort = (error: Error): NapmAdvisorPort => ({
  generate: async () => { throw error; },
});

test('defensive mandates never wait for the model: the port is not even called', async () => {
  const port = countingPort('{"action":"ADD_MARGIN","amount":10}');
  const advisor = new PositionManagementAdvisor(port);
  for (const kind of ['REDUCE', 'EMERGENCY_REDUCE', 'FLATTEN'] as const) {
    const res = await advisor.consult(brief({ mandate: { kind, rationale: 'defend' } }), input());
    assert.equal(res.outcome, 'SKIPPED_MANDATE');
    assert.equal(res.proposal, null);
    assert.equal(res.simulation, null);
  }
  assert.equal(port.calls, 0);
});

test('an offline advisor produces no proposal and never blocks the deterministic path', async () => {
  const advisor = new PositionManagementAdvisor(failingPort(new Error('connection refused')));
  const res = await advisor.consult(brief(), input());
  assert.equal(res.outcome, 'OFFLINE');
  assert.equal(res.proposal, null);
  assert.match(res.rationale, /unavailable/);
});

test('malformed replies are discarded, never guessed from', async () => {
  const prose = new PositionManagementAdvisor(countingPort('I think you should add some margin.'));
  assert.equal((await prose.consult(brief(), input())).outcome, 'MALFORMED');
  const unknownAction = new PositionManagementAdvisor(countingPort('{"action":"BUY_THE_DIP","amount":10}'));
  assert.equal((await unknownAction.consult(brief(), input())).outcome, 'MALFORMED');
  const negative = new PositionManagementAdvisor(countingPort('{"action":"ADD_MARGIN","amount":-10}'));
  assert.equal((await negative.consult(brief(), input())).outcome, 'MALFORMED');
});

test('a HOLD reply is a HOLD', async () => {
  const advisor = new PositionManagementAdvisor(countingPort('{"action":"HOLD","rationale":"waiting for confirmation"}'));
  const res = await advisor.consult(brief(), input());
  assert.equal(res.outcome, 'HOLD');
  assert.equal(res.proposal, null);
  assert.match(res.rationale, /waiting for confirmation/);
});

test('an approved proposal carries its simulation, already checked by the single authority', async () => {
  const advisor = new PositionManagementAdvisor(countingPort('{"action":"ADD_MARGIN","amount":20,"rationale":"widen the buffer"}'));
  const res = await advisor.consult(brief(), input());
  assert.equal(res.outcome, 'PROPOSAL');
  assert.deepEqual(res.proposal, { type: 'ADD_MARGIN', amount: 20 });
  assert.ok(res.simulation?.approved === true);
  assert.match(res.rationale, /widen the buffer/);
});

test('a proposal outside the allowed operations is refused before it is even simulated', async () => {
  const advisor = new PositionManagementAdvisor(countingPort('{"action":"ADD_POSITION","qty":0.5,"price":90}'));
  const res = await advisor.consult(brief({ allowedOperations: ['REDUCE_POSITION'] }), input());
  assert.equal(res.outcome, 'OUTSIDE_MANDATE');
  assert.equal(res.proposal, null);
  assert.equal(res.simulation, null);
  assert.match(res.rationale, /not allowed in band/);
});

test('a proposal the engine rejects stays rejected: the AI cannot overrule the risk engine', async () => {
  // ADD_MARGIN beyond the reserve: the engine refuses whatever the model says
  const advisor = new PositionManagementAdvisor(countingPort('{"action":"ADD_MARGIN","amount":999}'));
  const res = await advisor.consult(brief(), input());
  assert.equal(res.outcome, 'ENGINE_REJECTED');
  assert.ok(res.simulation !== null);
  assert.equal(res.simulation.approved, false);
  assert.ok(res.simulation.rejections.some((r) => r.includes('reserve')));
  assert.deepEqual(res.proposal, { type: 'ADD_MARGIN', amount: 999 }); // kept for the audit
});

test('a fenced JSON reply still parses: the loose parser takes the outermost object', async () => {
  const advisor = new PositionManagementAdvisor(countingPort('```json\n{"action":"REDUCE_POSITION","qty":0.5}\n```'));
  const res = await advisor.consult(brief(), input());
  assert.equal(res.outcome, 'PROPOSAL');
  assert.deepEqual(res.proposal, { type: 'REDUCE_POSITION', qty: 0.5, price: 0 });
});
