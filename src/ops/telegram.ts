import { escapeHtml, toTelegramPayload, type FormattedMessage } from '@nemesis-oss/tg-format';
import { SEVERITY_RANK, type AlertEvent } from './alerts.js';

export { escapeHtml };
export type TelegramChannel = 'alert' | 'trading';
export type TelegramContent = string | FormattedMessage;

export interface TelegramOptions {
  readonly channel?: TelegramChannel;
  readonly silent?: boolean;
}

export interface TelegramDeps {
  readonly fetchImpl?: typeof fetch;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly dryRun?: boolean;
  readonly log?: (line: string) => void;
  readonly silent?: boolean;
}

const SEND_TIMEOUT_MS = 10_000;
const DRY_RUN_PREFIX = '[telegram dry-run]';
const TRADING_CHANNEL_CLASSES: ReadonlySet<string> = new Set(['TRADE', 'SIGNAL', 'SETUP']);

// Truthiness rather than `??`: a blank variable in .env must fall through to the shared bot, not disable sending
const firstValue = (env: Readonly<Record<string, string | undefined>>, keys: readonly string[]): string | undefined => {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
};

const TOKEN_KEYS: Readonly<Record<TelegramChannel, readonly string[]>> = {
  trading: ['TELEGRAM_TRADING_BOT_TOKEN', 'TELEGRAM_BOT_TOKEN'],
  alert: ['TELEGRAM_ALERTBOT_BOT_TOKEN', 'TELEGRAM_BOT_TOKEN'],
};

/** True when a chat id and at least one bot token are present. */
export const telegramConfigured = (env: Readonly<Record<string, string | undefined>> = process.env): boolean =>
  Boolean(firstValue(env, ['TELEGRAM_CHAT_ID']) && (firstValue(env, TOKEN_KEYS.alert) || firstValue(env, TOKEN_KEYS.trading)));

const isDryRun = (env: Readonly<Record<string, string | undefined>>): boolean =>
  ['1', 'true'].includes(env.TELEGRAM_DRY_RUN?.trim().toLowerCase() ?? '');

const safeLog = (log: (line: string) => void, line: string): void => {
  try {
    log(line);
  } catch {
    // a broken logger must not turn a card into a crash
  }
};

/** Sends an HTML card or FormattedMessage; resolves false (never throws) when unconfigured, rejected, timed out or unreachable. */
export async function sendTelegram(text: TelegramContent, opts: TelegramOptions = {}, deps: TelegramDeps = {}): Promise<boolean> {
  const env = deps.env ?? process.env;
  const isFormatted = typeof text === 'object' && text !== null && 'entities' in text;
  const renderedText = isFormatted ? text.toHTML() : text;
  if (deps.dryRun ?? isDryRun(env)) {
    safeLog(deps.log ?? console.log, `${DRY_RUN_PREFIX} ${renderedText}`);
    return true;
  }
  const token = telegramToken(opts.channel ?? 'alert', env);
  const chatId = firstValue(env, ['TELEGRAM_CHAT_ID']);
  if (!token || !chatId) return false;
  const payload = isFormatted ? toTelegramPayload(text) : { text, parse_mode: 'HTML' };
  const reply = await callTelegram(token, 'sendMessage', {
    chat_id: chatId, ...payload, disable_web_page_preview: true, disable_notification: opts.silent ?? false,
  }, { fetchImpl: deps.fetchImpl });
  return reply.ok;
}

/** Bot token for a channel, falling back to the shared bot; undefined when none is set. */
export const telegramToken = (
  channel: TelegramChannel, env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined => firstValue(env, TOKEN_KEYS[channel]);

export interface TelegramReply {
  readonly ok: boolean;
  /** The `result` field of the Bot API response, when the body parsed. */
  readonly result?: unknown;
}

export interface TelegramCallOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** Calls one Bot API method; resolves `{ ok: false }` (never throws) when rejected, timed out, aborted or unreachable. */
export async function callTelegram(
  token: string, method: string, body: Readonly<Record<string, unknown>>, opts: TelegramCallOptions = {},
): Promise<TelegramReply> {
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? SEND_TIMEOUT_MS);
  try {
    const response = await (opts.fetchImpl ?? fetch)(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout,
    });
    return { ok: response.ok, result: await readResult(response) };
  } catch {
    // Not logged: fetch errors can echo the request URL, which contains the bot token
    return { ok: false };
  }
}

// A send is judged by the HTTP status alone; an unreadable body must not turn a delivered card into a failure
async function readResult(response: Response): Promise<unknown> {
  try {
    return ((await response.json()) as { result?: unknown } | null)?.result;
  } catch {
    return undefined;
  }
}

/** Sends an alert card: TRADE/SIGNAL use the trading bot, the rest the alert bot; below IMPORTANT is silent. */
export const sendAlert = (event: AlertEvent, html: string, deps: TelegramDeps = {}): Promise<boolean> =>
  sendTelegram(html, {
    channel: TRADING_CHANNEL_CLASSES.has(event.class) ? 'trading' : 'alert',
    silent: deps.silent ?? (SEVERITY_RANK[event.severity] < SEVERITY_RANK.IMPORTANT),
  }, deps);
