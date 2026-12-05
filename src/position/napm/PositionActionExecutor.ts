import type { Side } from '../../types.js';
import type {
  DefenseBand, NapmActionRequest, NapmSimulation, NapmSimulationInput,
} from './LiquidationRiskEngine.js';
import { simulateAction } from './LiquidationRiskEngine.js';
import type { NapmProposalSource, RecoveryJournal } from './RecoveryJournal.js';

/**
 * NAPM position action executor (rollout phase 3): the only component that moves capital to the
 * venue. Its two rules are older than this module:
 *
 *  - `simulateAction` is the single authority: every action, whatever proposed it (mandate,
 *    advisor, human), is re-simulated here from fresh input, and a rejected simulation never
 *    reaches the venue. The executor adds no policy of its own.
 *  - Simulate first, execute, then re-read the venue and verify against the projection: the
 *    exchange's state — not the order acknowledgement — is the truth. A mismatch journals
 *    RECONCILIATION_REQUIRED and the caller stops trading that basket until it is reconciled.
 *
 * Idempotency: each command carries an id; a command id the journal already recorded as executed
 * is refused without touching the venue, so a retry after a crash cannot double-apply an action.
 * Transport failures (the port marking `retryable: true`) are retried up to `maxAttempts`;
 * venue rejections are never retried — the same request cannot succeed unchanged.
 */

export interface NapmExecutionPort {
  addIsolatedMargin(symbol: string, amountUsdt: number): Promise<void>;
  withdrawIsolatedMargin(symbol: string, amountUsdt: number): Promise<void>;
  submitEntry(symbol: string, side: Side, qty: number): Promise<{ orderId: string; status: string }>;
  submitReduceOnly(symbol: string, side: Side, qty: number): Promise<{ orderId: string; status: string }>;
}

/** The venue facts a verification needs; the caller maps them from a fresh positionRisk read. */
export interface NapmVerificationView {
  readonly openQty: number;
  readonly isolatedWallet: number;
}

export interface NapmExecutorDeps {
  readonly port: NapmExecutionPort;
  readonly journal: RecoveryJournal;
  /** Re-reads the venue after an action; the verification basis. */
  readonly refresh: (symbol: string) => Promise<NapmVerificationView>;
  readonly now?: () => number;
  /** Transport retries per command (venue rejections are never retried); default 3. */
  readonly maxAttempts?: number;
  /** Verification tolerances: quantity is near-exact, wallets move with funding/realized ticks. */
  readonly qtyTolerance?: number;
  readonly walletTolerance?: number;
}

export type NapmCommandOutcome =
  /** Simulated and approved, sent, and the venue state matched the projection. */
  'EXECUTED'
  /** Simulated and rejected: the venue was never touched. */
  | 'REJECTED'
  /** The command id was already executed once: refused, the venue untouched (idempotent retry). */
  | 'DUPLICATE'
  /** Sent and settled, but the venue state did not match the projection. */
  | 'RECONCILE'
  /** Not settled after the allowed attempts, refused outright by the venue, or unverifiable. */
  | 'FAILED';

export interface NapmExecuteResult {
  readonly outcome: NapmCommandOutcome;
  readonly commandId: string | null;
  readonly simulation: NapmSimulation | null;
  readonly detail: string;
}

export interface NapmExecuteOptions {
  readonly symbol: string;
  readonly commandId?: string;
  readonly source?: NapmProposalSource;
  /** The band the proposal was made under; defaults to the simulation's before-view band. */
  readonly band?: DefenseBand;
}

/** True only for transport-class failures the port itself marked retryable. */
const isRetryable = (err: unknown): boolean => (err as { retryable?: unknown } | null | undefined)?.retryable === true;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export interface NapmVerification {
  readonly ok: boolean;
  readonly mismatches: readonly string[];
}

/**
 * Compares the fresh venue view to the simulation's after-projection. The wallet is only checked
 * for ADD_MARGIN — an entry changes quantity, and a reduce leaves its realized PnL inside the
 * isolated wallet, so a wallet check there would false-alarm on every profitable partial close.
 */
export function verifyAgainst(
  action: NapmActionRequest, view: NapmVerificationView, after: { openQty: number; isolatedWallet: number },
  opts: { qtyTolerance?: number; walletTolerance?: number } = {},
): NapmVerification {
  const qtyTolerance = opts.qtyTolerance ?? 1e-6;
  const walletTolerance = opts.walletTolerance ?? 0.01;
  const mismatches: string[] = [];
  if (Math.abs(view.openQty - after.openQty) > qtyTolerance) {
    mismatches.push(`quantity ${view.openQty} vs projected ${after.openQty}`);
  }
  if (action.type === 'ADD_MARGIN' && Math.abs(view.isolatedWallet - after.isolatedWallet) > walletTolerance) {
    mismatches.push(`isolated wallet ${view.isolatedWallet.toFixed(2)} vs projected ${after.isolatedWallet.toFixed(2)}`);
  }
  return { ok: mismatches.length === 0, mismatches };
}

const EXECUTOR_DEFAULT_ATTEMPTS = 3;

export class PositionActionExecutor {
  private readonly now: () => number;
  private readonly maxAttempts: number;
  private readonly qtyTolerance: number;
  private readonly walletTolerance: number;

  constructor(private readonly deps: NapmExecutorDeps) {
    this.now = deps.now ?? Date.now;
    this.maxAttempts = deps.maxAttempts ?? EXECUTOR_DEFAULT_ATTEMPTS;
    this.qtyTolerance = deps.qtyTolerance ?? 1e-6;
    this.walletTolerance = deps.walletTolerance ?? 0.01;
  }

  /**
   * Simulates, executes and verifies one action. Whatever proposed it, the simulation is run
   * again here from `input`: a proposal is a request, never an authority.
   */
  async execute(action: NapmActionRequest, input: NapmSimulationInput, opts: NapmExecuteOptions): Promise<NapmExecuteResult> {
    const { symbol } = opts;
    const source: NapmProposalSource = opts.source ?? 'MANDATE';

    const simulation = simulateAction(action, input);
    this.deps.journal.append({
      type: 'ACTION_PROPOSED', at: this.now(), symbol, action,
      band: opts.band ?? simulation.before.band, source,
    });

    if (!simulation.approved) {
      this.deps.journal.append({ type: 'ACTION_REJECTED', at: this.now(), symbol, action, rejections: simulation.rejections });
      return { outcome: 'REJECTED', commandId: null, simulation, detail: `rejected by the risk engine: ${simulation.rejections.join('; ')}` };
    }

    const commandId = opts.commandId ?? `${symbol}#${action.type}#${this.deps.journal.entries().length + 1}`;
    if (this.deps.journal.executedCommandIds().has(commandId)) {
      return { outcome: 'DUPLICATE', commandId, simulation, detail: `command ${commandId} already executed: refusing to double-apply` };
    }
    this.deps.journal.append({ type: 'ACTION_APPROVED', at: this.now(), symbol, commandId, action });

    let lastError = '';
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        await this.dispatch(action, input, symbol);
        this.deps.journal.append({ type: 'ACTION_EXECUTED', at: this.now(), symbol, commandId, action });
        return await this.verify(action, simulation, symbol, commandId);
      } catch (err) {
        lastError = errorText(err);
        const retryable = isRetryable(err);
        if (!retryable || attempt === this.maxAttempts) {
          this.deps.journal.append({ type: 'ACTION_FAILED', at: this.now(), symbol, commandId, action, error: lastError, retryable });
          return {
            outcome: 'FAILED', commandId, simulation,
            detail: retryable ? `failed after ${attempt} attempt(s): ${lastError}` : `venue refused: ${lastError}`,
          };
        }
        // transport failure: the request may or may not have landed; the retry carries the same id
      }
    }
    return { outcome: 'FAILED', commandId, simulation, detail: lastError };
  }

  /** Re-reads the venue and compares it to the projection; the last word on whether it happened. */
  private async verify(
    action: NapmActionRequest, simulation: NapmSimulation, symbol: string, commandId: string,
  ): Promise<NapmExecuteResult> {
    let fresh: NapmVerificationView;
    try {
      fresh = await this.deps.refresh(symbol);
    } catch (err) {
      const error = errorText(err);
      this.deps.journal.append({
        type: 'ACTION_FAILED', at: this.now(), symbol, commandId, action,
        error: `verification read failed: ${error}`, retryable: false,
      });
      return { outcome: 'RECONCILE', commandId, simulation, detail: `executed but unverifiable: ${error}` };
    }
    const verification = verifyAgainst(action, fresh, simulation.after, {
      qtyTolerance: this.qtyTolerance, walletTolerance: this.walletTolerance,
    });
    this.deps.journal.append({
      type: 'ACTION_VERIFIED', at: this.now(), symbol, commandId,
      expectedQty: simulation.after.openQty, actualQty: fresh.openQty,
      expectedWallet: simulation.after.isolatedWallet, actualWallet: fresh.isolatedWallet,
    });
    if (!verification.ok) {
      this.deps.journal.append({
        type: 'RECONCILIATION_REQUIRED', at: this.now(), symbol,
        reason: `post-action mismatch: ${verification.mismatches.join('; ')}`,
      });
      return { outcome: 'RECONCILE', commandId, simulation, detail: `venue state mismatch: ${verification.mismatches.join('; ')}` };
    }
    return { outcome: 'EXECUTED', commandId, simulation, detail: 'executed and verified against the projection' };
  }

  private async dispatch(action: NapmActionRequest, input: NapmSimulationInput, symbol: string): Promise<void> {
    if (action.type === 'ADD_MARGIN') {
      await this.deps.port.addIsolatedMargin(symbol, action.amount);
    } else if (action.type === 'ADD_POSITION') {
      await this.deps.port.submitEntry(symbol, input.side, action.qty);
    } else {
      await this.deps.port.submitReduceOnly(symbol, input.side, action.qty);
    }
  }
}
