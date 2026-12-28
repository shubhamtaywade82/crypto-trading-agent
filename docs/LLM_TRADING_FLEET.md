# LLM Autonomous 24/7 Multi-Symbol Trading Fleet

A real-time, autonomous trading agent running on Binance USD-M Futures market data and powered by an Ollama Cloud free-tier model, `beam` by default (the **control model** — see [Model Selection](#6-model-selection--ab-routing)), connected to isolated accounts on `paper_exchange`.

---

## 1. Architectural Overview

```
                      ┌──────────────────────────────────────────────┐
                      │             Binance Market Data              │
                      │  - Real-time Sub-Second WebSocket Trades     │
                      │  - 15m & 1h Candles (multi-timeframe)        │
                      └──────────────────────┬───────────────────────┘
                                             │
                                             ▼
                      ┌──────────────────────────────────────────────┐
                      │         BTC Market Context Aggregator        │
                      │   (BTCUSDT used strictly as macro anchor)    │
                      └──────────────────────┬───────────────────────┘
                                             │
                                             ▼
                                    [ ETHUSDT Worker ]   ◄── SOLUSDT / XRPUSDT 1h trend + 24h
                                    Account: `...-eth`       (alt breadth, context only)
                                             │  one call per closed 15m candle
                                             ▼
                      ┌──────────────────────────────────────────────┐
                      │    Cloud LLM (default: beam control)         │
                      │   - Swappable per symbol (FleetModels.ts)    │
                      │   - Dynamic SL / TP / Entry Decision         │
                      │   - Min 5% Return on Capital Target          │
                      └──────────────────────┬───────────────────────┘
                                             │
                                             ▼
                      ┌──────────────────────────────────────────────┐
                      │           paper_exchange Execution           │
                      │   - $980.00 Margin per position              │
                      │   - 10x Isolated Leverage                    │
                      │   - Instant WebSocket SL/TP Triggers         │
                      │   - Real-Time Live TUI Dashboard             │
                      └──────────────────────────────────────────────┘
```

---

## 2. Capital & Margin Allocation ($980 Margin on $1,000 Account)

### Sizing Mechanics
* **Account Initial Balance**: **$1,000.00 USD** per symbol account.
* **Effective Margin Used**: **$980.00 USD** (98% of total account capital).
* **Position Leverage**: **10x Isolated**.
* **Position Notional**: **$9,800.00 USD** ($980 × 10).
* **Buffer Kept in Cash**: **$20.00 USD** (2%).

### Why Reserve a $20.00 Fee Buffer?
When opening a futures position, the exchange validates available balance before placing the fill:
$$\text{Required Balance} = \text{Initial Margin} + \text{Taker Fee}$$

If the system committed 100% ($1,000.00) to margin:
1. At 10x leverage, notional is $10,000.00.
2. The taker fee (~0.04% – 0.05%) requires ~$4.00 to $5.00 cash upfront.
3. Total required balance becomes $1,004.50.
4. Because the balance is only $1,000.00, the exchange throws `402 Payment Required: account has 1000.0 available, needs 1004.50`.

Reserving 2% ($20.00) allows the order to fill reliably without hitting margin errors, while still deploying 98% of available capital into the trade.

---

## 3. Trade Objectives & Strategy Rules

1. **BTC Macro Anchor**:
   * `BTCUSDT` is monitored continuously for 1h/15m trend direction, momentum, and 24h performance. It is used as the macro market anchor and is not traded directly by the worker fleet.
2. **Minimum 5% Capital Profit Target**:
   * At 10x leverage, achieving a **5% return on capital** requires at minimum a **0.50% price move**:
     $$\text{Target Return} = \text{Price Move \%} \times \text{Leverage} \ge 0.5\% \times 10 = 5\%$$
   * For **LONG**: `takeProfit >= currentPrice * 1.005`
   * For **SHORT**: `takeProfit <= currentPrice * 0.995`
3. **Strict Invalidation (SL)**:
   * The LLM picks direction only (`ENTER_LONG` / `ENTER_SHORT` / `HOLD`, temperature 0). Stop and target are computed
     deterministically by `fleetLevels()`: stop 1.5x ATR(14, 15m) from entry, target 2R (floored at 0.5%). A model-invented
     stop at 10x leverage varies run to run and sets the liquidation risk, so the model never chooses it.
4. **Real-Time Exit Execution**:
   * Stop Loss and Take Profit levels are evaluated **instantly on every sub-second Binance WebSocket price tick** rather than waiting for candle closes.

---

## 4. Isolated Paper Accounts

Each symbol runs in an independent, isolated ledger on `paper_exchange`:

| Symbol | Paper Account ID | Starting Margin | Leverage | Margin Type |
| :--- | :--- | :--- | :--- | :--- |
| **ETHUSDT** | `crypto-fleet-eth` | $1,000.00 | 10x | Isolated |

Only ETHUSDT is traded (`FLEET_SYMBOLS` in `FleetSupervisor.ts`); SOLUSDT and XRPUSDT feed the prompt as alt breadth.
The model is asked once per 15m candle (not every 10s evaluation cycle), with thinking off and the reply capped at 200
tokens; the static instructions open the prompt so providers bill them at the cached-input rate.

---

## 5. Running the 24/7 Live Fleet

### Prerequisites
1. Set `OLLAMA_HOST=https://ollama.com` and up to five Ollama Cloud keys as `OLLAMA_API_KEY_1` … `OLLAMA_API_KEY_5`.
   The fleet rotates across every key per call and fails over to the next key on an error or rate limit.
2. Ensure the local paper exchange backend is up:
   ```bash
   cd /home/nemesis/projects/apps/paper_exchange && docker compose up -d
   ```

### Launch Command
From the `crypto-trading-agent` project directory:
```bash
npm run fleet            # alias for: npx tsx scripts/run-fleet.ts
```

Equivalently: `npm run fleet:shadow` (same command — the fleet ships in shadow mode; entries stay off).

Entry execution is opt-in and deliberately not an npm alias. To arm entries the operator must
set the environment variable explicitly on the command line, so the decision is visible in
shell history and process listings:
```bash
FLEET_ENTRIES=on npx tsx scripts/run-fleet.ts
```

For long production runs spanning weeks with memory capping:
```bash
NODE_OPTIONS="--max-old-space-size=512" npm run fleet
```

### Dashboard View
The runner displays a continuous live terminal cockpit updated up to 4 times per second via real-time WebSocket ticks:
* System uptime & clock.
* Symbol state (`IDLE`, `ANALYZING`, `IN_POSITION`).
* Real-time mark price, entry price, position size, and uPnL.
* Total realized PnL and current account equity.
* Latest LLM rationale and SL/TP levels — each symbol's reasoning is prefixed with its model tag, and the footer shows the fleet's model assignment.

---

## 5b. Embedded in `npm run dev` (the FLEET view)

The fleet also runs **inside the main dev cockpit** — `npm run dev` hosts a `FleetSupervisor`
(`src/fleet/FleetSupervisor.ts`) that shares the exact worker code path with the standalone
runner (`SymbolTraderWorker` + `FleetLlmService` + `FleetModels`), so embedded and standalone
behavior are identical by construction. Press **Tab** or **m** to cycle views:
`cockpit → MTF → liquidity → FLEET`.

Properties of the embedded fleet:

* **Self-contained**: it runs its own Binance market-data snapshot loop and trade WebSocket —
  hosting the fleet adds zero code paths to the main agent's decision loop.
* **Parks, never blocks**: without `PAPER_EXCHANGE_API_KEY` (or with `FLEET_IN_DEV=off`) the
  supervisor parks itself with a cockpit log line explaining why; `npm run dev` starts normally
  and the FLEET view shows the parked explanation and the enable instructions.
* **Sends its own `[FLEET]` Telegram trade notifications**: every worker's entry fill (buy/sell),
  exit fill (stop-loss / take-profit / break-even) and break-even lock posts a `[FLEET] SYMBOL
  BUY/SELL` card (`src/fleet/FleetTelegram.ts`) to the same Telegram bot/chat config the
  operator already uses (`TELEGRAM_TRADING_BOT_TOKEN` or `TELEGRAM_BOT_TOKEN`, plus
  `TELEGRAM_CHAT_ID`) — nothing new to configure. The card carries the symbol, the order side,
  the entry/exit price, SL/TP, the realized PnL on exits, the model tag that produced the
  decision, and the model's stated reason. Two guarantees hold by construction: (1) the fleet
  never touches the main agent's alert pipeline — no `sendAlert`, no `AlertEvent`, no
  `NotificationEngine`, no opsHooks (enforced by a unit test; the fleet calls only the low-level
  `sendTelegram`) — so the main agent's alert stream is unaffected and every fleet card is
  visually distinguishable by its `[FLEET]` prefix; (2) notifications are fire-and-forget —
  unconfigured Telegram or a Telegram outage silently skips sending and trading continues.
  Opt out with `FLEET_TELEGRAM=off`. Shadow-mode decisions (no order) never notify; only
  actual fills and protection moves do. The same notifications run in the standalone fleet.
* **Same entry rule as standalone**: entries stay OFF (shadow, R1) unless the operator exports
  `FLEET_ENTRIES=on` on the command line.
* Same model selection as the standalone runner (`--model`, `--route`, `FLEET_MODEL`,
  `FLEET_MODEL_ROUTE`, `--host`, `--timeout-ms` flags/env all work on `npm run dev` too).

```bash
npm run dev                                        # fleet embeds in shadow mode when the token exists
FLEET_IN_DEV=off npm run dev                       # main agent only, no embedded fleet
FLEET_MODEL_ROUTE='ETH=qwen3.5:2b' npm run dev     # embedded A/B routing, same rules as standalone
FLEET_ENTRIES=on npm run dev                     # ARM entries in the embedded fleet (explicit, visible)
```

---

## 6. Model Selection & A/B Routing

The fleet's decision LLM is **not hard-coded**. `FleetLlmService` is model-agnostic — the
prompt and the JSON validation contract are identical for every model — and the runner
accepts a fleet-wide default plus per-symbol overrides:

```bash
# Fleet-wide model (registry id or raw Ollama tag); default is OLLAMA_MODEL (beam)
npm run fleet -- --model gpt-oss-20b
FLEET_MODEL=gpt-oss:20b npm run fleet

# Per-symbol A/B routing under identical market conditions
npm run fleet -- --route 'ETH=gpt-oss:20b,SOL=gemma4-31b,XRP=beam'
FLEET_MODEL_ROUTE='ETH=gpt-oss-20b,SOL=gemma4-31b' npm run fleet

# LLM host and per-request timeout (raise for the larger reasoning models)
npm run fleet -- --host https://ollama.com --timeout-ms 60000
```

Env vars: `FLEET_MODEL`, `FLEET_MODEL_ROUTE`, `FLEET_LLM_HOST`, `FLEET_LLM_TIMEOUT_MS`. Unset, the fleet uses the
main `OLLAMA_HOST` and `OLLAMA_MODEL`, and every `OLLAMA_API_KEY_n`.
Flags win over env vars. A route naming a symbol the fleet does not trade fails at boot —
a typo can never silently strand a worker on the control model. Every opened position is
persisted with `openedByModel` in `data/fleet-state.json` so model comparison ledgers
attribute outcomes correctly even when the assignment changes mid-flight.

### Registry: Ollama Cloud free tier (src/fleet/FleetModels.ts)

| id | Ollama tag | Marketed strengths | Suggested role here |
|---|---|---|---|
| `beam` *(default)* | `beam` | thinking, instruction following | **control** |
| `gemma4-31b` | `gemma4:31b` | structured output, instruction following | structured |
| `gpt-oss-120b` | `gpt-oss:120b` | reasoning, tool use | reasoning (slowest) |
| `gpt-oss-20b` | `gpt-oss:20b` | reasoning, tool use | trading-analysis |
| `nemotron-3-nano-30b` | `nemotron-3-nano:30b` | thinking, tools | trading-analysis |
| `nemotron-3.5-super` | `nemotron-3.5-super` | thinking, tools | reasoning |

`nemotron-3.5-super` replaces `nemotron-3-super` and `nemotron-3-ultra`, which Ollama Cloud retires on
2027-01-13. Its free-tier access is not confirmed, so check your account before routing a symbol to it.
A `.env` or `--route` that still names a retired tag passes the tag check at boot, then fails or drops to `OLLAMA_FALLBACK_MODEL` when it is called.

### What the shortlist is NOT

The shortlist records what models are *marketed for*, not what they have proven on this
fleet. Third-party benchmarks (JevBench, BFCL, ToolSandbox, Local Agent Bench) each measure
one run under their own conditions; none of them measure this fleet's objective — net
post-cost expectancy per trade. A challenger model earns exactly nothing until its own
fleet ledger clears the same promotion gates as any strategy change (`npm run
self-improve`, docs/RESEARCH_SYSTEM.md): positive OOS mean, bootstrap LCB > 0, DSR from
the actual per-trade Sharpe, and a sample large enough for the claimed edge.

Recommended evaluation protocol (identical conditions per candidate):
1. Keep `beam` as the control on one symbol; route the challenger to another
   symbol on the same feed, same prompt, same risk rules.
2. Run shadow mode (entries off) first; compare decision quality before comparing PnL.
3. Raise `--timeout-ms` for thinking models; record latency alongside decisions.
4. Give every model the same number of evaluation cycles before comparing ledgers.
5. Remember: download size is not VRAM consumption — a 1.7 GB model with a large context
   can still exceed an 8 GB GPU alongside the rest of the fleet.
