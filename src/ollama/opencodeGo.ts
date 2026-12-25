import { OpenCodeGoClient } from '@nemesis-oss/ollama-sdk';
import type { AdvisorClient } from './advisor.js';

/**
 * Free models have no monthly usage cap (monthly_usage === null) and are
 * zero-cost, but may use data for training (training=true, zdr=false).
 * Billed models have a monthly allowance and are zero-data-retention.
 */
interface GoModel {
  id: string;
  name: string;
  context: number;
  free: boolean;
  featured: boolean;
  zdr: boolean;
}

/**
 * Adapter that wraps OpenCodeGoClient and implements the AdvisorClient interface.
 *
 * Auto-discovers available models on first use and tries them in priority order:
 *   1. Free models (unlimited, no cost) — featured first, then by context size
 *   2. Billed models (monthly allowance) — featured first, then by context size
 *
 * When a model fails (404, timeout, auth error), it is marked as failed and the
 * next model is tried. Failed models are retried after a cooldown period.
 * If all OpenCode Go models fail, the caller falls back to Ollama.
 */
export class OpenCodeGoAdvisorClient implements AdvisorClient {
  private readonly client: OpenCodeGoClient;
  private readonly userAgent: string;
  private readonly timeoutMs: number;
  private readonly sessionId: string;

  /** Cached model list, populated on first listModels() call. */
  private models: GoModel[] | null = null;
  /** Models that have failed recently; retried after cooldown. */
  private failedModels = new Map<string, number>();
  /** Cooldown before retrying a failed model (5 minutes). */
  private static readonly COOLDOWN_MS = 5 * 60_000;
  /** Currently preferred model index in the sorted list. */
  private currentIndex = 0;

  constructor(options: { apiKey: string; model?: string; userAgent?: string; timeoutMs?: number }) {
    this.client = new OpenCodeGoClient({
      apiKey: options.apiKey,
      userAgent: options.userAgent ?? 'crypto-trading-agent/1.0.0',
    });
    this.userAgent = options.userAgent ?? 'crypto-trading-agent/1.0.0';
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.sessionId = `cta-${Date.now()}`;
    // If a specific model is requested, use it as the preferred first choice
    if (options.model) {
      this.preferredModel = options.model;
    }
  }

  private preferredModel: string | null = null;

  async listModels(): Promise<unknown> {
    const result = await this.client.listModels();
    this.models = (result.data ?? []).map((m: any) => ({
      id: m.id,
      name: m.name ?? m.id,
      context: m.limit?.context ?? 0,
      free: m.go?.monthly_usage === null,
      featured: m.go?.featured === true,
      zdr: m.go?.zdr === true,
    }));
    // Sort: free first (featured first, then by context desc), then billed (featured first, then by context desc)
    this.models.sort((a, b) => {
      if (a.free !== b.free) return a.free ? -1 : 1;
      if (a.featured !== b.featured) return a.featured ? -1 : 1;
      return b.context - a.context;
    });
    // If a preferred model is set, move it to the front
    if (this.preferredModel) {
      const idx = this.models.findIndex((m) => m.id === this.preferredModel);
      if (idx > 0) {
        const [m] = this.models.splice(idx, 1);
        this.models.unshift(m);
      }
    }
    this.currentIndex = 0;
    return result;
  }

  /** Returns the sorted list of available models, fetching if needed. */
  private async getModels(): Promise<GoModel[]> {
    if (!this.models) await this.listModels();
    return this.models ?? [];
  }

  /** Returns the next usable model, skipping recently failed ones. */
  private async nextModel(): Promise<GoModel | null> {
    const models = await this.getModels();
    const now = Date.now();
    // Reset cooldowns that have expired
    for (const [id, ts] of this.failedModels) {
      if (now - ts > OpenCodeGoAdvisorClient.COOLDOWN_MS) this.failedModels.delete(id);
    }
    // Find the first non-failed model starting from currentIndex
    for (let i = 0; i < models.length; i++) {
      const idx = (this.currentIndex + i) % models.length;
      const model = models[idx];
      if (!this.failedModels.has(model.id)) {
        this.currentIndex = idx;
        return model;
      }
    }
    // All models failed — clear failures and try again
    this.failedModels.clear();
    if (models.length > 0) {
      this.currentIndex = 0;
      return models[0];
    }
    return null;
  }

  /** Mark a model as failed so it's skipped on subsequent calls. */
  private markFailed(modelId: string): void {
    this.failedModels.set(modelId, Date.now());
  }

  async generateText(request: { model: string; prompt: string; format?: 'json'; timeoutMs?: number }): Promise<string> {
    const timeoutMs = request.timeoutMs ?? this.timeoutMs;
    const maxAttempts = 3;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const model = await this.nextModel();
      if (!model) throw new Error('No OpenCode Go models available');

      try {
        const session = this.client.session({ id: this.sessionId });
        const result = await session.chat({
          model: model.id,
          messages: [{ role: 'user', content: request.prompt }],
        });
        if (typeof result.content !== 'string' || result.content.length === 0) {
          throw new Error(`OpenCode Go model ${model.id} returned empty response`);
        }
        return result.content;
      } catch (err) {
        this.markFailed(model.id);
        this.currentIndex = (this.currentIndex + 1) % (this.models?.length ?? 1);
        if (attempt === maxAttempts - 1) {
          throw err;
        }
      }
    }
    throw new Error('All OpenCode Go models failed');
  }
}
