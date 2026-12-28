/**
 * Chain of Responsibility for signal processing.
 *
 * Each handler decides whether to process (reject) or pass to the next handler.
 * The chain is assembled in SignalOrchestrator and replaces the 105-line
 * inline processSignals() method.
 */

import type { Signal, RiskDecision } from '../types.js';
import type { MarketContext } from '../agents/BaseAgent.js';
import type { DecisionRecord } from './DecisionJournal.js';

export interface SignalHandlerResult {
  action: 'continue' | 'reject' | 'execute';
  record: DecisionRecord;
  reason?: string;
}

export interface SignalHandler {
  handle(signal: Signal, ctx: MarketContext, decision: RiskDecision, record: DecisionRecord, decisionId: string): Promise<SignalHandlerResult>;
  setNext(handler: SignalHandler): SignalHandler;
}
