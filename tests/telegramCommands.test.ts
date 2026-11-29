import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startTelegramCommands, type CommandDeps } from '../src/ops/telegramCommands.js';
import type { AppState, Position } from '../src/types.js';

const OWNER = 42;
const CHAT = -100777;
const ENV = { TELEGRAM_COMMANDS: 'on', TELEGRAM_BOT_TOKEN: '1:t', TELEGRAM_CHAT_ID: String(CHAT), TELEGRAM_OWNER_IDS: `7, ${OWNER}` };

interface Call { method: string; body: Record<string, unknown> }

const message = (update_id: number, text: string, from = OWNER, chat = CHAT) =>
  ({ update_id, message: { chat: { id: chat }, from: { id: from }, text } });

const press = (update_id: number, data: string, from = OWNER) =>
  ({ update_id, callback_query: { id: `q${update_id}`, from: { id: from }, data, message: { chat: { id: CHAT }, message_id: 9 } } });

const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });

/** Fake Bot API: each getUpdates blocks until the test feeds a batch; every other method answers ok at once. */
function harness(over: Partial<CommandDeps> = {}, state: Partial<AppState> = {}) {
  const calls: Call[] = [];
  const toggles: number[] = [];
  let halted = false;
  let release: (response: Response) => void = () => {};
  let onPoll: () => void = () => {};
  let polled = new Promise<void>((resolve) => { onPoll = resolve; });

  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split('/').pop() ?? '';
    calls.push({ method, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    if (method !== 'getUpdates') return ok(true);
    return new Promise<Response>((resolve, reject) => {
      release = resolve;
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      onPoll();
    });
  }) as typeof fetch;

  const stop = startTelegramCommands({
    orchestrator: { on: (_event, listener) => listener(state), toggleKillSwitch: () => { toggles.push(1); halted = !halted; } },
    isHalted: () => halted,
    env: ENV,
    fetchImpl,
    ...over,
  });

  /** Delivers one batch and resolves once the poller has handled it and asked for the next. */
  const feed = async (batch: unknown[]): Promise<void> => {
    await polled;
    polled = new Promise<void>((resolve) => { onPoll = resolve; });
    release(ok(batch));
    await polled;
  };
  const sent = () => calls.filter((c) => c.method !== 'getUpdates');
  const nonce = (): string => {
    const prompt = sent().find((c) => c.body.reply_markup);
    const keyboard = (prompt?.body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard;
    return keyboard[0][0].callback_data.split(':')[1];
  };
  const edits = () => sent().filter((c) => c.method === 'editMessageText').map((c) => c.body.text);
  return { calls, sent, toggles, feed, stop, nonce, edits, setHalted: (value: boolean) => { halted = value; } };
}

const ETH_LONG = { id: 'p', symbol: 'ETHUSDT', side: 'LONG', entry: 3000, qty: 0.5, upnl: 12.5, upnlPct: 0.83 } as Position;

test('should not poll when no owner id is configured', () => {
  const h = harness({ env: { ...ENV, TELEGRAM_OWNER_IDS: ' ' } });
  assert.equal(h.calls.length, 0);
});

test('should not poll when TELEGRAM_COMMANDS is not on', () => {
  const h = harness({ env: { ...ENV, TELEGRAM_COMMANDS: undefined } });
  assert.equal(h.calls.length, 0);
});

test('should stay silent for a non-owner or a message from another chat', async () => {
  const h = harness();
  await h.feed([message(1, '/status', 99), message(2, '/status', OWNER, 555)]);
  h.stop();
  assert.equal(h.sent().length, 0);
});

test('should reply to owner /positions with the positions from orchestrator state', async () => {
  const h = harness({}, { positions: [ETH_LONG] });
  await h.feed([message(1, '/positions@MyBot')]);
  h.stop();
  const [reply] = h.sent();
  assert.equal(reply.method, 'sendMessage');
  assert.equal(reply.body.chat_id, String(CHAT));
  assert.match(String(reply.body.text), /ETHUSDT LONG qty 0\.5 @ 3000 \| uPnL 12\.50 \(0\.83%\)/);
});

test('should advance the getUpdates offset past the last handled update', async () => {
  const h = harness();
  await h.feed([message(5, '/pnl'), message(6, '/risk')]);
  h.stop();
  const polls = h.calls.filter((c) => c.method === 'getUpdates');
  assert.equal(polls[0].body.offset, 0);
  assert.equal(polls[1].body.offset, 7);
});

test('should engage on a valid confirm and refuse a second press of the same button', async () => {
  const h = harness();
  await h.feed([message(1, '/kill')]);
  assert.equal(h.toggles.length, 0, '/kill alone must not halt');
  const nonce = h.nonce();
  await h.feed([press(2, `kill:${nonce}`), press(3, `kill:${nonce}`)]);
  h.stop();
  assert.equal(h.toggles.length, 1);
  assert.deepEqual(h.edits(), ['Kill-switch ON: new entries refused.', 'This button was already used.']);
});

test('should refuse an expired confirm', async () => {
  let clock = 1_000;
  const h = harness({ now: () => clock });
  await h.feed([message(1, '/kill')]);
  clock += 61_000;
  await h.feed([press(2, `kill:${h.nonce()}`)]);
  h.stop();
  assert.equal(h.toggles.length, 0);
  assert.deepEqual(h.edits(), ['Expired. Send /kill again.']);
});

test('should cancel without halting', async () => {
  const h = harness();
  await h.feed([message(1, '/kill')]);
  await h.feed([press(2, `cancel:${h.nonce()}`)]);
  h.stop();
  assert.equal(h.toggles.length, 0);
  assert.deepEqual(h.edits(), ['Cancelled.']);
});

test('should refuse /kill while already halted, so Telegram can never release the halt', async () => {
  const h = harness();
  h.setHalted(true);
  await h.feed([message(1, '/kill')]);
  h.stop();
  assert.equal(h.toggles.length, 0);
  assert.match(String(h.sent()[0].body.text), /already ON/);
  assert.equal(h.sent()[0].body.reply_markup, undefined);
});

test('should ignore a confirm press from a non-owner', async () => {
  const h = harness();
  await h.feed([message(1, '/kill')]);
  await h.feed([press(2, `kill:${h.nonce()}`, 99)]);
  h.stop();
  assert.equal(h.toggles.length, 0);
  assert.equal(h.sent().filter((c) => c.method === 'answerCallbackQuery').length, 0);
});
