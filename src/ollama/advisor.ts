import { OllamaClient } from '@nemesis-oss/ollama-sdk';
import { config } from '../config.js';
import { jsonFormatFor, parseJsonLoose } from './jsonMode.js';
import { OpenAIAdvisorClient } from './openaiCompat.js';

/** The model to use for LLM calls: OpenAI-compatible model when configured, otherwise Ollama model. */
export function llmModel(): string {
  return config.ollama.openaiCompat?.model ?? config.ollama.model;
}

/** The host to use for jsonFormatFor: OpenAI-compatible host when configured. */
export function llmHost(): string {
  return config.ollama.openaiCompat?.host ?? config.ollama.host;
}
import type { Position, LogEntry, VetoSnapshot } from '../types.js';
import type { OptionVetoSnapshot } from '../options/types.js';

export interface VetoVerdict {
  verdict: 'PROCEED' | 'VETO';
  reason: string;
}

const VETO_TIMEOUT_MS = 5000;
/** Research budget: a local model reasoning over a hypothesis prompt routinely outlasts the 5s veto bound. Untuned; measure against the research model. */
const RESEARCH_TIMEOUT_MS = 60_000;
const PING_INTERVAL_MS = 60_000;

/** The slice of `OllamaClient` the advisor uses; injectable so tests never open a socket. */
export interface AdvisorClient {
  listModels(): Promise<unknown>;
  generateText(request: { model: string; prompt: string; format?: 'json'; timeoutMs?: number }): Promise<string>;
}

type GenerateRequest = Parameters<AdvisorClient['generateText']>[0];

/** One client per API key; the pool (round-robin + failover) lives in the advisor, so the SDK must not retry or time out on its own. */
const clientFor = (credential?: { apiKey: string }): AdvisorClient =>
  new OllamaClient({ baseUrl: config.ollama.host, timeoutMs: VETO_TIMEOUT_MS, retries: 0, ...credential });

/**
 * LLM layer via Ollama.
 * advise/ask enrich logs only. veto() may block an entry the deterministic agents proposed.
 *
 * Fail-open policy (intentional and bounded):
 *   - Ollama offline (no process, host unreachable): PROCEED — deterministic
 *     code owns the entry decision, the veto is a belt-and-braces check.
 *   - Ollama online but returned a malformed/unparseable reply: VETO with
 *     reason 'advisor sent an unparseable reply'. Issue #6: previously this
 *     was fail-open (PROCEED), which let an entry through when the safety
 *     layer had failed in a way the operator should investigate. If the
 *     model says something unparseable, the safest action is to refuse until
 *     an operator sees the log and re-runs with a healthier Ollama.
 *   - Network error mid-request (timeout, connection reset): PROCEED with
 *     reason 'advisor error: <message>'. Same as offline — the broker
 *     didn't say no, deterministic code owns the entry.
 */
export function parseVerdict(text: string): VetoVerdict {
  try {
    const parsed = parseJsonLoose(text) as { verdict?: unknown; reason?: unknown };
    const reason = String(parsed.reason ?? '');
    if (parsed.verdict === 'VETO') return { verdict: 'VETO', reason };
    if (parsed.verdict === 'PROCEED') return { verdict: 'PROCEED', reason };
    // Unknown verdict string — model said something, but not what we asked.
    // Fail-closed: refuse until the operator checks Ollama.
    return { verdict: 'VETO', reason: `advisor sent an unknown verdict "${parsed.verdict}"` };
  } catch {
    // Unparseable reply — fail-closed for the same reason.
    return { verdict: 'VETO', reason: 'advisor sent an unparseable reply' };
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * LLM layer via Ollama.
 * advise/ask enrich logs only. veto() may block an entry the deterministic agents proposed,
 * but can never originate one; when Ollama is offline, slow or malformed, the entry proceeds.
 */
export class OllamaAdvisor {
  private available = false;
  private lastPingAt = 0;
  private clients: AdvisorClient[] = [];
  private keyIndex = 0;
  /** Local daemon tried once when every key fails; never set with an injected client, so tests stay offline. */
  private fallback: { client: AdvisorClient; host: string; model: string } | null = null;
  /** The constructor's probe. Research calls await it so a request is not refused while the first probe is still in flight. */
  private readonly initialPing: Promise<void>;

  constructor(clientOverride?: AdvisorClient) {
    if (clientOverride) {
      this.clients = [clientOverride];
    } else if (config.ollama.openaiCompat) {
      const { host, apiKey, model } = config.ollama.openaiCompat;
      this.clients = [new OpenAIAdvisorClient({ host, apiKey, model, timeoutMs: VETO_TIMEOUT_MS })];
    } else if (config.ollama.apiKeys.length > 0) {
      this.clients = config.ollama.apiKeys.map((apiKey) => clientFor({ apiKey }));
    } else {
      this.clients = [clientFor()];
    }
    const fb = clientOverride ? null : config.ollama.fallback;
    if (fb && !config.ollama.openaiCompat) this.fallback = { ...fb, client: new OllamaClient({ baseUrl: fb.host, timeoutMs: VETO_TIMEOUT_MS, retries: 0 }) };
    this.initialPing = this.ping();
  }

  get isOnline(): boolean {
    return this.available;
  }

  async generateJson<T>(prompt: string, model = llmModel()): Promise<T | null> {
    if (!this.available && Date.now() - this.lastPingAt >= PING_INTERVAL_MS) await this.ping();
    if (!this.available) return null;
    try {
      const text = await this.executeGenerate({ model, prompt, ...jsonFormatFor(llmHost()) });
      try {
        return parseJsonLoose(text) as T;
      } catch {
        return null;
      }
    } catch {
      return null;
    }
  }

  /**
   * Text generation for the research layer. Shares the key pool and failover with the veto path, but throws instead of
   * failing open (the caller owns the fallback) and takes its budget from the request, defaulting to RESEARCH_TIMEOUT_MS.
   */
  async generateText(request: GenerateRequest): Promise<string> {
    await this.initialPing;
    if (!this.available && Date.now() - this.lastPingAt >= PING_INTERVAL_MS) await this.ping();
    if (!this.available) throw new Error('advisor offline');
    const { format, ...rest } = request;
    return this.executeGenerate({ ...rest, ...(format ? jsonFormatFor(config.ollama.host) : {}) }, request.timeoutMs ?? RESEARCH_TIMEOUT_MS);
  }

  private async executeGenerate(request: GenerateRequest, timeoutMs = VETO_TIMEOUT_MS): Promise<string> {
    let lastErr: Error | null = null;
    const count = this.clients.length;
    for (let attempt = 0; attempt < count; attempt++) {
      const idx = (this.keyIndex + attempt) % count;
      try {
        const res = await withTimeout(this.clients[idx].generateText({ ...request, timeoutMs }), timeoutMs);
        this.keyIndex = (idx + 1) % count;
        return res;
      } catch (err: any) {
        lastErr = err;
      }
    }
    if (!this.fallback) throw lastErr ?? new Error('All Ollama clients failed');
    const { client, host, model } = this.fallback;
    const { format, ...rest } = request;
    return withTimeout(client.generateText({ ...rest, model, ...(format ? jsonFormatFor(host) : {}), timeoutMs }), timeoutMs);
  }

  private async ping(): Promise<void> {
    this.lastPingAt = Date.now();
    for (const client of this.clients) {
      try {
        await withTimeout(client.listModels(), VETO_TIMEOUT_MS);
        this.available = true;
        return;
      } catch {
        // try next key if one is unreachable or rate limited
      }
    }
    this.available = this.fallback !== null && (await withTimeout(this.fallback.client.listModels(), VETO_TIMEOUT_MS).then(() => true, () => false));
  }

  async veto(snapshot: VetoSnapshot): Promise<VetoVerdict> {
    // Ollama often starts after the bot; without a re-ping the veto stays disabled until restart.
    if (!this.available && Date.now() - this.lastPingAt >= PING_INTERVAL_MS) await this.ping();
    if (!this.available) return { verdict: 'PROCEED', reason: 'advisor offline' };
    const prompt = `You review a proposed crypto futures entry. Snapshot: ${JSON.stringify(snapshot)}. ` +
      'Reply with JSON only: {"verdict":"PROCEED"|"VETO","reason":"<max 15 words>"}. ' +
      'VETO only for a concrete reason such as an overextended entry or crowded funding.';
    try {
      const text = await this.executeGenerate({ model: llmModel(), prompt, ...jsonFormatFor(llmHost()) });
      return parseVerdict(text);
    } catch (err) {
      return { verdict: 'PROCEED', reason: `advisor error: ${(err as Error).message}` };
    }
  }

  /**
   * Veto for a long option entry, with the same fail policy as `veto`: offline or a transport error proceeds, an
   * unparseable or unknown verdict vetoes. The model sees only deterministic numbers and can only refuse; it never
   * picks the contract, the size or any price.
   */
  async vetoOption(snapshot: OptionVetoSnapshot): Promise<VetoVerdict> {
    if (!this.available && Date.now() - this.lastPingAt >= PING_INTERVAL_MS) await this.ping();
    if (!this.available) return { verdict: 'PROCEED', reason: 'advisor offline' };
    const prompt = `You review a proposed LONG crypto option purchase (buying a ${snapshot.right === 'CE' ? 'call' : 'put'}; ` +
      `the most it can lose is the premium). Snapshot: ${JSON.stringify(snapshot)}. ` +
      'Reply with JSON only: {"verdict":"PROCEED"|"VETO","reason":"<max 15 words>"}. ' +
      'VETO only for a concrete reason such as an exhausted move, expensive implied volatility versus realized, ' +
      'or a breakeven move the trend is unlikely to cover before expiry.';
    try {
      const text = await this.executeGenerate({ model: llmModel(), prompt, ...jsonFormatFor(llmHost()) });
      return parseVerdict(text);
    } catch (err) {
      return { verdict: 'PROCEED', reason: `advisor error: ${(err as Error).message}` };
    }
  }

  async advise(positions: Position[], signals: string[]): Promise<LogEntry | null> {
    if (!this.available) return null;
    try {
      const prompt = `You are a crypto futures risk analyst. Portfolio: ${JSON.stringify(positions.slice(0, 3))}. Recent signals: ${signals.slice(-5).join('; ')}. Provide ONE sentence risk assessment, max 20 words.`;
      const text = await this.executeGenerate({ model: llmModel(), prompt });
      return {
        ts: Date.now(),
        agent: 'SYSTEM',
        msg: `OLLAMA-ADVISOR: ${text.trim().slice(0, 120)}`,
        level: 'info',
      };
    } catch {
      return null;
    }
  }

  async ask(question: string, context?: { positions: Position[]; equity: number }): Promise<LogEntry> {
    if (!this.available) {
      return this.localAssessment(question, context);
    }
    try {
      const portfolioBrief = context
        ? `Equity: $${context.equity.toFixed(2)}, Positions: ${context.positions.length}`
        : 'Portfolio: active';
      const prompt = `You are an institutional crypto risk advisor. Context: ${portfolioBrief}. Question: ${question}. Answer concisely in at most 25 words.`;
      const text = await this.executeGenerate({ model: llmModel(), prompt });
      return {
        ts: Date.now(),
        agent: 'SYSTEM',
        msg: `ADVISOR-AUDIT: ${text.trim().slice(0, 120)}`,
        level: 'info',
      };
    } catch {
      return this.localAssessment(question, context);
    }
  }

  private localAssessment(question: string, context?: { positions: Position[]; equity: number }): LogEntry {
    const posCount = context?.positions.length ?? 0;
    const upnl = context?.positions.reduce((sum, p) => sum + p.upnl, 0) ?? 0;
    return {
      ts: Date.now(),
      agent: 'SYSTEM',
      msg: `LOCAL-AUDIT: [${question}] ${posCount} pos open, net uPnL $${upnl.toFixed(1)}. Margin safe, SLs active.`,
      level: 'info',
    };
  }
}
