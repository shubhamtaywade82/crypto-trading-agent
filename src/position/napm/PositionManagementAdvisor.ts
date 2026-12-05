import { z } from 'zod';
import { parseJsonLoose } from '../../ollama/jsonMode.js';
import {
  simulateAction, type NapmActionRequest, type NapmSimulation, type NapmSimulationInput,
} from './LiquidationRiskEngine.js';
import type { NapmMandate } from './PositionMonitor.js';
import type { NapmOperation } from './RecoveryPositionManager.js';

/**
 * NAPM position management advisor (rollout phase 3): the AI layer of the basket management, in
 * exactly the role the design fixes for it — advisory, never an authority. The advisor sees a
 * snapshot of deterministic numbers, may propose one of the three operations, and every proposal
 * is then re-simulated by `simulateAction` and checked against the operations the current band
 * and phase allow. It cannot veto anything:
 *
 *  - a mandated defense (REDUCE / EMERGENCY_REDUCE / FLATTEN) does not consult it at all — the
 *    port is never called, so a slow or dead model can never delay a margin defense;
 *  - offline, slow or malformed, the advisor produces no proposal and the deterministic mandate
 *    continues unchanged;
 *  - a proposal outside the allowed operations is refused before it is even simulated;
 *  - a proposal the risk engine rejects stays rejected — the engine's rejections are final.
 */

export interface NapmAdvisorPort {
  generate(prompt: string): Promise<string>;
}

export type NapmConsultOutcome =
  /** A proposal that the engine approved; the caller still owns the final decision. */
  'PROPOSAL'
  /** The model replied HOLD; nothing proposed. */
  | 'HOLD'
  /** The port failed: no proposal, the deterministic path continues. */
  | 'OFFLINE'
  /** The reply was not the JSON schema asked for: no proposal, never fatal. */
  | 'MALFORMED'
  /** The mandate is defensive: the advisor was skipped entirely. */
  | 'SKIPPED_MANDATE'
  /** The proposal is an operation the current phase and band forbid. */
  | 'OUTSIDE_MANDATE'
  /** The proposal reached the engine and the engine refused it. */
  | 'ENGINE_REJECTED';

export interface NapmConsultation {
  readonly outcome: NapmConsultOutcome;
  readonly proposal: NapmActionRequest | null;
  /** The proposal's simulation, when one was run (OUTSIDE_MANDATE and earlier: null). */
  readonly simulation: NapmSimulation | null;
  readonly rationale: string;
}

const advisorReply = z.object({
  action: z.enum(['ADD_MARGIN', 'ADD_POSITION', 'REDUCE_POSITION', 'HOLD']),
  amount: z.number().positive().optional(),
  qty: z.number().positive().optional(),
  price: z.number().positive().optional(),
  rationale: z.string().max(200).optional(),
});

/** The numbers the model is allowed to see: one basket, deterministic, no credentials, no keys. */
export interface NapmAdvisorBrief {
  readonly symbol: string;
  readonly side: string;
  readonly openQty: number;
  readonly averageEntry: number;
  readonly markPrice: number;
  readonly liqDistancePct: number | null;
  readonly marginRatioPct: number | null;
  readonly band: string;
  readonly netPnl: number;
  readonly netRoiPct: number | null;
  readonly impliedLeverage: number | null;
  readonly availableReserve: number;
  readonly allowedOperations: readonly NapmOperation[];
  readonly mandate: NapmMandate;
}

const promptFor = (brief: NapmAdvisorBrief): string =>
  `You advise on a crypto futures basket under strict risk rules. Snapshot: ${JSON.stringify(brief)}. ` +
  'You may propose exactly one action or HOLD. Reply with JSON only: ' +
  '{"action":"ADD_MARGIN"|"ADD_POSITION"|"REDUCE_POSITION"|"HOLD","amount":<usdt, for ADD_MARGIN>,' +
  '"qty":<contracts, for ADD_POSITION or REDUCE_POSITION>,"price":<price, for ADD_POSITION>,' +
  '"rationale":"<max 200 words>"}. ' +
  `Operations currently allowed: ${brief.allowedOperations.length > 0 ? brief.allowedOperations.join(', ') : 'none: HOLD'}. ` +
  'ADD_POSITION needs an independently confirmed setup, never a rescue of a losing basket. ' +
  'Your reply is advisory: the deterministic risk engine re-checks every number and cannot be overruled.';

export class PositionManagementAdvisor {
  constructor(private readonly port: NapmAdvisorPort) {}

  /**
   * One consultation. Consults only when the mandate leaves room for advice; the defensive
   * mandates (REDUCE, EMERGENCY_REDUCE, FLATTEN) skip the model entirely.
   */
  async consult(
    brief: NapmAdvisorBrief, input: NapmSimulationInput,
  ): Promise<NapmConsultation> {
    if (brief.mandate.kind === 'REDUCE' || brief.mandate.kind === 'EMERGENCY_REDUCE' || brief.mandate.kind === 'FLATTEN') {
      return { outcome: 'SKIPPED_MANDATE', proposal: null, simulation: null, rationale: `mandate ${brief.mandate.kind} executes without advice` };
    }

    let text: string;
    try {
      text = await this.port.generate(promptFor(brief));
    } catch (err) {
      return { outcome: 'OFFLINE', proposal: null, simulation: null, rationale: `advisor unavailable: ${err instanceof Error ? err.message : String(err)}` };
    }

    let reply: z.infer<typeof advisorReply>;
    try {
      const parsed = advisorReply.parse(parseJsonLoose(text));
      reply = parsed;
    } catch {
      return { outcome: 'MALFORMED', proposal: null, simulation: null, rationale: 'advisor reply was not the JSON schema asked for' };
    }

    if (reply.action === 'HOLD') {
      return { outcome: 'HOLD', proposal: null, simulation: null, rationale: reply.rationale ?? 'advisor holds' };
    }
    if (!brief.allowedOperations.includes(reply.action)) {
      return { outcome: 'OUTSIDE_MANDATE', proposal: null, simulation: null, rationale: `${reply.action} is not allowed in band ${brief.band}: ${reply.rationale ?? 'no rationale given'}` };
    }

    const proposal: NapmActionRequest = reply.action === 'ADD_MARGIN'
      ? { type: 'ADD_MARGIN', amount: reply.amount ?? 0 }
      : reply.action === 'ADD_POSITION'
        ? { type: 'ADD_POSITION', qty: reply.qty ?? 0, price: reply.price ?? 0 }
        : { type: 'REDUCE_POSITION', qty: reply.qty ?? 0, price: reply.price ?? 0 };
    if (proposal.type === 'ADD_MARGIN' && !(proposal.amount > 0)) {
      return { outcome: 'MALFORMED', proposal: null, simulation: null, rationale: 'ADD_MARGIN without a positive amount' };
    }
    if (proposal.type !== 'ADD_MARGIN' && !(proposal.qty > 0)) {
      return { outcome: 'MALFORMED', proposal: null, simulation: null, rationale: `${proposal.type} without a positive quantity` };
    }
    if (proposal.type === 'ADD_POSITION' && !(proposal.price > 0)) {
      return { outcome: 'MALFORMED', proposal: null, simulation: null, rationale: 'ADD_POSITION without a positive price' };
    }

    // the single authority: the proposal is simulated exactly like any other
    const simulation = simulateAction(proposal, input);
    if (!simulation.approved) {
      return { outcome: 'ENGINE_REJECTED', proposal, simulation, rationale: `engine refused: ${simulation.rejections.join('; ')}` };
    }
    return { outcome: 'PROPOSAL', proposal, simulation, rationale: reply.rationale ?? 'advisor proposal approved by the engine' };
  }
}
