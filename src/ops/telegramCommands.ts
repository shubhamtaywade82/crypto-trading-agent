import { randomUUID } from 'node:crypto';
import type { AppState } from '../types.js';
import { callTelegram, escapeHtml, telegramToken } from './telegram.js';

const POLL_TIMEOUT_S = 25;
const POLL_FETCH_TIMEOUT_MS = (POLL_TIMEOUT_S + 10) * 1000;
const RETRY_DELAY_MS = 5_000;
const CONFIRM_TTL_MS = 60_000;
const HELP = '<b>Commands</b>\n/status /positions /pnl /risk\n/kill: halt new entries (confirm required)';

type Env = Readonly<Record<string, string | undefined>>;

export interface CommandDeps {
  readonly orchestrator: {
    on(event: 'state', listener: (state: Partial<AppState>) => void): unknown;
    toggleKillSwitch(): void;
  };
  readonly isHalted: () => boolean;
  readonly env?: Env;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

interface CommandConfig { readonly token: string; readonly chatId: string; readonly owners: ReadonlySet<string> }

interface TgUpdate {
  update_id: number;
  message?: { chat: { id: number }; from?: { id: number }; text?: string };
  callback_query?: { id: string; from: { id: number }; data?: string; message?: { chat: { id: number }; message_id: number } };
}

/** Null unless TELEGRAM_COMMANDS=on with a token, a chat and at least one owner id: no owners means nobody may command. */
function commandConfig(env: Env): CommandConfig | null {
  const token = telegramToken('alert', env);
  const chatId = env.TELEGRAM_CHAT_ID?.trim();
  const owners = new Set((env.TELEGRAM_OWNER_IDS ?? '').split(',').map((id) => id.trim()).filter(Boolean));
  if (env.TELEGRAM_COMMANDS?.trim().toLowerCase() !== 'on' || !token || !chatId || owners.size === 0) return null;
  return { token, chatId, owners };
}

const num = (value: number | null | undefined, digits = 2): string => (value == null ? 'n/a' : value.toFixed(digits));

export function formatStatus(state: Partial<AppState>, halted: boolean): string {
  return [
    '<b>Status</b>',
    `mode: ${escapeHtml(state.mode ?? 'n/a')}`,
    `venue: ${escapeHtml(state.venue ? `${state.venue.name} (${state.venue.state})` : 'n/a')}`,
    `ws: ${escapeHtml(state.wsStatus ?? 'n/a')}`,
    `kill-switch: ${halted ? 'ON, new entries refused' : 'off'}`,
    `equity: ${num(state.equity)}`,
  ].join('\n');
}

export function formatPositions(state: Partial<AppState>): string {
  const positions = state.positions ?? [];
  if (positions.length === 0) return 'No open positions.';
  const lines = positions.map((p) =>
    `${escapeHtml(p.symbol)} ${p.side} qty ${p.qty} @ ${p.entry} | uPnL ${num(p.upnl)} (${num(p.upnlPct)}%)`);
  return ['<b>Positions</b>', ...lines].join('\n');
}

export const formatPnl = (state: Partial<AppState>): string =>
  `<b>PnL</b>\ntotal: ${num(state.totalPnl)} (${num(state.totalPnlPct)}%)\nunrealized: ${num(state.upnl)}\nmax drawdown: ${num(state.maxDd)}%`;

export const formatRisk = (state: Partial<AppState>): string =>
  `<b>Risk</b>\nexposure: ${num(state.exposurePct)}%\nmargin used: ${num(state.marginUsed)}\nmin liq distance: ${num(state.minLiqDistancePct)}%`;

/** Starts long-polling for owner commands; returns a stop function. Does nothing unless fully configured. */
export function startTelegramCommands(deps: CommandDeps): () => void {
  const config = commandConfig(deps.env ?? process.env);
  if (!config) return () => {};
  let state: Partial<AppState> = {};
  deps.orchestrator.on('state', (partial) => { state = { ...state, ...partial }; });
  const controller = new AbortController();
  const handle = createHandler(config, deps, () => state);
  void pollLoop(config, deps, handle, controller.signal);
  return () => controller.abort();
}

async function pollLoop(config: CommandConfig, deps: CommandDeps, handle: (u: TgUpdate) => Promise<void>, signal: AbortSignal): Promise<void> {
  let offset = 0;
  let failing = false;
  while (!signal.aborted) {
    const reply = await callTelegram(config.token, 'getUpdates', {
      offset, timeout: POLL_TIMEOUT_S, allowed_updates: ['message', 'callback_query'],
    }, { fetchImpl: deps.fetchImpl, timeoutMs: POLL_FETCH_TIMEOUT_MS, signal });
    if (signal.aborted) return;
    if (!reply.ok || !Array.isArray(reply.result)) {
      // 409 here usually means another process polls the same alert-bot token
      if (!failing) deps.log?.('Telegram commands: getUpdates failing, retrying every 5s');
      failing = true;
      await abortableDelay(RETRY_DELAY_MS, signal);
      continue;
    }
    failing = false;
    for (const update of reply.result as TgUpdate[]) {
      // Advance first, so an update that keeps failing is not redelivered forever
      offset = update.update_id + 1;
      await handle(update).catch((err: unknown) => deps.log?.(`Telegram command failed: ${err instanceof Error ? err.message : String(err)}`));
    }
  }
}

const abortableDelay = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

interface HandlerContext {
  readonly config: CommandConfig;
  readonly deps: CommandDeps;
  readonly pending: Map<string, number>;
  readonly now: () => number;
  readonly getState: () => Partial<AppState>;
}

const call = (ctx: HandlerContext, method: string, body: Record<string, unknown>) =>
  callTelegram(ctx.config.token, method, body, { fetchImpl: ctx.deps.fetchImpl });

const reply = (ctx: HandlerContext, text: string, extra: Record<string, unknown> = {}) =>
  call(ctx, 'sendMessage', { chat_id: ctx.config.chatId, text, parse_mode: 'HTML', ...extra });

// Anyone else gets silence, so the bot does not reveal that it answers commands
const isOwnerInChat = (config: CommandConfig, fromId: number | undefined, chatId: number | undefined): boolean =>
  fromId !== undefined && config.owners.has(String(fromId)) && String(chatId) === config.chatId;

async function onCommand(ctx: HandlerContext, text: string): Promise<void> {
  const command = text.trim().split(/\s+/)[0].split('@')[0].toLowerCase();
  const state = ctx.getState();
  if (command === '/status') await reply(ctx, formatStatus(state, ctx.deps.isHalted()));
  else if (command === '/positions') await reply(ctx, formatPositions(state));
  else if (command === '/pnl') await reply(ctx, formatPnl(state));
  else if (command === '/risk') await reply(ctx, formatRisk(state));
  else if (command === '/kill') await askKillConfirm(ctx);
  else await reply(ctx, HELP);
}

async function askKillConfirm(ctx: HandlerContext): Promise<void> {
  // Releasing the halt stays a cockpit action: a leaked token or phone can stop trading, never restart it
  if (ctx.deps.isHalted()) {
    await reply(ctx, 'Kill-switch is already ON. Release it from the cockpit.');
    return;
  }
  const nonce = randomUUID();
  ctx.pending.set(nonce, ctx.now() + CONFIRM_TTL_MS);
  await reply(ctx, 'Halt new entries? Open positions keep their stops.', {
    reply_markup: { inline_keyboard: [[
      { text: 'Confirm halt', callback_data: `kill:${nonce}` },
      { text: 'Cancel', callback_data: `cancel:${nonce}` },
    ]] },
  });
}

/** Applies one confirm/cancel press and returns the text that replaces the prompt; each nonce works once. */
function resolveKillPress(ctx: HandlerContext, data: string): string {
  const [action, nonce = ''] = data.split(':');
  const expiresAt = ctx.pending.get(nonce);
  ctx.pending.delete(nonce);
  if (expiresAt === undefined) return 'This button was already used.';
  if (action === 'cancel') return 'Cancelled.';
  if (action !== 'kill' || ctx.now() > expiresAt) return 'Expired. Send /kill again.';
  if (ctx.deps.isHalted()) return 'Kill-switch is already ON.';
  ctx.deps.orchestrator.toggleKillSwitch();
  return ctx.deps.isHalted() ? 'Kill-switch ON: new entries refused.' : 'Kill-switch did not engage; check the cockpit.';
}

function createHandler(config: CommandConfig, deps: CommandDeps, getState: () => Partial<AppState>) {
  const ctx: HandlerContext = { config, deps, pending: new Map(), now: deps.now ?? Date.now, getState };
  return async (update: TgUpdate): Promise<void> => {
    const { message, callback_query: query } = update;
    if (message?.text && isOwnerInChat(config, message.from?.id, message.chat.id)) return onCommand(ctx, message.text);
    if (!query?.data || !query.message || !isOwnerInChat(config, query.from.id, query.message.chat.id)) return;
    const result = resolveKillPress(ctx, query.data);
    await call(ctx, 'answerCallbackQuery', { callback_query_id: query.id });
    await call(ctx, 'editMessageText', { chat_id: config.chatId, message_id: query.message.message_id, text: result });
  };
}
