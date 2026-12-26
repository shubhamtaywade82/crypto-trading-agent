import assert from 'node:assert/strict';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { OllamaClient, OllamaUnsupportedCapabilityError } from '@nemesis-oss/ollama-sdk';
import { OllamaAdvisor } from '../src/ollama/advisor.js';
import { config } from '../src/config.js';
import { SmcExecutionAdvisor } from '../src/strategies/smc-ml/SmcExecutionAdvisor.js';
import { SmcMlRuntime } from '../src/strategies/smc-ml/SmcMlRuntime.js';
import { FleetLlmService } from '../src/fleet/FleetLlmService.js';
import type { PromptInput } from '../src/fleet/FleetPrompt.js';
import type { SMCDecisionContext } from '../src/strategies/smc-ml/types.js';
import type { VetoSnapshot } from '../src/types.js';

// Wire-level tests: the real @nemesis-oss/ollama-sdk talks HTTP to a fake Ollama daemon on loopback.
// Unit tests elsewhere inject fake clients; these prove the requests the SDK actually sends.

interface RecordedRequest {
  path: string;
  authorization: string | undefined;
  body: Record<string, unknown> | null;
}

type Reply = { status: number; body: unknown; delayMs?: number } | 'hang';
type Handler = (request: RecordedRequest) => Reply;

interface FakeOllama {
  url: string;
  requests: RecordedRequest[];
  generates: () => RecordedRequest[];
  close: () => Promise<void>;
}

/** Records every request the SDK sends and answers `/api/generate` from `handler`; `/api/tags` always succeeds. */
async function startFakeOllama(host: string, handler: Handler): Promise<FakeOllama> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => { raw += chunk; });
    req.on('end', () => {
      const request: RecordedRequest = {
        path: req.url ?? '',
        authorization: req.headers.authorization,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : null,
      };
      requests.push(request);
      const reply: Reply = request.path === '/api/tags' ? { status: 200, body: { models: [{ name: config.ollama.model }] } } : handler(request);
      if (reply === 'hang') return; // never answer: the SDK timeout must abort the socket
      const send = () => {
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply.body));
      };
      if (reply.delayMs) setTimeout(send, reply.delayMs);
      else send();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://${host}:${port}`,
    requests,
    generates: () => requests.filter((request) => request.path === '/api/generate'),
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

/**
 * SDK >= 1.24 classifies the whole loopback range (and RFC1918) as local; the cloud branch is reachable
 * only through an *.ollama.com hostname. So the fake daemon binds 127.0.0.1 and this harness
 * monkeypatches globalThis.fetch to transparently rewrite wire-test.ollama.com -> 127.0.0.1:port.
 * The SDK still takes its REAL cloud branch — Bearer auth, format refused — because classification
 * is URL-string based; only the transport is redirected. The patch is undone in close().
 */
async function startCloudLikeDaemon(handler: Handler): Promise<FakeOllama> {
  const daemon = await startFakeOllama('127.0.0.1', handler);
  const realPort = new URL(daemon.url).port;
  const cloudHost = 'wire-test.ollama.com';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (typeof rawUrl === 'string' && rawUrl.includes(`//${cloudHost}`)) {
      const rewritten = new URL(rawUrl);
      rewritten.hostname = '127.0.0.1'; // hostname swap only: the port stays bound to the fake daemon
      return originalFetch(rewritten, init);
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  return {
    ...daemon,
    url: `http://${cloudHost}:${realPort}`,
    close: async () => {
      globalThis.fetch = originalFetch;
      await daemon.close();
    },
  };
}

const ollamaReply = (response: string): { status: number; body: unknown } => ({ status: 200, body: { model: config.ollama.model, response, done: true } });

/** Points the shared config at one daemon and key pool for a single test, restoring it afterwards. */
async function withOllama(host: string, apiKeys: string[], run: () => Promise<void>): Promise<void> {
  const previous = { host: config.ollama.host, apiKeys: config.ollama.apiKeys, fallback: config.ollama.fallback, openCodeGo: config.ollama.openCodeGo };
  // No local fallback: these tests prove the cloud path and must never reach a real daemon on this machine
  // Clear openCodeGo so the advisor uses OllamaClient (not OpenCodeGoAdvisorClient) against the fake daemon
  Object.assign(config.ollama, { host, apiKeys, fallback: null, openCodeGo: null });
  try {
    await run();
  } finally {
    Object.assign(config.ollama, previous);
  }
}

async function untilOnline(advisor: OllamaAdvisor): Promise<void> {
  for (let i = 0; i < 200 && !advisor.isOnline; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(advisor.isOnline, true, 'advisor never reached the fake daemon through the SDK');
}

const snapshot: VetoSnapshot = {
  symbol: 'BTCUSDT', side: 'LONG', regime: 'HIGH', distanceFromLineAtr: 1, rsi: 55, fundingRate: 0.0001,
  entry: 100, stopLoss: 95, takeProfit: 112,
};

const smcContext = (): SMCDecisionContext => ({
  analysis: {
    symbol: 'BTCUSDT', generatedAt: 2, price: 100, timeframes: {},
    confluence: { direction: 'LONG', score: 0.8, frameScores: [], agreement: 1, reasons: ['1h: BOS bullish'], noTradeReasons: [] },
    candidates: [{
      direction: 'LONG', entrySource: 'MARKET', entryPrice: 100, protectedSwing: 98, atr14: 1, stopLoss: 97, tp1: 103, tp2: 106,
      riskPerUnit: 3, riskAtr: 3, sourceBreak: { type: 'BOS', timeframe: '1h', level: 99, time: 1, retestProbability: 0.6 },
    }],
  },
  portfolioState: 'NO_POSITION', positionQty: 0, currentMark: 100,
});

const OPEN_LONG = '{"action":"OPEN","side":"LONG","entrySource":"MARKET","reason":"aligned"}';

test('veto and ping reach a local daemon through the real SDK, with JSON mode on the wire', async () => {
  const daemon = await startFakeOllama('127.0.0.1', () => ollamaReply('{"verdict":"VETO","reason":"crowded funding"}'));
  try {
    await withOllama(daemon.url, [], async () => {
      const advisor = new OllamaAdvisor();
      await untilOnline(advisor);
      assert.deepEqual(await advisor.veto(snapshot), { verdict: 'VETO', reason: 'crowded funding' });
      assert.ok(daemon.requests.some((request) => request.path === '/api/tags'), 'ping must list models');
      const [generate] = daemon.generates();
      assert.equal(generate?.body?.model, config.ollama.model);
      assert.equal(generate?.body?.format, 'json');
      assert.equal(generate?.body?.stream, false);
    });
  } finally {
    await daemon.close();
  }
});

test('a cloud-classified host gets the Bearer key and no format field, and generateJson parses a fenced reply', async () => {
  const daemon = await startCloudLikeDaemon(() => ollamaReply('```json\n{"a":1}\n```'));
  try {
    await withOllama(daemon.url, ['k-test'], async () => {
      const advisor = new OllamaAdvisor();
      await untilOnline(advisor);
      assert.deepEqual(await advisor.generateJson<{ a: number }>('p'), { a: 1 });
      const [generate] = daemon.generates();
      assert.equal(generate?.authorization, 'Bearer k-test');
      assert.equal(generate?.body?.format, undefined, 'no format may reach a cloud-classified host');
    });
  } finally {
    await daemon.close();
  }
});

test('the SDK refuses format on a cloud-classified host before any request, which is why jsonMode omits it', async () => {
  const daemon = await startCloudLikeDaemon(() => ollamaReply('{}'));
  try {
    const client = new OllamaClient({ baseUrl: daemon.url, retries: 0 });
    await assert.rejects(client.generateText({ model: 'm', prompt: 'p', format: 'json' }), OllamaUnsupportedCapabilityError);
    assert.equal(daemon.generates().length, 0);
  } finally {
    await daemon.close();
  }
});

test('a 500 from the daemon is not retried by the SDK, and the veto fails open with the error', async () => {
  const daemon = await startFakeOllama('127.0.0.1', () => ({ status: 500, body: { error: 'runner crashed' } }));
  try {
    await withOllama(daemon.url, [], async () => {
      const advisor = new OllamaAdvisor();
      await untilOnline(advisor);
      const verdict = await advisor.veto(snapshot);
      assert.equal(verdict.verdict, 'PROCEED');
      assert.match(verdict.reason, /^advisor error: /);
      assert.equal(daemon.generates().length, 1, 'retries: 0 must mean exactly one attempt');
    });
  } finally {
    await daemon.close();
  }
});

test('research generateText keeps its own budget past the 5s veto bound, and the SDK enforces it', async () => {
  const daemon = await startFakeOllama('127.0.0.1', () => ({ ...ollamaReply('slow but fine'), delayMs: 5200 }));
  try {
    await withOllama(daemon.url, [], async () => {
      const advisor = new OllamaAdvisor();
      await untilOnline(advisor);
      assert.equal(await advisor.generateText({ model: config.ollama.model, prompt: 'research' }), 'slow but fine');
    });
  } finally {
    await daemon.close();
  }
});

test('an unreachable daemon leaves the advisor offline and the veto proceeds without waiting', async () => {
  const closed = await startFakeOllama('127.0.0.1', () => ollamaReply('{}'));
  const { url } = closed;
  await closed.close(); // the port now refuses connections
  await withOllama(url, [], async () => {
    const started = Date.now();
    const advisor = new OllamaAdvisor();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(advisor.isOnline, false);
    assert.deepEqual(await advisor.veto(snapshot), { verdict: 'PROCEED', reason: 'advisor offline' });
    const decision = await new SmcExecutionAdvisor({ host: url, model: 'm' }).decide(smcContext());
    assert.equal(decision.action, 'HOLD');
    assert.ok(Date.now() - started < 3000, 'a refused connection must fail fast, not wait out the timeout');
  });
});

test('a rate-limited key fails over to the next key, each request carrying its own Bearer token', async () => {
  const daemon = await startCloudLikeDaemon((request) =>
    request.authorization === 'Bearer k-1' ? { status: 429, body: { error: 'rate limit' } } : ollamaReply('{"verdict":"VETO","reason":"second key"}'));
  try {
    await withOllama(daemon.url, ['k-1', 'k-2'], async () => {
      const advisor = new OllamaAdvisor();
      await untilOnline(advisor);
      assert.deepEqual(await advisor.veto(snapshot), { verdict: 'VETO', reason: 'second key' });
      assert.deepEqual(daemon.generates().map((request) => request.authorization), ['Bearer k-1', 'Bearer k-2']);
    });
  } finally {
    await daemon.close();
  }
});

test('SMC advisor decides through the real SDK on a local daemon, with JSON mode on the wire', async () => {
  const daemon = await startFakeOllama('127.0.0.1', () => ollamaReply(OPEN_LONG));
  try {
    const decision = await new SmcExecutionAdvisor({ host: daemon.url, model: 'm' }).decide(smcContext());
    assert.equal(decision.action, 'OPEN');
    const [generate] = daemon.generates();
    assert.deepEqual([generate?.body?.model, generate?.body?.format, generate?.body?.stream], ['m', 'json', false]);
  } finally {
    await daemon.close();
  }
});

test('SMC advisor fails closed near its timeout when the daemon never answers', async () => {
  const daemon = await startFakeOllama('127.0.0.1', () => 'hang');
  try {
    const started = Date.now();
    const decision = await new SmcExecutionAdvisor({ host: daemon.url, model: 'm', timeoutMs: 150 }).decide(smcContext());
    assert.equal(decision.action, 'HOLD');
    assert.ok(Date.now() - started < 2000, 'must give up near the configured timeout');
  } finally {
    await daemon.close();
  }
});

/** Cloud-like daemon that refuses any generate without the expected Bearer token, as ollama.com does. */
const requireBearer = (token: string): Handler => (request) =>
  request.authorization === `Bearer ${token}` ? ollamaReply(OPEN_LONG) : { status: 401, body: { error: 'unauthorized' } };

test('SMC advisor authenticates against a cloud-classified host with the configured key', async () => {
  const daemon = await startCloudLikeDaemon(requireBearer('k-smc'));
  try {
    const decision = await new SmcExecutionAdvisor({ host: daemon.url, model: 'm', apiKey: 'k-smc' }).decide(smcContext());
    assert.equal(decision.action, 'OPEN', 'an unauthenticated cloud call is refused (401) and fails closed to HOLD');
    const [generate] = daemon.generates();
    assert.equal(generate?.authorization, 'Bearer k-smc');
    assert.equal(generate?.body?.format, undefined);
  } finally {
    await daemon.close();
  }
});

test('SmcMlRuntime.fromConfig hands the configured Ollama key to the SMC advisor', async () => {
  const daemon = await startCloudLikeDaemon(requireBearer('k-runtime'));
  try {
    await withOllama(daemon.url, ['k-runtime'], async () => {
      const runtime = SmcMlRuntime.fromConfig();
      const advisor = (runtime as unknown as { advisor: SmcExecutionAdvisor }).advisor;
      assert.equal((await advisor.decide(smcContext())).action, 'OPEN');
      assert.equal(daemon.generates()[0]?.authorization, 'Bearer k-runtime');
    });
  } finally {
    await daemon.close();
  }
});

// ---- LLM fleet: its calls go through the same SDK surface as the advisor ----

const FLEET_LONG = '{"action":"ENTER_LONG","entry":100,"stopLoss":98,"takeProfit":103,"confidence":0.8,"reason":"reclaimed support"}';

const fleetInput = (): PromptInput => ({
  symbol: 'ETHUSDT',
  currentPrice: 100,
  btcContext: { price: 60_000, trend1h: 'BULLISH', trend15m: 'SIDEWAYS', change24hPct: 1.2 },
  symbolContext: { price: 100, trend1h: 'BULLISH', trend15m: 'BULLISH', change24hPct: 2.5, atr14: 1, support: 98, resistance: 104, recentHigh: 104, recentLow: 97 },
});

test('FleetLlm analyze sends the trading prompt in JSON mode with its sampling options, and parses a thinking-wrapped reply', async () => {
  const daemon = await startFakeOllama('127.0.0.1', () => ollamaReply(`<think>weighing support</think>${FLEET_LONG}`));
  try {
    const rec = await new FleetLlmService({ host: daemon.url, model: 'beam' }).analyze(fleetInput());
    assert.deepEqual(rec, { action: 'ENTER_LONG', confidence: 0.8, reason: 'reclaimed support' }, 'model stop/target are ignored');
    const [generate] = daemon.generates();
    assert.equal(generate?.body?.model, 'beam');
    assert.equal(generate?.body?.format, 'json');
    assert.equal(generate?.body?.stream, false);
    assert.deepEqual(generate?.body?.options, { temperature: 0, top_p: 0.9, num_predict: 200 });
    assert.equal(generate?.body?.think, false, 'no billed thinking tokens on a direction call');
    assert.match(String(generate?.body?.prompt), /ETHUSDT/);
    assert.match(String(generate?.body?.prompt), /^You are an elite/, 'static text first, so the prefix is cacheable');
  } finally {
    await daemon.close();
  }
});

test('FleetLlm analyze returns null on a daemon error and makes exactly one attempt', async (t: TestContext) => {
  t.mock.method(console, 'error', () => {});
  const daemon = await startFakeOllama('127.0.0.1', () => ({ status: 404, body: { error: 'model not found' } }));
  try {
    assert.equal(await new FleetLlmService({ host: daemon.url }).analyze(fleetInput()), null);
    assert.equal(daemon.generates().length, 1);
  } finally {
    await daemon.close();
  }
});

test('FleetLlm falls back to the local model once every cloud key fails', async (t: TestContext) => {
  t.mock.method(console, 'warn', () => {});
  const cloud = await startFakeOllama('127.0.0.1', () => ({ status: 402, body: { error: 'Add usage credits' } }));
  const local = await startFakeOllama('127.0.0.1', () => ollamaReply(FLEET_LONG));
  try {
    const llm = new FleetLlmService({ host: cloud.url, model: 'nemotron-3-super', apiKeys: ['k1', 'k2'], fallback: { host: local.url, model: 'qwen2.5:0.5b' } });
    assert.equal((await llm.analyze(fleetInput()))?.action, 'ENTER_LONG');
    assert.equal(cloud.generates().length, 2, 'every key is tried first');
    const [generate] = local.generates();
    assert.equal(generate?.body?.model, 'qwen2.5:0.5b');
    assert.equal(generate?.body?.think, false);
  } finally {
    await cloud.close();
    await local.close();
  }
});

test('FleetLlm analyze gives up near its timeout when the daemon never answers', async (t: TestContext) => {
  t.mock.method(console, 'error', () => {});
  const daemon = await startFakeOllama('127.0.0.1', () => 'hang');
  try {
    const started = Date.now();
    assert.equal(await new FleetLlmService({ host: daemon.url, timeoutMs: 150 }).analyze(fleetInput()), null);
    assert.ok(Date.now() - started < 2000, 'must give up near the configured timeout');
  } finally {
    await daemon.close();
  }
});

test('FleetLlm analyze against a cloud-classified host sends its key and no format', async () => {
  const daemon = await startCloudLikeDaemon((request) =>
    request.authorization === 'Bearer k-fleet' ? ollamaReply(FLEET_LONG) : { status: 401, body: { error: 'unauthorized' } });
  try {
    const rec = await new FleetLlmService({ host: daemon.url, apiKey: 'k-fleet' }).analyze(fleetInput());
    assert.equal(rec?.action, 'ENTER_LONG');
    const [generate] = daemon.generates();
    assert.equal(generate?.authorization, 'Bearer k-fleet');
    assert.equal(generate?.body?.format, undefined);
  } finally {
    await daemon.close();
  }
});

test('FleetLlm analyze fails over to the next key and rotates across every key', async () => {
  const daemon = await startCloudLikeDaemon((request) =>
    request.authorization === 'Bearer k-dead' ? { status: 429, body: { error: 'rate limited' } } : ollamaReply(FLEET_LONG));
  try {
    const llm = new FleetLlmService({ host: daemon.url, apiKeys: ['k-dead', 'k-a', 'k-b'] });
    for (let call = 0; call < 3; call++) assert.equal((await llm.analyze(fleetInput()))?.action, 'ENTER_LONG');
    const keys = daemon.generates().map((request) => request.authorization);
    assert.deepEqual(keys, ['Bearer k-dead', 'Bearer k-a', 'Bearer k-b', 'Bearer k-dead', 'Bearer k-a']);
  } finally {
    await daemon.close();
  }
});
