import { EventEmitter } from 'node:events';
import type { Signal, LogEntry, AppState, Position, MarketPriceInfo, Candle, AgentId } from '../types.js';
import { DEFAULT_COOLDOWN_MS, startsCooldown, type BaseAgent, type MarketContext } from '../agents/BaseAgent.js';
import { BinanceService } from '../binance/client.js';
import { FundingArbAgent } from '../agents/FundingArbAgent.js';
import { MomentumAgent } from '../agents/MomentumAgent.js';
import { AdaptiveSuperTrendAgent } from '../agents/AdaptiveSuperTrendAgent.js';
import { StructureTrendAgent } from '../agents/StructureTrendAgent.js';
import { StructureLiquidityAgent } from '../agents/StructureLiquidityAgent.js';
import { MeanReversionAgent } from '../agents/MeanReversionAgent.js';
import { CrowdingAgent } from '../agents/CrowdingAgent.js';
import { AlmaMtfChampionAgent } from '../agents/AlmaMtfChampionAgent.js';
import { TrendEnsembleAgent } from '../agents/TrendEnsembleAgent.js';
import { EmaCrossSwingAgent } from '../agents/EmaCrossSwingAgent.js';
import { SqueezeBreakoutAgent } from '../agents/SqueezeBreakoutAgent.js';
import { DonchianBreakoutAgent } from '../agents/DonchianBreakoutAgent.js';
import { HybridTrendStrategy } from '../strategy/hybrid-trend/HybridTrendStrategy.js';
import { parseHybridTrendConfig } from '../strategy/hybrid-trend/HybridTrendConfig.js';
import { RiskAgent } from '../agents/RiskAgent.js';
import { ExecutorAgent } from '../agents/ExecutorAgent.js';
import { OllamaAdvisor } from '../ollama/advisor.js';
import { HttpTev1Client } from '../decision-intelligence/clients/tev1Client.js';
import { buildDecisionIntelligence, type DecisionIntelligenceService } from '../decision-intelligence/services/decisionOrchestrator.js';
import { errorText, isRefusal } from '../binance/remoteOrders.js';
import { sparkline } from '../binance/indicators.js';
import { accountFields, buildTelemetry, fleetRuntimes, singleFlight, venueInfo, type SessionCounters, type Telemetry, type TelemetryInput } from './telemetry.js';
import { formatPrice, roundPrice } from '../binance/symbolRules.js';
import { nextStops } from '../agents/TrailingStopManager.js';
import { KillSwitch } from '../ops/killSwitch.js';
import { EquityHwmStore } from '../risk/equityHwm.js';
import { announceStartup, buildOps, refreshPortfolio, RiskOps, toggleKillSwitch as flipKillSwitch } from './opsHooks.js';
import { config, LOOP_INTERVAL_MS } from '../config.js';
import type { AdaptiveSuperTrendBar } from '../binance/adaptiveSuperTrend.js';
import { MarketStateBuilder } from '../market/MarketStateBuilder.js';
import { runCandidateFlow, decisionEvidence, buildDecisionRecord } from '../decision/CandidateFlow.js';
import { tunedStructureLiquidityOptions, DEFAULT_STRUCTURE_LIQUIDITY_OPTIONS } from '../decision/StructureLiquidityStrategy.js';
import { DecisionJournal } from '../decision/DecisionJournal.js';
import { evaluateExecutionQuality } from '../execution/ExecutionQuality.js';
import { AgentLedger } from '../learning/AgentLedger.js';
import { confidenceMultiplier } from '../learning/ConfidenceAdjuster.js';
import { TradeOutcomeRecorder } from '../learning/TradeOutcomeRecorder.js';
import { DurableResearchLedger } from '../research/ResearchLedger.js';
import { buildSetupMap } from '../decision/SetupEngine.js';
import { SetupLedger } from '../decision/SetupLedger.js';
import { loadRrProfile } from '../risk/rrProfile.js';
import { findUnprotected } from '../risk/unprotected.js';
import { loadApprovals } from '../risk/strategyApprovals.js';
import { liveStartBlockers } from '../ops/liveReadiness.js';
import { RefusalSuppressor } from './refusalSuppressor.js';
import { annotateSetupMap } from '../decision/SetupPipeline.js';
import { ThesisController } from '../decision/ThesisController.js';
import { FlowTracker } from '../market/FlowTracker.js';
import { SetupOutcomeLedger } from '../learning/SetupOutcomeLedger.js';
import { buildCouncilSignal, COUNCIL_SIGNAL_TTL_MS } from '../decision/CouncilSignal.js';
import { TradingCouncil } from '../llm/TradingCouncil.js';
import { assessSafety, type SafetyVerdict } from '../market/MarketSafety.js';
import { drawdownResponse } from '../risk/drawdownResponse.js';
import { ShockDetector } from '../market/ShockDetector.js';
import { PositionDriver } from '../position/PositionDriver.js';
import type { LiveBook } from '../binance/liveBook.js';
import { featuresFromState } from '../position/features.js';
import { PositionManagerStore } from '../position/PositionManagerStore.js';
import { TrailingShadow } from '../trailing/shadow.js';
import { pmConfigFromEnv } from '../position/pmConfig.js';
import { getSymbolRules } from '../binance/symbolRules.js';
import { optionsConfigFromEnv, type OptionsConfig } from '../options/config.js';
import { OptionsDesk } from '../options/OptionsDesk.js';
import { BinanceClient } from '@nemesis-oss/binance-sdk';
import { MicrostructureFeed, banExpiryMs, microConfigFromEnv, sdkMicroSource } from '../microstructure/MicrostructureFeed.js';
import { PublicMarketFeeds } from '../market/public/PublicMarketFeeds.js';
import { sharedStreamRegistry } from '../market/UsdmStreamRegistry.js';
import { entrySide, frictionVerdict, type FrictionGateMode } from '../microstructure/FrictionGate.js';
import {
  closedFlowBars, DIRECTIONAL_KLINE_LIMIT, DIRECTIONAL_REFRESH_MS, directionalConflict, directionalGateFromEnv,
  evaluateDirectionalSnapshot, type DirectionalGateState,
} from '../market/directional/live-gate.js';
import type { FlowBar } from '../market/rejection/types.js';
import type { Side } from '../types.js';
import { ZodError } from 'zod';

type CycleContext = MarketContext & { tickers: Record<string, MarketPriceInfo>; nextFundingTime: number };

// Debounce tick flushes to 4 Hz to keep live prices responsive without triggering terminal flicker
const TICK_FLUSH_INTERVAL_MS = 250;

export interface OrchestratorDeps {
  binance?: BinanceService;
  risk?: RiskAgent;
  executor?: ExecutorAgent;
}

export class Orchestrator extends EventEmitter {
  private binance: BinanceService;
  private marketStateBuilder = new MarketStateBuilder(config.regime.scored ? config.regime.options : undefined);
  private adaptive: AdaptiveSuperTrendAgent;
  private structureTrend: StructureTrendAgent;
  private structLiq: StructureLiquidityAgent;
  private meanRevert: MeanReversionAgent;
  private crowding: CrowdingAgent;
  private almaChampion: AlmaMtfChampionAgent;
  private trendEnsemble: TrendEnsembleAgent;
  private emaCrossSwing: EmaCrossSwingAgent;
  private squeezeBreakout: SqueezeBreakoutAgent;
  private donchianBreakout: DonchianBreakoutAgent;
  private agents: BaseAgent[];
  private killSwitch = new KillSwitch();
  // Single authoritative equity high-water mark, shared by the risk agent and the
  // performance engine so both measure drawdown against the same persisted peak.
  private hwm = new EquityHwmStore();
  // Live trades only strategies that earned approval from measured evidence; an absent file approves nothing
  private readonly approved = loadApprovals(config.approvalsPath);
  private readonly requireApproval = config.mode === 'live';
  private readonly unapprovedLoggedAt = new Map<string, number>();
  private risk: RiskAgent;
  private hooks: ReturnType<typeof buildOps>;
  private ops: RiskOps;
  private executor: ExecutorAgent;
  private advisor = new OllamaAdvisor();
  /**
   * Tev1 decision-intelligence gate (TEV1_GATE): classifies each risk-approved entry over the /v1/systemone
   * endpoint and, when enforced (TEV1_GATE=on), refuses candidates the deterministic policy blocks. Null when
   * the gate is off. Shadow mode evaluates and audits without refusing anything.
   */
  private tev1: DecisionIntelligenceService | null = buildDecisionIntelligence({
    mode: config.tev1.gate,
    model: config.tev1.model,
    minConfidence: config.tev1.minConfidence,
    client: new HttpTev1Client({ host: config.tev1.host, apiKey: config.ollama.apiKeys[0], timeoutMs: config.tev1.timeoutMs }),
    auditPath: config.tev1.auditPath,
    log: (message, level) => this.log('TEV1', message, level),
  });
  /** Symbols whose protective legs a trail update is moving; a second update on the same symbol waits for the first. */
  private readonly stopsInFlight = new Set<string>();
  private liveStateError: string | null = null;
  private drawdownBreached = false;
  /** Epoch ms when the feed first went stale (all symbols HALT); null when the feed is healthy. */
  private feedStaleSince: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** Long CE/PE book beside the futures fleet (src/options); null when OPTIONS=off or its configuration was refused. */
  private optionsDesk: OptionsDesk | null = null;
  private optionsTimer: NodeJS.Timeout | null = null;
  /** Local order books and trade tape for the LIQUIDITY view (src/microstructure); display and recording only. */
  private microFeed: MicrostructureFeed | null = null;
  // Public Spot and USDⓈ-M quotes for the context. Built only when a flag is on, so a default run is unchanged.
  private readonly publicFeeds: PublicMarketFeeds | null = (config.publicData.spot || config.publicData.usdmExtras)
    ? new PublicMarketFeeds({
      symbols: config.symbols,
      spot: config.publicData.spot,
      usdmExtras: config.publicData.usdmExtras,
      staleMs: config.publicData.staleMs,
      fundingRefreshMs: config.publicData.fundingRefreshMs,
      log: (message, level) => this.log('SYSTEM', `[public] ${message}`, level),
    })
    : null;
  /** Pre-trade execution-cost gate on entries. Starts 'on' so a refused or missing configuration fails closed. */
  private frictionGate: FrictionGateMode = 'on';
  /** Directional gate state. Off until DIRECTIONAL_GATE is set; see live-gate.ts. */
  private directional: DirectionalGateState = { mode: 'off', experiment: null, maxStopPct: null, maxBarAgeMs: 0, refusal: null };
  private directionalBars = new Map<string, FlowBar[]>();
  private directionalTimer: ReturnType<typeof setInterval> | null = null;
  private livePrices: Record<string, number> = {};
  private liveTickers: Record<string, MarketPriceInfo> = {};
  private stopWs: (() => void) | null = null;
  private pendingTickFlush = false;
  private cooldownStartedAt = new Map<string, number>();
  private readonly setupLedger = new SetupLedger();
  private readonly refusalSuppressor = new RefusalSuppressor();
  private readonly flowTracker = new FlowTracker();
  private readonly announcedVerdicts = new Map<string, string>();
  private setupCycles = 0;
  private readonly thesisController = new ThesisController();
  private readonly setupOutcomes = new SetupOutcomeLedger(config.setupOutcomesPath, { feeRate: config.risk.takerFeeRate, slippageRate: config.risk.slippageBufferRate });
  private counters: SessionCounters = { decisions: 0, executed: 0, monitored: 0 };
  private lastVenueState: string | null = null;
  private lastInitError: string | null = null;
  private ledger = new AgentLedger('data/agent-ledger.json');
  private journal = new DecisionJournal(config.decisionsPath);
  private researchLedger = new DurableResearchLedger(config.researchLedgerPath);
  private recorder = new TradeOutcomeRecorder(this.ledger, this.journal, this.researchLedger);
  /** Winning fusion intents of the current cycle, keyed by `${symbol}:${agent}`; feeds decision evidence. */
  private fusionIntents = new Map<string, import('../decision/SignalFusion.js').TradeIntent>();
  private council = new TradingCouncil(this.advisor, this.ledger);
  /** Council TRADE verdicts queued for the next cycle's risk gate — the council runs detached from the tick loop, so its result always lands after collectSignals() for the cycle that requested it. */
  private pendingCouncilSignals: Signal[] = [];
  private shock = new ShockDetector(config.safety.shock);
  private safetyLevels = new Map<string, string>();
  /** Live position manager book (LIVE_POSITION_MANAGER=shadow|on); null otherwise, and then live keeps exchange-side stops only. */
  private liveBook: LiveBook | null;
  /** Tick-driven position manager (partials, breakeven, chandelier/structure trail): paper, remote paper, and live when LIVE_POSITION_MANAGER is shadow or on. */
  /** Trailing policy engine in shadow: logs the stop moves it would make, sends nothing (TRAILING_ENGINE). */
  private trailingShadow: TrailingShadow | null;
  private positionDriver: PositionDriver | null;


  /** Collaborators default to the configured ones; tests hand in their own venue, risk gate or executor. */
  constructor(deps: OrchestratorDeps = {}) {
    super();
    this.binance = deps.binance ?? new BinanceService();
    this.adaptive = new AdaptiveSuperTrendAgent(this.binance);
    this.structureTrend = new StructureTrendAgent(this.binance);
    this.structLiq = new StructureLiquidityAgent(
      this.binance,
      tunedStructureLiquidityOptions({
        maxSweepAgeCandles: config.structLiq.maxSweepAgeCandles,
        minimumRewardRisk: config.structLiq.minimumRewardRisk,
      }),
    );
    this.meanRevert = new MeanReversionAgent(this.binance);
    this.crowding = new CrowdingAgent(this.binance);
    this.almaChampion = new AlmaMtfChampionAgent(this.binance);
    this.trendEnsemble = new TrendEnsembleAgent(this.binance);
    this.emaCrossSwing = new EmaCrossSwingAgent(this.binance);
    this.squeezeBreakout = new SqueezeBreakoutAgent(this.binance);
    this.donchianBreakout = new DonchianBreakoutAgent(this.binance, {
      timeframe: '4h',
      period: 30,
      volMultiplier: 1.4,
      stopAtrMult: 1.0,
      targetPct: 5.0,
      symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT'],
    });
    this.agents = [
      this.almaChampion,
      this.emaCrossSwing,
      this.squeezeBreakout,
      this.donchianBreakout,
      // Research port awaiting forward evidence: paper only, like the adaptive SuperTrend
      ...(config.mode === 'paper' ? [this.trendEnsemble] : []),
      ...(config.fundingArb.enabled ? [new FundingArbAgent(this.binance)] : []),
      new MomentumAgent(this.binance),
      ...(config.mode === 'paper' ? [this.adaptive] : []),
      ...(config.structureTrend.enabled ? [this.structureTrend] : []),
      this.meanRevert, this.crowding,
      ...(config.structLiq.enabled ? [this.structLiq] : []),
      ...(config.hybridTrend.mode !== 'off' ? [new HybridTrendStrategy(this.binance, {
        mode: config.hybridTrend.mode,
        config: parseHybridTrendConfig({
          symbols: config.hybridTrend.symbols,
          prioritySymbols: config.hybridTrend.prioritySymbols,
          additionPolicy: config.hybridTrend.additionPolicy,
          maxLeverage: config.hybridTrend.maxLeverage,
          maxTradeRiskPct: config.hybridTrend.maxTradeRiskPct,
          maxPortfolioRiskPct: config.hybridTrend.maxPortfolioRiskPct,
        }),
        onDecision: (res) => this.log('HYBRID-TREND', JSON.stringify(res), 'info'),
      })] : []),
    ];
    this.risk = deps.risk ?? new RiskAgent(this.binance, { killSwitch: this.killSwitch, hwm: this.hwm.forMode(config.mode), rrProfile: loadRrProfile(config.rrProfilePath), requireApproval: this.requireApproval, approvedStrategies: this.approved, contextOnlySymbols: config.contextOnlySymbols });
    this.hooks = buildOps({ log: (line) => this.log('SYSTEM', line, 'info'), seedTrades: this.binance.getTrades() });
    this.ops = new RiskOps((message) => this.log('SYSTEM', message, 'warn'), { killSwitch: this.killSwitch, onCircuit: (from, to, snapshot) => this.hooks.onCircuit(from, to, snapshot), hwm: this.hwm.forMode(config.mode) });
    this.executor = deps.executor ?? new ExecutorAgent(this.binance);
    this.liveBook = config.positionManager.enabled && config.mode === 'live' && config.positionManager.live !== 'off'
      ? this.binance.createLiveBook(config.positionManager.live, (message, level) => this.log('SYSTEM', message, level))
      : null;
    this.trailingShadow = config.trailingEngine === 'shadow'
      ? new TrailingShadow({ getKlines: (symbol, interval, limit) => this.binance.market.getKlines(symbol, interval, limit), log: (message) => this.log('SYSTEM', message, 'info') })
      : null;
    this.positionDriver = config.positionManager.enabled && (config.mode === 'paper' || this.liveBook !== null)
      ? new PositionDriver({
        venue: this.liveBook ? this.liveBook.venue() : this.binance,
        // Shadow decisions never touch real orders, so they must not leave state that a later real run would trust
        store: new PositionManagerStore(config.mode, this.liveBook?.mode === 'shadow' ? 'data/position-manager-shadow.json' : undefined),
        cfg: pmConfigFromEnv(),
        lotOf: (symbol) => { const r = getSymbolRules(symbol); return { step: r.stepSize, minQty: r.minQty, minNotional: r.minNotional }; },
        log: (agent, message, level) => this.log(agent, message, level),
      })
      : null;
  }

  start() {
    const blockers = liveStartBlockers({ mode: config.mode, riskEngine: config.riskEngine });
    if (blockers.length > 0) {
      for (const b of blockers) this.log('SYSTEM', `LIVE START BLOCKED: ${b}`, 'error');
      throw new Error(`live start blocked: ${blockers.join('; ')}`);
    }
    if (this.requireApproval) this.log('SYSTEM', `LIVE: ${this.approved.size === 0 ? 'no strategies approved, nothing will trade (run scripts/live-readiness.ts)' : `approved strategies: ${[...this.approved].join(', ')}`}`, this.approved.size === 0 ? 'warn' : 'info');
    this.binance.setEntryLog((message, level) => this.log('SYSTEM', message, level));
    this.log('SYSTEM', `Orchestrator started in ${config.mode.toUpperCase()} mode`, 'info');
    this.log('SYSTEM', `LLM provider: ${config.ollama.openCodeGo ? 'OpenCode Go (' + config.ollama.openCodeGo.model + ')' : 'Ollama (' + config.ollama.host + ', ' + config.ollama.model + ')'}`, 'info');
    announceStartup({ killSwitch: this.killSwitch, hooks: this.hooks, warn: (message) => this.log('SYSTEM', message, 'warn') });
    const dropped = this.binance.dropUnlistedPositions(config.symbols);
    if (dropped.length) this.log('SYSTEM', `Dropped ${dropped.length} saved position(s) outside SYMBOLS: ${dropped.join(', ')}`, 'warn');
    if (config.mode === 'live') this.log('SYSTEM', `${this.adaptive.id} disabled: dynamic exits are paper-only`, 'warn');
    if (this.liveBook) this.log('SYSTEM', this.liveBook.mode === 'shadow'
      ? 'LIVE position manager in SHADOW mode: it logs what it would do (partials, breakeven, trail) and sends no orders; exchange-side stops keep protecting positions'
      : 'LIVE position manager is ON: it sends real reduce-only orders and replaces exchange stop orders. Not exercised against the real exchange in CI; watch the first trades', 'warn');
    if (!config.structLiq.enabled) this.log('SYSTEM', `${this.structLiq.id} disabled by STRUCT_LIQ=off`, 'warn');
    if (config.tev1.gate !== 'off') this.log('SYSTEM', `TEV1 gate ${config.tev1.gate}: model ${config.tev1.model} on ${config.tev1.host} — ensure the model is installed (ollama pull ${config.tev1.model}) and the host is reachable; 404/timeout errors will block entries in enforced mode`, config.tev1.gate === 'shadow' ? 'info' : 'warn');
    else if (
      config.structLiq.maxSweepAgeCandles !== DEFAULT_STRUCTURE_LIQUIDITY_OPTIONS.maxSweepAgeCandles
      || config.structLiq.minimumRewardRisk !== DEFAULT_STRUCTURE_LIQUIDITY_OPTIONS.minimumRewardRisk
    ) this.log('SYSTEM', `${this.structLiq.id} tuned: maxSweepAgeCandles=${config.structLiq.maxSweepAgeCandles}, minimumRewardRisk=${config.structLiq.minimumRewardRisk}`, 'info');
    if (!config.structureTrend.enabled) this.log('SYSTEM', `${this.structureTrend.id} disabled by STRUCTURE_TREND=off (expectancy -$43.09/trade in replay; re-enable after entry edge is fixed)`, 'warn');
    if (!config.fundingArb.enabled) this.log('SYSTEM', `FUNDING-ARB-α disabled by FUNDING_ARB=off (perp-only short is directional, not delta-neutral; rejected by RiskAgent until spot leg is wired)`, 'warn');
    if (!config.meanRevert.enabled) this.log('SYSTEM', `${this.meanRevert.id} disabled by MEAN_REVERT=off (0/3 profitable folds in walk-forward, -0.08 E[R] at base costs)`, 'warn');
    if (!config.momentum.enabled) this.log('SYSTEM', `MOMENTUM-γ disabled by MOMENTUM=off (1/3 profitable folds, -0.11 E[R] at base costs)`, 'warn');
    if (config.mode === 'paper' && config.paperExchange) this.log('SYSTEM', `Paper trading routed through ${config.paperExchange.url} (account ${config.paperExchange.accountId})`, 'info');
    // Trading writes present the paper_exchange lease. Until it is held they are refused locally, so a lease another process holds places no orders.
    this.binance.startPaperExchangeLease((message, level) => this.log('SYSTEM', message, level));
    const runLoop = singleFlight(() => this.loop().catch((err: Error) => this.log('SYSTEM', `Loop crashed: ${err.message}`, 'error')));
    this.binance.market.loadSymbolRules(config.symbols)
      .catch((err: Error) => this.log('SYSTEM', `Symbol precision load failed (${err.message}); using 2dp defaults`, 'warn'))
      .then(() => this.initVenue()).finally(runLoop);
    this.timer = setInterval(runLoop, LOOP_INTERVAL_MS);
    this.stopWs = this.binance.market.startRealtimeStream(
      config.symbols,
      (sym, price) => this.handleRealtimeTick(sym, price),
      (message, level) => this.log('SYSTEM', `[kline feed] ${message}`, level),
    );
    this.hooks.start(this.binance);
    this.startOptionsDesk();
    this.startMicrostructure();
    this.startDirectional();
    this.startPublicFeeds();
  }
  stop() { this.publicFeeds?.stop(); if (this.timer) clearInterval(this.timer); if (this.optionsTimer) clearInterval(this.optionsTimer); this.microFeed?.stop(); if (this.directionalTimer) clearInterval(this.directionalTimer); this.stopWs?.(); this.stopWs = null; this.hooks.stop(); this.binance.stopPaperExchangeLease(); void this.optionsDesk?.dispose(); }

  /** Public Spot and USDⓈ-M feeds for the decision context. Keyless and read-only; a failure logs and leaves the rest of the loop alone. */
  private startPublicFeeds(): void {
    if (!this.publicFeeds) return;
    this.log('SYSTEM', `public market data: spot ${config.publicData.spot ? 'on' : 'off'}, usdm extras ${config.publicData.usdmExtras ? 'on' : 'off'} (informational, no key)`, 'info');
    void this.publicFeeds.start();
  }

  /**
   * Directional gate (live-gate.ts). Off unless DIRECTIONAL_GATE is set. Shadow records verdicts and blocks nothing.
   * Enforce is a conflict veto: it blocks an entry only against a calibrated opposing verdict, and it refuses to start
   * unless the experiment behind it is committed and holds an admitted, holdout-accepted cell.
   */
  private startDirectional(): void {
    const state = directionalGateFromEnv(process.env);
    if (state.refusal) {
      this.log('SYSTEM', `DIRECTIONAL gate ${state.mode} refused: ${state.refusal}${state.mode === 'enforce' ? '. New entries are refused until this is fixed' : '. The gate stays off'}`, 'error');
      if (state.mode === 'shadow') {
        this.directional = { ...state, mode: 'off' };
        return;
      }
    }
    this.directional = state;
    if (state.mode === 'off' || state.refusal || !state.experiment) return;
    this.log('SYSTEM', `DIRECTIONAL gate ${state.mode}: experiment ${state.experiment.experiment} with ${state.experiment.calibratedCells} calibrated cell(s); ${state.mode === 'enforce' ? 'blocks an entry only against a calibrated opposing verdict' : 'records verdicts and blocks nothing'}`, 'info');
    void this.refreshDirectionalBars();
    this.directionalTimer = setInterval(() => { void this.refreshDirectionalBars(); }, DIRECTIONAL_REFRESH_MS);
  }

  /** Read-only: the latest closed 5m bars per symbol. A failed refresh keeps the old bars, which then go stale and fail closed. */
  private async refreshDirectionalBars(): Promise<void> {
    if (!this.directional.experiment) return;
    for (const symbol of config.symbols) {
      try {
        const raw = await this.binance.market.getFlowKlines(symbol, '5m', DIRECTIONAL_KLINE_LIMIT);
        this.directionalBars.set(symbol, closedFlowBars(raw, Date.now()).bars);
      } catch (err) {
        this.log('SYSTEM', `DIRECTIONAL ${symbol}: bars not refreshed: ${errorText(err)}`, 'warn');
      }
    }
  }

  /** The directional verdict for one entry, from cached bars. Enforce blocks on a conflict or on unavailable data. */
  private directionalCheck(symbol: string, side: Side, now: number): { blocked: boolean; reason: string; journal: import('../decision/DecisionJournal.js').DirectionalJournal } {
    const state = this.directional;
    const mode = state.mode === 'enforce' ? 'enforce' : 'shadow';
    if (state.refusal !== null || !state.experiment || state.maxStopPct === null) {
      const reason = state.refusal !== null ? `gate refused: ${state.refusal}` : 'gate has no experiment loaded';
      const blocked = state.mode === 'enforce';
      return { blocked, reason, journal: { mode, blocked, wouldBlock: true, reason, verdicts: { LONG: 'UNAVAILABLE', SHORT: 'UNAVAILABLE' } } };
    }
    const snapshot = evaluateDirectionalSnapshot({
      symbol, bars: this.directionalBars.get(symbol) ?? [], experiment: state.experiment, maxStopPct: state.maxStopPct, nowMs: now, maxBarAgeMs: state.maxBarAgeMs,
    });
    const conflict = directionalConflict(snapshot, side);
    const wouldBlock = conflict.conflict || conflict.unavailable;
    const blocked = state.mode === 'enforce' && wouldBlock;
    return {
      blocked,
      reason: conflict.reason,
      journal: { mode, blocked, wouldBlock, reason: conflict.reason, verdicts: { LONG: snapshot.sides.LONG.verdict, SHORT: snapshot.sides.SHORT.verdict } },
    };
  }

  /**
   * Feeds the LIQUIDITY view: a sequence-checked local book and the aggressor tape per symbol, sampled once a second.
   * Its directional features are display only (unvalidated; MICRO_RECORD=on records them). Its execution-friction verdict
   * gates entries when MICRO_ENTRY_GATE is on: see processSignals.
   */
  private startMicrostructure(): void {
    let micro;
    try {
      micro = microConfigFromEnv(process.env);
    } catch (err) {
      const reason = err instanceof ZodError ? err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : errorText(err);
      this.log('SYSTEM', `MICRO disabled, configuration refused: ${reason}. The friction gate stays on with no feed, so new entries are refused until this is fixed`, 'error');
      return;
    }
    this.frictionGate = micro.entryGate;
    if (micro.entryGate !== 'off') this.log('SYSTEM', `FRICTION gate ${micro.entryGate}: entries ${micro.entryGate === 'on' ? 'are refused' : 'would be refused (shadow)'} above ${micro.options.maxSpreadBps}bps spread or ${micro.options.maxSlipBps}bps slippage for their size, or while the order book is not live`, 'info');
    if (!micro.enabled) return;
    this.microFeed = new MicrostructureFeed(config.symbols, {
      source: sdkMicroSource(new BinanceClient({ safety: { readOnly: true } }), sharedStreamRegistry),
      config: micro,
      log: (level, message) => this.log('SYSTEM', `MICRO ${message}`, level),
      onSample: (handle, events) => {
        this.emit('state', { microstructure: handle });
        for (const { symbol, event } of events) {
          if (event.kind === 'ABSORPTION') this.log('SYSTEM', `MICRO ${symbol}: ${event.side} wall ${event.price} absorbed ${event.executedQty.toFixed(3)} vs ${event.peakQty.toFixed(3)} shown, held`, 'info');
          if (event.kind === 'CONSUMED' && event.priceThrough) this.log('SYSTEM', `MICRO ${symbol}: ${event.side} wall ${event.price} consumed, price traded through`, 'info');
        }
      },
    });
    this.binance.market.setDepthSource(this.microFeed.depthSource);
    if (this.microFeed.sink) this.binance.market.setPollSink(this.microFeed.sink);
    void this.microFeed.start().catch((err: unknown) => this.log('SYSTEM', `MICRO start failed: ${errorText(err)}`, 'error'));
  }

  /**
   * Options run on their own timer so a slow option chain or a down options venue can never stall the futures loop.
   * The venue follows MODE (see src/options/config.ts); the kill switch and the Ollama advisor are shared with futures.
   */
  private startOptionsDesk(): void {
    let cfg: OptionsConfig;
    try {
      cfg = optionsConfigFromEnv(process.env);
    } catch (err) {
      const reason = err instanceof ZodError ? err.issues.map((i) => i.message).join('; ') : errorText(err);
      this.log('SYSTEM', `OPTIONS desk disabled, configuration refused: ${reason}`, 'error');
      return;
    }
    if (!cfg.enabled) {
      this.log('SYSTEM', 'OPTIONS desk off (OPTIONS=off): futures only', 'info');
      return;
    }
    const desk = new OptionsDesk({
      config: cfg,
      killSwitch: this.killSwitch,
      vetoer: cfg.llmVeto ? this.advisor : null,
      log: (level, message) => this.log('SYSTEM', `OPTIONS ${message}`, level),
    });
    this.optionsDesk = desk;
    this.log('SYSTEM', `OPTIONS desk on ${cfg.venue}${cfg.venue === 'monitor' ? ' (signals only: no live options execution)' : ''} for ${cfg.underlyings.join(', ')}, every ${cfg.loopMs / 1000}s`, cfg.venue === 'monitor' ? 'warn' : 'info');
    const run = singleFlight(async () => {
      await desk.tick();
      this.emit('state', { options: desk.view() });
    });
    void run();
    this.optionsTimer = setInterval(run, cfg.loopMs);
  }
  flushOnShutdown(): void { this.binance.flushPaperEngine(); }
  isKillSwitchHalted(): boolean { return this.killSwitch.isHalted(); }
  toggleKillSwitch(): void {
    flipKillSwitch(this.killSwitch, this.hooks, (message) => this.log('SYSTEM', message, 'warn'));
    if (this.killSwitch.isHalted()) void this.cancelRestingEntries('kill-switch');
  }
  private handleRealtimeTick(sym: string, price: number): void {
    this.livePrices[sym] = price;
    this.putTicker(sym, { ...(this.liveTickers[sym] ?? { changePct: 0 }), price });
    if (this.pendingTickFlush) return;
    this.pendingTickFlush = true;
    setTimeout(() => {
      this.pendingTickFlush = false;
      this.flushRealtimeTick().catch((err: unknown) => this.logFailure('Tick flush failed', err));
    }, TICK_FLUSH_INTERVAL_MS);
  }
  private putTicker(sym: string, info: MarketPriceInfo): void { this.liveTickers[sym.replace('USDT', '')] = this.liveTickers[sym] = info; }
  private async flushRealtimeTick(): Promise<void> {
    this.logExits();
    if (!this.binance.isVenueUp()) return;
    const positions = await this.binance.getPositions(false);
    await this.positionDriver?.manage(this.liveBook ? this.liveBook.positions(this.livePrices) : positions);
    const account = await this.binance.getAccount();
    this.emit('state', { ...accountFields(account, positions, this.binance.getTrades()), spotPrices: { ...this.liveTickers }, wsStatus: this.binance.market.getWsStatus() });
  }
  async closePosition(pos: Position) {
    this.log('SYSTEM', `Manual close ${pos.symbol} ${pos.side}`, 'warn');
    await this.binance.closePosition(pos).catch((err: unknown) => this.logFailure(`Close ${pos.symbol} failed`, err));
  }
  async cancelAll() {
    try {
      const symbols = await this.binance.cancelAllResting();
      this.log('SYSTEM', symbols > 0 ? `All pending orders cancelled on ${symbols} symbol(s)` : 'Cancel all: this venue has no resting orders to cancel', 'warn');
    } catch (err: unknown) { this.logFailure('Cancel all failed', err); }
  }
  pauseAgent(id: string) {
    const agent = [...this.agents, this.risk, this.executor].find((a) => a.id === id);
    if (!agent) return;
    agent.status = agent.status === 'PAUSED' ? 'RUNNING' : 'PAUSED';
    this.log('SYSTEM', `${id} ${agent.status}`, 'info');
  }
  async askAdvisor(question = 'Assess current portfolio risk and position exposures'): Promise<void> {
    if (!this.binance.isVenueUp()) return this.log('SYSTEM', 'Advisor unavailable: the venue has no usable account data', 'warn');
    const positions = await this.binance.getPositions(false);
    const account = await this.binance.getAccount();
    const entry = await this.advisor.ask(question, { positions, equity: account.equity });
    this.emit('log', entry);
  }
  // Polling into a live IP ban makes Binance extend it; the websocket feeds keep running meanwhile
  private restBannedUntil = 0;
  private async loop() {
    if (Date.now() < this.restBannedUntil) return;
    try {
      this.emit('sync', true);
      if (await this.isVenueReady()) await this.runCycle();
    } catch (err) {
      this.logFailure('Loop error', err);
      const banExpiry = banExpiryMs(err);
      if (banExpiry) {
        this.restBannedUntil = banExpiry;
        this.log('SYSTEM', `Binance IP ban: REST polling paused until ${new Date(banExpiry).toISOString()}`, 'warn');
      }
      if (!isRefusal(err)) this.hooks.onLoopCrash(err);
    } finally {
      this.noteVenue();
      this.emit('sync', false);
    }
  }

  private async runCycle(): Promise<void> {
    await this.refreshLiveState();
    const ctx = await this.gatherContext();
    await this.guardEmergencyDrawdown(ctx);
    await this.guardAccountDrawdown(ctx);
    await this.guardFeedOutage(ctx);
    for (const { message, isFailure } of await this.binance.settleFunding(ctx)) this.log('SYSTEM', message, isFailure ? 'error' : 'info');
    for (const resolved of this.ledger.resolvePredictions(ctx.marks)) {
      this.log('SYSTEM', 'LEARNING ' + resolved.actorId + ' ' + resolved.symbol + ': ' + (resolved.correct ? 'correct' : 'incorrect') + ' after ' + resolved.horizonMinutes + 'm (' + resolved.realizedReturnPct?.toFixed(2) + '%)', 'info');
    }
    for (const g of this.recorder.process(this.binance.getTrades())) this.logGrade(g);
    const signals = await this.collectSignals(ctx);
    await this.processSignals(signals, ctx);
    const openPositions = await this.binance.getPositions();
    this.trailStops(openPositions, ctx);
    this.trailingShadow?.observe(openPositions).catch((err: unknown) => this.logFailure('Trailing shadow failed', err));
    await this.consultAdvisor(signals, ctx.positions ?? []);
    await this.emitState(ctx);
  }
  /** Live housekeeping (journal, brackets, startup reconciliation). Failures are logged once per distinct error; entries stop when a guard it feeds goes stale. */
  private async refreshLiveState(): Promise<void> {
    try {
      await this.binance.refreshLiveState(config.symbols);
      if (this.liveStateError !== null) this.log('SYSTEM', 'live venue state refresh recovered', 'info');
      this.liveStateError = null;
    } catch (err: unknown) {
      const text = errorText(err);
      if (text !== this.liveStateError) this.log('SYSTEM', `live venue state refresh failed: ${text}`, 'error');
      this.liveStateError = text;
    }
  }

  /**
   * Account drawdown against the same persisted peak the risk gate reads. A breach refuses new entries and cancels resting ones.
   * `flatten` also halts, once, on the breach; it then closes every position until the book is flat, since a drawdown spread
   * over several positions trips no per-position stop.
   */
  private async guardAccountDrawdown(ctx: CycleContext): Promise<void> {
    const verdict = drawdownResponse({
      equity: ctx.equity,
      peak: this.hwm.forMode(config.mode).observe(ctx.equity),
      maxPct: config.risk.maxDrawdownPct,
      action: config.drawdownBreachAction,
    });
    if (!verdict.breached) {
      if (this.drawdownBreached) this.log('SYSTEM', 'account drawdown is back within its limit', 'info');
      this.drawdownBreached = false;
      return;
    }
    const transition = !this.drawdownBreached;
    this.drawdownBreached = true;
    if (transition) this.log('SYSTEM', `DRAWDOWN ${verdict.reason}: ${verdict.closeAll ? 'halting and flattening' : 'refusing new entries'}`, 'error');
    await this.cancelRestingEntries('drawdown');
    if (transition && verdict.halt && !this.killSwitch.isHalted()) {
      this.hooks.onKillSwitch(this.killSwitch.toggle(`drawdown: ${verdict.reason}`));
      if (this.killSwitch.lastError) this.log('SYSTEM', `kill-switch not saved, a restart will forget the drawdown halt: ${this.killSwitch.lastError}`, 'error');
    }
    if (!verdict.closeAll) return;
    for (const pos of ctx.positions ?? []) {
      await this.binance.closePosition(pos).catch((err: unknown) => this.logFailure(`Drawdown close ${pos.symbol} failed`, err));
    }
  }

  /**
   * Feed-outage flattening: in paper mode, if the feed is stale (HALT on all symbols) for longer than
   * FEED_OUTAGE_FLATTEN_MS, close all positions since the bot cannot evaluate exits without price ticks.
   * Live mode keeps exchange-side stops, so it does not need this.
   */
  private async guardFeedOutage(ctx: CycleContext): Promise<void> {
    const threshold = config.feedOutageFlattenMs;
    if (threshold <= 0 || config.mode !== 'paper') return;
    const safety = ctx.safety ?? {};
    const allHalt = config.symbols.length > 0 && config.symbols.every((s) => safety[s]?.level === 'HALT');
    if (!allHalt) {
      if (this.feedStaleSince !== null) this.log('SYSTEM', 'feed recovered; feed-outage flatten timer reset', 'info');
      this.feedStaleSince = null;
      return;
    }
    if (this.feedStaleSince === null) {
      this.feedStaleSince = Date.now();
      this.log('SYSTEM', 'feed is stale (HALT on all symbols); flatten timer started', 'warn');
      return;
    }
    const staleMs = Date.now() - this.feedStaleSince;
    if (staleMs < threshold) return;
    // Flatten all positions
    this.log('SYSTEM', `FEED OUTAGE: feed stale for ${Math.round(staleMs / 1000)}s (threshold ${Math.round(threshold / 1000)}s); flattening all positions`, 'error');
    for (const pos of ctx.positions ?? []) {
      await this.binance.closePosition(pos).catch((err: unknown) => this.logFailure(`Feed-outage close ${pos.symbol} failed`, err));
    }
    this.feedStaleSince = null; // reset after flattening
  }

  private async cancelRestingEntries(why: string): Promise<void> {
    try {
      const cancelled = await this.binance.cancelEntryOrders();
      if (cancelled > 0) this.log('SYSTEM', `${why}: cancelled ${cancelled} resting entr${cancelled === 1 ? 'y' : 'ies'}`, 'warn');
    } catch (err: unknown) { this.logFailure(`${why}: cancelling resting entries failed`, err); }
  }

  private async guardEmergencyDrawdown(ctx: CycleContext): Promise<void> {
    if (config.risk.maxDrawdownPct <= 0) return;
    const maxLoss = ctx.equity * (config.risk.maxDrawdownPct / 100);
    for (const pos of ctx.positions ?? []) {
      if (pos.upnl < 0 && Math.abs(pos.upnl) >= maxLoss) {
        this.log('SYSTEM', `EMERGENCY CLOSE ${pos.symbol}: loss $${Math.abs(pos.upnl).toFixed(2)} exceeds ${config.risk.maxDrawdownPct}% drawdown`, 'error');
        await this.binance.closePosition(pos).catch((err: unknown) => this.logFailure(`Emergency close ${pos.symbol} failed`, err));
      }
    }
  }
  private async isVenueReady(): Promise<boolean> {
    // A down venue is still synced every cycle: nothing else would notice it has recovered
    if (!this.binance.hasVenueData()) await this.initVenue();
    else await this.binance.syncVenue();
    return this.binance.isVenueUp();
  }
  private async initVenue(): Promise<void> {
    try { await this.binance.initVenue(); this.lastInitError = null; }
    catch (err) { if (errorText(err) !== this.lastInitError) this.log('SYSTEM', `Venue init failed: ${errorText(err)}`, 'error'); this.lastInitError = errorText(err); }
  }
  private noteVenue(): void {
    const venue = this.binance.getVenueStatus();
    this.emit('state', { venue: venueInfo(venue, config.mode), wsStatus: this.binance.market.getWsStatus() } satisfies Partial<AppState>);
    this.hooks.onVenueState(venue, this.binance.market.getWsStatus());
    if (venue === null || venue.state === this.lastVenueState) return;
    this.lastVenueState = venue.state;
    this.log('SYSTEM', `${venue.name} ${venue.state}${venue.lastError ? `: ${venue.lastError}` : ''}`, venue.state === 'connected' ? 'info' : 'warn');
  }

  private async collectSignals(ctx: MarketContext): Promise<Signal[]> {
    const raw: Signal[] = [];
    for (const agent of this.agents) {
      const out = await agent.run(ctx);
      for (const s of out) {
        const mult = confidenceMultiplier(agent.id as any, this.ledger, s.symbol);
        const adjusted = { ...s, confidence: Math.min(1, s.confidence * mult) };
        raw.push(adjusted);
        this.log(s.agent, `${s.symbol}: ${s.reason} (conf ${(adjusted.confidence * 100).toFixed(0)}%${mult !== 1 ? ` adj×${mult.toFixed(2)}` : ''})`, 'info');
      }
    }
    for (const s of this.drainCouncilSignals()) {
      const mult = confidenceMultiplier(s.agent as any, this.ledger, s.symbol);
      const adjusted = { ...s, confidence: Math.min(1, s.confidence * mult) };
      raw.push(adjusted);
      this.log(s.agent, `${s.symbol}: ${s.reason} (conf ${(adjusted.confidence * 100).toFixed(0)}%${mult !== 1 ? ` adj×${mult.toFixed(2)}` : ''})`, 'info');
    }
    // The canonical candidate pipeline (routing + fusion) — shared with the replay engine
    const flow = runCandidateFlow(raw, ctx.marketState ?? {}, ctx.microstructure);
    for (const g of flow.geometryDropped ?? []) this.log(g.agent as any, `DROPPED ${g.symbol}: degenerate geometry (planned RR ${g.rr === null ? 'n/a' : g.rr.toFixed(2)}${g.breakevenWinRate !== undefined ? `, needs ${(g.breakevenWinRate * 100).toFixed(0)}% win rate to break even after costs > ${(config.candidateMaxBreakevenWinRate * 100).toFixed(0)}%` : ` < ${config.candidateMinRr}`})`, 'info');
    for (const v of flow.routedOut) this.log(v.agent as any, `ROUTED OUT ${v.symbol}: ${v.agent} not allowed in ${v.regime}`, 'info');
    if (flow.fusionFiltered > 0) this.log('SYSTEM', `SignalFusion: ${flow.fusionFiltered} candidate(s) filtered by conflict resolution`, 'info');
    this.fusionIntents = flow.intents;
    return flow.signals;
  }

  private async processSignals(signals: Signal[], ctx: MarketContext): Promise<void> {
    for (const signal of signals) {
      // Dropped before the gate, journal and alerts: an unapproved strategy in live mode is expected silence, not a refusal stream
      if (this.requireApproval && signal.type.startsWith('OPEN_') && !this.approved.has(signal.agent)) {
        const last = this.unapprovedLoggedAt.get(signal.agent) ?? 0;
        if (Date.now() - last > 3_600_000) { this.unapprovedLoggedAt.set(signal.agent, Date.now()); this.log(signal.agent, `live: ${signal.agent} is not approved; its signals are ignored`, 'info'); }
        continue;
      }
      if (this.isCoolingDown(signal)) { this.counters.monitored += 1; continue; }
      const portfolio = { equity: ctx.equity, positions: ctx.positions ?? [], circuit: ctx.performance?.circuit };
      // A capacity/circuit block cannot clear while the book is unchanged: skip the gate instead of re-refusing
      if (this.refusalSuppressor.shouldSkip(signal, portfolio)) { this.counters.monitored += 1; continue; }
      this.counters.decisions += 1;
      this.hooks.onSignal(signal);
      const decisionId = `${signal.id}-${Date.now()}`;
      const evidence = decisionEvidence(signal, ctx.marketState?.[signal.symbol], this.fusionIntents.get(`${signal.symbol}:${signal.agent}`), ctx.microstructure?.[signal.symbol]);
      const decision = this.risk.gate(signal, ctx, { evidenceScore: evidence.score });
      this.hooks.onGate(signal, decision, decisionId);
      // Decision lineage: what the market looked like, what was proposed, and what risk said — persisted before anything else happens
      const record = this.buildDecisionRecord(decisionId, signal, ctx, decision, evidence);
      if (decision.approved) this.refusalSuppressor.noteApproval(signal);
      else this.refusalSuppressor.noteRefusal(signal, decision.reason, portfolio);
      if (!decision.approved) {
        this.persistDecision(record);
        this.log('RISK-MGR-δ', `REJECTED ${signal.symbol}: ${decision.reason}`, 'warn');
        this.hooks.onRefusal(signal, decision.reason);
        this.counters.monitored += 1;
        continue;
      }
      if (await this.isVetoed(signal, ctx)) {
        this.persistDecision({ ...record, status: 'VETOED', rejectionReason: 'advisor veto' });
        this.counters.monitored += 1;
        continue;
      }
      // Decision intelligence: only entries are classified (exits and alerts are never gated), and only after risk
      // approval so a deterministic refusal never spends a model call. Enforced blocks land in the journal as
      // TEV1_REJECTED; shadow verdicts are logged and audited but refuse nothing.
      if (this.tev1 !== null && signal.type.startsWith('OPEN_')) {
        const verdict = await this.tev1.evaluateCandidate({
          decisionId,
          signal,
          state: ctx.marketState?.[signal.symbol],
          evidence,
          now: Date.now(),
        });
        if (verdict.enforced && verdict.gate === 'BLOCK') {
          this.persistDecision({ ...record, status: 'TEV1_REJECTED', rejectionReason: verdict.reason });
          this.log('TEV1', `BLOCK ${signal.symbol}: ${verdict.reason}`, 'warn');
          this.counters.monitored += 1;
          continue;
        }
      }
      const derivatives = ctx.marketDataV2?.[signal.symbol]?.derivatives ?? null;
      const eq = evaluateExecutionQuality({ symbol: signal.symbol, side: signal.type.includes('SHORT') ? 'SHORT' : 'LONG', sourceAgent: signal.agent, evidenceScore: Math.round(signal.confidence * 100), entry: signal.entry ?? 0, stopLoss: signal.stopLoss ?? 0, takeProfit: signal.takeProfit ?? 0, reasons: [signal.reason] }, derivatives, decision.positionSizeUsdt);
      if (!eq.approved) {
        this.persistDecision({ ...record, status: 'EQ_REJECTED', rejectionReason: eq.reason });
        this.log(signal.agent, `EQ BLOCK ${signal.symbol}: ${eq.reason}`, 'warn');
        this.counters.monitored += 1;
        continue;
      }
      // Directional gate: entries only. Shadow records a verdict; enforce blocks a calibrated conflict and never creates an entry.
      const directional = signal.type.startsWith('OPEN_') && this.directional.mode !== 'off'
        ? this.directionalCheck(signal.symbol, signal.type.includes('SHORT') ? 'SHORT' : 'LONG', Date.now())
        : null;
      if (directional?.blocked) {
        this.persistDecision({ ...record, status: 'DIRECTIONAL_REJECTED', rejectionReason: `directional: ${directional.reason}`, directional: directional.journal });
        this.log(signal.agent, `DIRECTIONAL BLOCK ${signal.symbol} ${signal.type.includes('SHORT') ? 'SHORT' : 'LONG'}: ${directional.reason}`, 'warn');
        this.counters.monitored += 1;
        continue;
      }
      if (directional?.journal.wouldBlock) this.log(signal.agent, `DIRECTIONAL (shadow) would block ${signal.symbol} ${signal.type.includes('SHORT') ? 'SHORT' : 'LONG'}: ${directional.reason}`, 'info');

      // Last check before the order: the freshest book, this entry's own side and size. Exits never reach this gate.
      const friction = signal.type.startsWith('OPEN_')
        ? frictionVerdict({ mode: this.frictionGate, source: this.microFeed, symbol: signal.symbol, side: entrySide(signal.type), notional: decision.positionSizeUsdt, now: Date.now() })
        : null;
      const frictionLabel = friction && `${signal.symbol} ${entrySide(signal.type)} $${decision.positionSizeUsdt.toFixed(0)}: ${friction.reason}`;
      if (friction && !friction.allowed) {
        this.persistDecision({ ...record, ...(directional ? { directional: directional.journal } : {}), status: 'FRICTION_REJECTED', rejectionReason: `friction: ${friction.reason}`, execution: { ts: Date.now(), spreadBps: friction.spreadBps, slippageBps: friction.slipBps, effectiveCostBps: null, friction: { status: friction.status, spreadBps: friction.spreadBps, slipBps: friction.slipBps } } });
        this.log(signal.agent, `FRICTION BLOCK ${frictionLabel}`, 'warn');
        this.counters.monitored += 1;
        continue;
      }
      if (friction?.mode === 'shadow' && friction.status === 'BLOCK') this.log(signal.agent, `FRICTION (shadow) would block ${frictionLabel}`, 'info');
      const log = await this.executor.execute(signal, decision, decisionId);
      const executed: import('../decision/DecisionJournal.js').DecisionRecord = {
        ...record,
        ...(directional ? { directional: directional.journal } : {}),
        execution: {
          ts: Date.now(), spreadBps: eq.spreadBps, slippageBps: eq.estimatedSlippageBps, effectiveCostBps: eq.effectiveCostBps,
          ...(friction && friction.mode !== 'off' ? { friction: { status: friction.status, spreadBps: friction.spreadBps, slipBps: friction.slipBps } } : {}),
        },
        ...(log.level === 'success' ? { status: 'EXECUTED' as const } : {
          status: log.level === 'warn' ? 'EXECUTION_REFUSED' as const : 'EXECUTION_FAILED' as const,
          rejectionReason: log.msg,
        }),
      };
      this.persistDecision(executed);
      this.log(log.agent, log.msg, log.level);
      this.hooks.onOrder(signal, decision, log, ctx, decisionId);
      if (log.level === 'warn') this.counters.monitored += 1;
      if (startsCooldown(log.level, this.binance.getVenueStatus()?.state)) this.cooldownStartedAt.set(`${signal.symbol}:${signal.agent}`, Date.now());
      if (log.level === 'success') { this.counters.executed += 1; ctx = await refreshPortfolio(ctx, this.binance); }
    }
  }

  /** Delegates to the shared canonical builder so paper, live and replay produce identical records. */
  private buildDecisionRecord(decisionId: string, signal: Signal, ctx: MarketContext, decision: import('../types.js').RiskDecision, evidence: import('../decision/DecisionJournal.js').DecisionRecord['evidence']): import('../decision/DecisionJournal.js').DecisionRecord {
    return buildDecisionRecord({
      decisionId,
      signal,
      state: ctx.marketState?.[signal.symbol],
      decision,
      evidence,
      now: Date.now(),
    });
  }

  /** Dual-writes decisions to both the operational journal and the immutable research ledger. */
  private persistDecision(rec: import('../decision/DecisionJournal.js').DecisionRecord): void {
    this.journal.record(rec);
    this.recordResearchDecision(rec);
  }

  private recordResearchDecision(rec: import('../decision/DecisionJournal.js').DecisionRecord): void {
    const now = Date.now();
    this.researchLedger.append({
      type: 'decision_snapshot',
      timestamps: { exchange_time: rec.timestamp, received_at: now, available_at: now },
      payload: {
        decisionId: rec.decisionId,
        symbol: rec.symbol,
        strategy: rec.strategy,
        action: rec.side === 'LONG' || rec.side === 'SHORT' ? rec.side : 'NO_TRADE',
        status: rec.status === 'EXECUTED' ? 'EXECUTED' : 'REJECTED',
        rejectionReason: rec.rejectionReason ?? undefined,
        evidenceScore: Math.round(rec.evidence?.score ?? 50),
        plannedEntry: rec.entry ?? undefined,
        stopLoss: rec.stopLoss ?? undefined,
        takeProfit: rec.takeProfit ?? undefined,
        notional: rec.notionalUsdt ?? undefined,
      },
    });
  }

  private isCoolingDown(signal: Signal): boolean {
    const cooldown = this.agents.find((a) => a.id === signal.agent)?.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    return Date.now() - (this.cooldownStartedAt.get(`${signal.symbol}:${signal.agent}`) ?? 0) < cooldown;
  }

  private async isVetoed(signal: Signal, ctx: MarketContext): Promise<boolean> {
    const snapshot = this.adaptive.vetoSnapshot(signal, ctx);
    if (!snapshot) return false;
    const { verdict, reason } = await this.advisor.veto(snapshot);
    if (verdict === 'VETO') { this.log(signal.agent, `VETOED ${signal.type} ${signal.symbol}: ${reason}`, 'warn'); this.hooks.onVeto(signal, reason); }
    if (verdict === 'PROCEED' && reason.startsWith('advisor')) this.log(signal.agent, `veto skipped for ${signal.symbol}: ${reason}`, 'warn');
    return verdict === 'VETO';
  }
  private trailStops(positions: Position[], ctx: CycleContext): void {
    if (this.positionDriver) {
      this.positionDriver.manage(this.liveBook ? this.liveBook.positions(this.livePrices) : positions).catch((err: unknown) => this.logFailure('Position manager failed', err));
      return;
    }
    for (const exit of this.trendEnsemble.exitStops(positions, ctx.marks)) {
      this.binance.updateStops(exit.symbol, exit.strategy, exit.stopLoss, exit.takeProfit);
      this.log(exit.strategy, `EXIT ${exit.symbol}: ensemble left the position side, SL moved to mark ${formatPrice(exit.symbol, exit.stopLoss)}`, 'info');
    }
    for (const pos of positions) {
      // A live entry still in flight owns its legs, and a trail update already moving this symbol's legs is not doubled
      if (this.stopsInFlight.has(pos.symbol) || this.binance.entryInFlight(pos.symbol)) continue;
      // v13 exit study: tiers and TP extensions cut the ensemble's winners; it keeps its fixed stop and own exit
      if (pos.strategy === this.trendEnsemble.id) continue;
      const adaptiveState = this.adaptive.stateFor(pos.symbol);
      const atr = adaptiveState?.assignedAtr ?? ctx.marketState?.[pos.symbol]?.timeframes?.['15m']?.atr14;
      if (!atr || atr <= 0) continue;
      const next = nextStops(pos, {
        assignedAtr: atr,
        regime: adaptiveState?.regime ?? (ctx.marketState?.[pos.symbol]?.regime?.volatility as 'LOW' | 'MEDIUM' | 'HIGH' | undefined),
        superTrend: pos.strategy === this.adaptive.id ? adaptiveState?.superTrend : undefined,
      });
      if (!next) continue;
      const stopLoss = roundPrice(pos.symbol, next.stopLoss);
      const takeProfit = roundPrice(pos.symbol, next.takeProfit);
      if (stopLoss === Number(pos.serverSl) && takeProfit === Number(pos.serverTp)) continue;
      this.stopsInFlight.add(pos.symbol);
      this.binance.updateStops(pos.symbol, pos.strategy, stopLoss, takeProfit, pos.side)
        .then(() => this.log(pos.strategy, `TRAIL ${pos.symbol} SL ${formatPrice(pos.symbol, stopLoss)} TP ${formatPrice(pos.symbol, takeProfit)}`, 'info'))
        .catch((err: unknown) => this.logFailure(`Trail ${pos.symbol} failed`, err))
        .finally(() => this.stopsInFlight.delete(pos.symbol));
    }
  }
  private logExits(): void { for (const line of this.binance.markAll(this.livePrices)) this.log('SYSTEM', line, 'warn'); this.hooks.onExit(this.binance.getTrades()); }
  private logFailure(what: string, err: unknown): void { this.log('SYSTEM', `${what}: ${errorText(err)}`, isRefusal(err) ? 'warn' : 'error'); }
  private async consultCouncil(state: import('../market/types.js').MarketState, setup: import('../decision/SetupTypes.js').SetupMap): Promise<void> {
    try {
      const result = await this.council.analyze(state, setup);
      if (!result) return;
      const votes = result.opinions.map((opinion) => opinion.persona + '=' + opinion.stance).join(' ');
      this.log('SYSTEM', 'AI-COUNCIL ' + state.symbol + ': ' + votes + ' | CHAIR=' + result.chair.action + '/' + result.chair.stance + ' ' + result.chair.rationale, 'info');
      if (!config.llmCouncil.autoTrade) return;
      const signal = buildCouncilSignal(state, setup, result);
      if (signal) {
        this.pendingCouncilSignals.push(signal);
        this.log('SYSTEM', `AI-COUNCIL queued ${signal.type} ${signal.symbol} for the next risk gate pass (${signal.reason})`, 'info');
      }
    } catch (err: unknown) {
      this.logFailure('AI council failed', err);
    }
  }

  /** Drains queued council signals, dropping anything the loop hasn't picked up within the TTL. */
  private drainCouncilSignals(): Signal[] {
    const now = Date.now();
    const [fresh, stale] = this.pendingCouncilSignals.reduce<[Signal[], Signal[]]>(
      ([keep, drop], s) => (now - s.ts <= COUNCIL_SIGNAL_TTL_MS ? [[...keep, s], drop] : [keep, [...drop, s]]),
      [[], []],
    );
    this.pendingCouncilSignals = [];
    for (const s of stale) this.log('SYSTEM', `AI-COUNCIL signal for ${s.symbol} expired unconsumed`, 'warn');
    return fresh;
  }

  private async consultAdvisor(signals: Signal[], positions: Position[]): Promise<void> {
    if (!signals.length) return;
    const advice = await this.advisor.advise(positions, signals.map((s) => s.reason));
    if (advice) this.log(advice.agent, advice.msg, advice.level);
  }

  private async gatherContext(): Promise<CycleContext> {
    const market = await this.binance.market.getMarketOverview(config.symbols);
    Object.assign(this.livePrices, market.marks);
    this.logExits();
    const [positions, account] = await Promise.all([this.binance.getPositions(), this.binance.getAccount()]);
    if (config.unprotectedAlertPct > 0) {
      const exposed = findUnprotected(positions, account.equity, config.unprotectedAlertPct);
      this.hooks.onUnprotected(exposed, account.equity);
    }
    const marketState = this.marketStateBuilder.buildAll(config.symbols.map((symbol) => ({
      symbol, candles: market.candles[symbol] ?? [],
      candlesByTimeframe: market.marketDataV2?.[symbol]?.candles,
      derivatives: market.marketDataV2?.[symbol]?.derivatives,
      mark: market.marks[symbol] ?? this.livePrices[symbol] ?? 0,
      fundingRate: market.funding[symbol] ?? 0,
    })));
    for (const state of Object.values(marketState)) {
      this.flowTracker.record(state.symbol, state.generatedAt, state.mark, state.derivatives ?? null, state.fundingRate);
      const flow = this.flowTracker.context(state.symbol, state.generatedAt);
      const raw = buildSetupMap(state, { minRewardRisk: config.setup.minRewardRisk });
      const { map: ledgered, transitions } = this.setupLedger.apply(raw, state.timeframes['15m'].atr14 ?? 0);
      const annotated = annotateSetupMap(state, ledgered, flow, { feeRate: config.risk.takerFeeRate, slippageRate: config.risk.slippageBufferRate });
      // Outcomes are recorded for every setup, including ones the thesis controller withholds from execution
      this.setupOutcomes.observe(annotated, transitions, state.generatedAt);
      const setup = this.thesisController.apply(annotated);
      this.logSetupPipeline(state.symbol, raw, annotated, setup, transitions);
      // Only material lifecycle events (created / advanced / thesis flip) are announced; re-derivations are not
      if (setup.thesisTransition || transitions.some((t) => t.kind === 'CREATED' || t.kind === 'ADVANCED') || this.verdictChanged(setup)) this.hooks.onSetup(setup);
      void this.consultCouncil(state, setup);
    }
    await this.refreshLiveBook();
    this.refreshPositionFeatures(marketState);
    const safety = this.safetyVerdicts(market);
    // No performance snapshot while the journal is stale: the risk gate then refuses entries instead of sizing on old data
    const performance = this.binance.journalReady() ? this.ops.build(this.binance.getTrades(), account) : undefined;
    const microstructure = this.microFeed
      ? Object.fromEntries(
          config.symbols
            .map((s) => [s, this.microFeed!.engine(s)?.reading(Date.now())])
            .filter((entry): entry is [string, import('../microstructure/MicrostructureEngine.js').MicrostructureReading] => entry[1] !== undefined),
        )
      : undefined;
    const publicData = this.publicFeeds?.snapshot(Date.now());
    return {
      ...market, spot: this.livePrices, equity: account.equity,
      ...(account.availableBalance !== undefined ? { availableMargin: account.availableBalance } : {}),
      positions, marketState, safety, maintenance: this.binance.maintenanceTiers(), performance, microstructure, publicData,
    };
  }

  /**
   * The risk gate's per-symbol entry verdicts: market safety when enabled, then the venue's entry blocks, which hold whether or
   * not market safety is on. A venue block never downgrades a HALT.
   */
  private safetyVerdicts(market: Awaited<ReturnType<BinanceService['market']['getMarketOverview']>>): Record<string, SafetyVerdict> {
    const verdicts: Record<string, SafetyVerdict> = config.safety.enabled ? this.assessSafety(market) : {};
    for (const symbol of config.symbols) {
      const blocked = this.binance.entryBlockReason(symbol);
      if (blocked === undefined) continue;
      const current = verdicts[symbol] ?? { level: 'NORMAL' as const, reasons: [] };
      verdicts[symbol] = { level: current.level === 'NORMAL' ? 'NO_ENTRY' : current.level, reasons: [...current.reasons, blocked] };
    }
    return verdicts;
  }

  /** Priority-0 market safety per symbol; transitions are logged once. Entries only: open positions keep their stops and manager. */
  private assessSafety(market: Awaited<ReturnType<BinanceService['market']['getMarketOverview']>>): Record<string, SafetyVerdict> {
    const now = Date.now();
    const out: Record<string, SafetyVerdict> = {};
    for (const symbol of config.symbols) {
      const v2 = market.marketDataV2?.[symbol];
      // Snapshot candles are closed-only (parseCandles drops the forming bar)
      const closed1m = v2?.candles['1m'] ?? [];
      const shock = this.shock.evaluate(symbol, closed1m, v2?.derivatives?.spreadBps ?? undefined);
      const health = this.binance.market.getFeedHealth(symbol);
      const candles15m = market.candles[symbol] ?? [];
      const verdict = assessSafety({
        now, mark: market.marks[symbol], lastTickAt: health.lastTickAt, markAt: health.markAt, exchangeStatus: health.exchangeStatus,
        latestClosed15mOpen: candles15m[candles15m.length - 1]?.openTime,
        derivativesAsOf: config.marketDataV2.enabled && v2?.derivatives ? v2.derivatives.asOf : undefined,
        shock, tickStaleMs: config.safety.tickStaleMs, markStaleMs: config.safety.markStaleMs,
      });
      out[symbol] = verdict;
      const previous = this.safetyLevels.get(symbol) ?? 'NORMAL';
      if (previous !== verdict.level) {
        this.safetyLevels.set(symbol, verdict.level);
        this.log('SYSTEM', `SAFETY ${symbol} ${previous}→${verdict.level}${verdict.reasons.length ? `: ${verdict.reasons.join('; ')}` : ''}`, verdict.level === 'NORMAL' ? 'info' : 'warn');
      }
    }
    return out;
  }

  /** Once per cycle: reconcile the live book with the exchange. A failure is logged and the book keeps its last view. */
  private async refreshLiveBook(): Promise<void> {
    if (!this.liveBook) return;
    try { await this.liveBook.refresh(); }
    catch (err) { this.logFailure('Live position book refresh failed', err); }
  }

  /** Caches the slow-loop inputs the tick-driven manager needs, so the 250 ms path does no indicator work. */
  private refreshPositionFeatures(marketState: Record<string, import('../market/types.js').MarketState>): void {
    if (!this.positionDriver) return;
    for (const symbol of config.symbols) {
      const adaptiveState = this.adaptive.stateFor(symbol);
      this.positionDriver.setFeatures(symbol, featuresFromState(marketState[symbol], adaptiveState
        ? { agent: this.adaptive.id, assignedAtr: adaptiveState.assignedAtr, regime: adaptiveState.regime, superTrend: adaptiveState.superTrend }
        : undefined));
    }
  }

  /** One compact line per symbol when something moved, else a heartbeat every 20 cycles, so an empty pipeline is visible rather than silent. */
  private logSetupPipeline(
    symbol: string,
    raw: import('../decision/SetupTypes.js').SetupMap,
    annotated: import('../decision/SetupTypes.js').SetupMap,
    final: import('../decision/SetupTypes.js').SetupMap,
    transitions: readonly import('../decision/SetupLedger.js').SetupTransition[],
  ): void {
    this.setupCycles += 1;
    if (transitions.length === 0 && this.setupCycles % 20 !== 1) return;
    const kinds = transitions.map((t) => t.kind).join(',') || 'none';
    const verdicts = final.scenarios.map((s) => `${s.kind}:${s.state}/${s.quality?.verdict ?? '?'}`).join(' ') || 'none';
    this.log('SYSTEM', `SETUPS ${symbol}: engine ${raw.scenarios.length} (dead ${raw.invalidatedIds?.length ?? 0}) → ledger ${annotated.scenarios.length} → live ${final.scenarios.length}${final.withheldIds?.length ? ` (withheld ${final.withheldIds.length})` : ''} · transitions ${kinds} · ${verdicts} · outcomes ${this.setupOutcomes.all().length} → ${config.setupOutcomesPath}`, 'info');
  }

  /** A quality-verdict change (e.g. WATCH -> ENTRY_ELIGIBLE) is material even when the setup state did not move. */
  private verdictChanged(setup: import('../decision/SetupTypes.js').SetupMap): boolean {
    let changed = false;
    for (const s of setup.scenarios) {
      const id = s.lifecycle?.setupId;
      const verdict = s.quality?.verdict;
      if (!id || !verdict) continue;
      if (this.announcedVerdicts.get(id) !== verdict) { this.announcedVerdicts.set(id, verdict); changed = true; }
      if (this.announcedVerdicts.size > 2_000) this.announcedVerdicts.delete(this.announcedVerdicts.keys().next().value as string);
    }
    return changed;
  }

  private telemetryFor(ctx: CycleContext, account: TelemetryInput['account'], positions: Position[]): Telemetry {
    const adaptive: Record<string, AdaptiveSuperTrendBar | undefined> = Object.fromEntries(config.symbols.map((s) => [s, this.adaptive.stateFor(s)]));
    const running = [...this.agents, this.risk, this.executor].map(({ id, status, strategy }) => {
      const mult = confidenceMultiplier(id as any, this.ledger);
      return { id: id as AgentId, status, strategy, note: id === this.risk.id ? this.ops.note : undefined, edgeMultiplier: mult !== 1 ? mult : undefined };
    });
    return buildTelemetry({
      account, positions, adaptive, trades: this.binance.getTrades(),
      candles: ctx.candles, funding: ctx.funding, nextFundingTime: ctx.nextFundingTime,
      agents: fleetRuntimes(running, { adaptive: this.agents.includes(this.adaptive), structLiq: config.structLiq.enabled }), counters: this.counters,
      apiWeight: this.binance.market.getApiWeight(), wsStatus: this.binance.market.getWsStatus(), now: Date.now(),
      attributable: config.mode !== 'live', marketStates: ctx.marketState,
    });
  }

  private refreshLiveTickers(ctx: CycleContext): void {
    for (const [sym, t] of Object.entries(ctx.tickers)) {
      const closes = (ctx.candles[sym] ?? []).map((c: Candle) => c.close);
      const trend = this.adaptive.stateFor(sym)?.direction ?? ctx.marketState?.[sym]?.ltfStructure.trend;
      this.putTicker(sym, { ...t, price: this.livePrices[sym] ?? t.price, sparkline: sparkline(closes, 12), trend });
    }
  }

  private extractRecentMtfCandles(v2?: Record<string, import('../market/MarketDataTypes.js').MarketDataSnapshot>) {
    if (!v2) return undefined;
    const result: Record<string, Partial<Record<import('../market/MarketDataTypes.js').NativeTimeframe, Candle[]>>> = {};
    for (const [sym, snap] of Object.entries(v2)) {
      result[sym] = {};
      for (const [tf, candles] of Object.entries(snap.candles)) {
        if (candles) result[sym][tf as import('../market/MarketDataTypes.js').NativeTimeframe] = candles.slice(-100);
      }
    }
    return result;
  }

  private async emitState(ctx: CycleContext): Promise<void> {
    const [positions, account] = await Promise.all([this.binance.getPositions(false), this.binance.getAccount()]);
    this.refreshLiveTickers(ctx);
    this.emit('state', {
      mode: config.mode, ...accountFields(account, positions, this.binance.getTrades()), funding: ctx.funding,
      spotPrices: { ...this.liveTickers }, ...this.telemetryFor(ctx, account, positions),
      marketStates: ctx.marketState,
      mtfCandles: this.extractRecentMtfCandles(ctx.marketDataV2),
      serverTime: Date.now(),
      ...(this.optionsDesk ? { options: this.optionsDesk.view() } : {}),
    });
  }

  private log(agent: any, msg: string, level: LogEntry['level']) { this.emit('log', { ts: Date.now(), agent, msg, level } satisfies LogEntry); }
  private logGrade(g: import('../learning/TradeOutcomeRecorder.js').GradedTrade): void {
    const evidence = g.evidence ? ` ev ${Math.round(g.evidence.score)}` : '';
    this.log(g.trade.strategy, `GRADE ${g.grade} ${g.trade.symbol} ${g.rMultiple > 0 ? '+' : ''}${g.rMultiple}R${evidence} — ${g.commentary}`, g.trade.pnl >= 0 ? 'success' : 'warn');
  }
}
