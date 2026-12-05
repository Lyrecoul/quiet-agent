import type { ProviderProtocol } from '../protocol/models.js';
import type { ProviderAdapter } from './adapter.js';
import { AnthropicMessagesAdapter } from './anthropic-messages.js';
import { FixtureProviderAdapter } from './fixture.js';
import { GoogleGeminiAdapter } from './google-gemini.js';
import { OpenAIChatCompatAdapter } from './openai-chat-compat.js';
import { OpenAIResponsesAdapter, type FetchLike } from './openai-responses.js';

export class ProviderRegistry {
  private readonly adapters = new Map<ProviderProtocol, ProviderAdapter>();

  constructor(fetchImpl?: FetchLike) {
    this.register(new OpenAIResponsesAdapter(fetchImpl));
    this.register(new AnthropicMessagesAdapter(fetchImpl));
    this.register(new GoogleGeminiAdapter(fetchImpl));
    this.register(new OpenAIChatCompatAdapter(fetchImpl));
    this.register(new FixtureProviderAdapter());
  }

  register(adapter: ProviderAdapter): void {
    this.adapters.set(adapter.protocol, adapter);
  }

  get(protocol: ProviderProtocol): ProviderAdapter {
    const adapter = this.adapters.get(protocol);
    if (!adapter) {
      throw new Error(`No provider adapter registered for protocol "${protocol}"`);
    }
    return adapter;
  }
}
