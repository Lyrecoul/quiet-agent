import { describe, expect, it } from 'vitest';
import { DEFAULT_MODEL_CATALOG } from '../protocol/models.js';
import { MVP_WORKSPACE_TOOLS } from '../tools/types.js';
import { sanitizeItemsForProtocol } from './adapter.js';
import { FixtureProviderAdapter } from './fixture.js';
import type { ConversationItem } from '../protocol/items.js';

describe('FixtureProviderAdapter & opaque sanitization', () => {
  it('streams semantic lifecycle events without API keys', async () => {
    const adapter = new FixtureProviderAdapter();
    const model = DEFAULT_MODEL_CATALOG[0]!;
    const events: string[] = [];

    for await (const ev of adapter.stream({
      runId: 'run_1',
      conversationId: 'conv_1',
      turnId: 'turn_1',
      provider: {
        id: 'fixture',
        name: 'Fixture',
        protocol: 'fixture',
        authMode: 'none',
        enabled: true,
        hasStoredSecret: true,
      },
      model,
      credentials: { mode: 'none' },
      systemPrompt: 'test',
      items: [],
      tools: MVP_WORKSPACE_TOOLS,
      thinkingEffort: 'high',
      signal: new AbortController().signal,
    })) {
      events.push(ev.type);
    }

    expect(events[0]).toBe('run.started');
    expect(events).toContain('reasoning.delta');
    expect(events).toContain('tool_call.started');
    expect(events).toContain('tool_call.completed');
    expect(events).toContain('text.delta');
    expect(events).toContain('usage.updated');
    expect(events[events.length - 1]).toBe('run.completed');
  });

  it('preserves opaque payloads for same protocol and strips them across protocols', () => {
    const items: ConversationItem[] = [
      {
        id: 'r1',
        conversationId: 'c1',
        turnId: 't1',
        createdAt: new Date().toISOString(),
        type: 'reasoning',
        text: 'internal',
        status: 'completed',
        providerOpaque: {
          protocol: 'anthropic-messages',
          kind: 'thinking_signature',
          signature: 'sig_abc123',
        },
      },
    ];

    expect(sanitizeItemsForProtocol(items, 'anthropic-messages')[0]?.providerOpaque).toBeDefined();
    expect(sanitizeItemsForProtocol(items, 'openai-responses')[0]?.providerOpaque).toBeUndefined();
  });
});
