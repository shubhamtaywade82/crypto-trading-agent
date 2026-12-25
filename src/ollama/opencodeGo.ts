import { OpenCodeGoClient } from '@nemesis-oss/ollama-sdk';
import type { AdvisorClient } from './advisor.js';

/**
 * Adapter that wraps OpenCodeGoClient and implements the AdvisorClient interface,
 * allowing the crypto-trading-agent to use OpenCode Go (free + billed coding models)
 * instead of a local Ollama server.
 *
 * Requires OPENCODE_API_KEY (oc_sk_...) — pass via config or env.
 * No local Ollama server is involved.
 */
export class OpenCodeGoAdvisorClient implements AdvisorClient {
  private readonly client: OpenCodeGoClient;
  private readonly model: string;
  private readonly sessionId: string;

  constructor(options: { apiKey: string; model: string; userAgent?: string; timeoutMs?: number }) {
    this.client = new OpenCodeGoClient({
      apiKey: options.apiKey,
      userAgent: options.userAgent ?? 'crypto-trading-agent/1.0.0',
    });
    this.model = options.model;
    this.sessionId = `cta-${Date.now()}`;
  }

  async listModels(): Promise<unknown> {
    return this.client.listModels();
  }

  async generateText(request: { model: string; prompt: string; format?: 'json'; timeoutMs?: number }): Promise<string> {
    const model = request.model || this.model;
    const session = this.client.session({ id: this.sessionId });
    const result = await session.chat({
      model,
      messages: [{ role: 'user', content: request.prompt }],
    });
    if (typeof result.content !== 'string' || result.content.length === 0) {
      throw new Error('OpenCode Go response has no text content');
    }
    return result.content;
  }
}
