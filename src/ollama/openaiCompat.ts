import { HttpClient, OpenAICompatClient } from '@nemesis-oss/ollama-sdk';
import type { AdvisorClient } from './advisor.js';

/**
 * Adapter that wraps OpenAICompatClient and implements the AdvisorClient interface,
 * allowing the crypto-trading-agent to use OpenAI-compatible endpoints (e.g. OpenCode Go)
 * instead of Ollama's native API.
 */
export class OpenAIAdvisorClient implements AdvisorClient {
  private readonly client: OpenAICompatClient;
  private readonly model: string;

  constructor(options: { host: string; apiKey: string; model: string; timeoutMs?: number }) {
    const http = new HttpClient({
      baseUrl: options.host.replace(/\/+$/, ''),
      apiKey: options.apiKey || undefined,
    });
    this.client = new OpenAICompatClient(http);
    this.model = options.model;
  }

  async listModels(): Promise<unknown> {
    return this.client.listModels();
  }

  async generateText(request: { model: string; prompt: string; format?: 'json'; timeoutMs?: number }): Promise<string> {
    const model = request.model || this.model;
    const messages: Array<{ role: 'user' | 'system' | 'assistant' | 'tool'; content: string }> = [
      { role: 'user', content: request.prompt },
    ];
    const response = await this.client.createChatCompletion({
      model,
      messages,
      ...(request.format === 'json' ? { response_format: { type: 'json_object' } } : {}),
    });
    const content = response?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new Error('OpenAI-compatible response has no text content');
    return content;
  }
}
