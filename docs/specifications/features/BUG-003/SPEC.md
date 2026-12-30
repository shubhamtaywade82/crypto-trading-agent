# BUG-003: Fix Paper Trading Resting Order Recovery, Cancel Wiring, Available Margin & Cockpit Display

## Overview
Fixes the account, margin, resting-order, and fleet display bugs uncovered when `paper_exchange` held 16 stale open `bounded` orders locking `$9,394.85` (97.33%) with `0 open positions`, causing every approved entry to fail with HTTP 402 Insufficient Margin while the cockpit showed no order-lock breakdown and dropped several fleet agents off the visible rows.

## Problem
1. `sendOrder()` returns `{ status: 'open' }` directly from `findOrder()` after a transient `VenueUnavailableError` on an IOC entry submit/cancel, leaking resting orders on `paper_exchange` that lock margin indefinitely.
2. `BinanceService.cancelAll`, `cancelAllResting`, and `cancelEntryOrders` short-circuit to `false`/`0` whenever `this.broker` is set, so operator `x` (cancel-all), kill-switch, and drawdown cannot clear resting orders on `paper_exchange`.
3. `PaperExchangeClient` drops `wallet.position_locked` and `wallet.order_locked`, and `RemoteBroker.getAccount()` drops `availableBalance` as well, hiding real free margin and the order-vs-position lock split.
4. `RiskAgent` computes `availableMargin(ctx)` purely from `ctx.equity - sum(position notional / leverage)`, ignoring resting order margin and approving entries that immediately 402.
5. `telemetry.ts` omits `EMA-SWING-ν`, `SQUEEZE-EXP-ξ`, and `DONCHIAN-SURGE-ο` from `FLEET_ORDER`, sorting them at index `-1` ahead of existing agents and pushing `CROWDING-ι`, `ADAPTIVE-ST-ζ`, `MEAN-REVERT-θ`, `RISK-MGR-δ`, and `EXECUTOR-ε` off the 6-row visible panel.
6. `accountPanels.ts` computes `freeMargin` as `equity - marginUsed` instead of broker `availableBalance`, and gives no hint when margin is locked in resting orders while `0 open positions` are held.

## Reuse Decisions
| Capability | Decision | Evidence |
| --- | --- | --- |
| PaperExchange HTTP client, pagination & error mapping | extend | src/binance/paperExchangeClient.ts:11-22,175-187,220-405 |
| IOC entry submission & lost-response recovery | extend | src/binance/remoteOrders.ts:57-67 |
| RemoteBroker account snapshot & order lifecycle | extend | src/binance/remoteBroker.ts:106-114 |
| BinanceService cancel & account facade | extend | src/binance/client.ts:255-263,482-510 |
| MarketContext & RiskAgent margin calculation | extend | src/agents/BaseAgent.ts:15-31, src/agents/RiskAgent.ts:62-66 |
| Orchestrator & opsHooks portfolio refresh | extend | src/runtime/Orchestrator.ts:903-909,1068-1079, src/runtime/opsHooks.ts:112-124 |
| Telemetry account projection & fleet ordering | extend | src/runtime/telemetry.ts:12-33,211-235 |
| AppState account fields | extend | src/types.ts:171-180 |
| Cockpit account, margin & positions rendering | extend | src/ui/accountPanels.ts:25-27,77-92,163-189,218-235 |
| FakeExchange test double | extend | tests/support/fakeExchange.ts:50-115 |

## Scope
### In Scope
- Parse optional `wallet.position_locked` and `wallet.order_locked` in `PaperExchangeClient.getAccount()`.
- Add optional `listOpenOrders()` and `cancelOrder(orderId)` to `ExchangeApi` and implement them in `PaperExchangeClient` (using existing `walkPages` and `DELETE /api/orders/:id`, handling `409` cleanly).
- In `sendOrder()`, when `findOrder()` returns `{ status: 'open' }` for an entry limit order (`params.limitPrice !== undefined`), call `api.cancelOrder` (re-reading via `findOrder` on `409`) so transient cancel failures never leave resting IOC orders open.
- Expose `availableBalance`, `positionLocked`, and `orderLocked` from `RemoteBroker.getAccount()` and `BinanceService.getAccount()`.
- Wire `RemoteBroker.cancelAllResting()` and `cancelAll(symbol)` from `BinanceService.cancelAll`, `cancelAllResting`, and `cancelEntryOrders` when `this.broker` is set (and the broker's API supports listing/cancelling open orders).
- Add optional `availableMargin?: number` to `MarketContext`, pass broker `availableBalance` from `Orchestrator` and `refreshPortfolio`, and prefer it in `RiskAgent`'s `availableMargin(ctx)`.
- Add optional `availableBalance`, `positionLocked`, `orderLocked` to `AppState` and `accountFields()`.
- Add `DONCHIAN-SURGE-ο`, `EMA-SWING-ν`, and `SQUEEZE-EXP-ξ` to `FLEET_ORDER` and sort unknown agent ids to the end (not `-1` at the front).
- Update `accountPanels.ts` to use `availableBalance` when reported, and show a concise `pos` / `ord` margin breakdown (and resting-order lock note when `positions.length === 0 && orderLocked > 0`).
- Add focused regression tests covering IOC cancel recovery, broker cancel wiring, wallet breakdown, `RiskAgent` free-margin gating, `FLEET_ORDER`, and cockpit order-lock rendering.

### Out of Scope
- Changes to `paper_exchange` (handled directly in the separate Rails repository).
- Modifying live trading (`MODE=live`) behavior or strategy entry/exit logic.
- Altering historical trade records in `data/remote-state.json` or `data/agent-ledger.json`.
- Refactoring unrelated files or changing `paper_exchange` ledger currency schema.

## Functional Requirements
- REQ-001: `PaperExchangeClient` shall parse optional `wallet.position_locked` and `wallet.order_locked`, list open orders across paginated `/api/orders`, and cancel an order by id (treating `409` as terminal and re-reading).
- REQ-002: `sendOrder()` shall attempt to cancel an entry limit order if `findOrder()` after a `VenueUnavailableError` finds it still `open`.
- REQ-003: `RemoteBroker` and `BinanceService` shall cancel resting orders on `paper_exchange` via `cancelAll(symbol)`, `cancelAllResting()`, and `cancelEntryOrders()`.
- REQ-004: `RemoteBroker.getAccount()` and `BinanceService.getAccount()` shall pass through `availableBalance`, `positionLocked`, and `orderLocked` when reported by the broker.
- REQ-005: `RiskAgent` shall use `ctx.availableMargin` when provided instead of recomputing free margin from open positions only.
- REQ-006: `fleetRuntimes()` shall keep all configured agents in `FLEET_ORDER` and sort any unknown id after known ids.
- REQ-007: `accountPanels.ts` shall display broker-reported `availableBalance` as Free margin and show `pos` / `ord` breakdown when `orderLocked > 0`, including inside the empty `POSITIONS` panel.

## Acceptance Criteria
- ACC-001: `PaperExchangeClient` parses `wallet.position_locked` / `wallet.order_locked`, lists only `status === 'open'` orders via `walkPages`, and cancels by id (handling `409`).
- ACC-002: `sendOrder()` cancels a leaked `open` IOC entry order returned by `findOrder()` after `VenueUnavailableError`, and returns the resulting terminal status (or re-read on `409`).
- ACC-003: `RemoteBroker.cancelAllResting()` cancels open orders (optionally scoped to one symbol), refreshes account state, and `BinanceService.cancelAllResting()` / `cancelEntryOrders()` / `cancelAll()` delegate to it instead of returning `0`/`false`.
- ACC-004: `RiskAgent` sizes and approves/rejects against `ctx.availableMargin` when provided, rejecting an entry when resting-order locked margin leaves insufficient free margin.
- ACC-005: `fleetRuntimes()` places `EMA-SWING-ν`, `SQUEEZE-EXP-ξ`, and `DONCHIAN-SURGE-ο` in `FLEET_ORDER` and sorts unknown agent ids after known ones.
- ACC-006: Cockpit renders broker `availableBalance` as `Free`, shows `pos`/`ord` lock split when `orderLocked > 0`, and notes locked order margin in `POSITIONS (0 open)` when flat.
- ACC-007: `npm run typecheck`, `npm run build`, and `npm test` pass via `kit verify`.
