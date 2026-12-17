import { describe, expect, it } from 'vitest';
import { DEFAULT_MODEL_CATALOG } from '../protocol/models.js';
import type { ConversationItem } from '../protocol/items.js';
import type { RunEvent } from '../protocol/events.js';
import { MVP_WORKSPACE_TOOLS } from '../tools/types.js';
import { OpenAIResponsesAdapter, buildResponsesInput, type FetchLike } from './openai-responses.js';
import { AnthropicMessagesAdapter, buildAnthropicMessages } from './anthropic-messages.js';
import { GoogleGeminiAdapter, buildGeminiContents } from './google-gemini.js';
import { OpenAIChatCompatAdapter, buildChatCompatMessages } from './openai-chat-compat.js';
import {
  formatProviderHttpError,
  repairInterruptedHistory,
  sanitizeItemsForProtocol,
} from './adapter.js';
import { formatFriendlyNetworkError, isRetryableNetworkError, isTimeoutError } from '../shared/http.js';
import { parseSseStream } from './sse.js';

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('Multi-Provider Protocol Adapters (Recorded SSE Fixtures)', () => {
  it('OpenAIResponsesAdapter parses semantic SSE, preserves encrypted_content, and calls /responses/compact', async () => {
    let capturedBody: Record<string, unknown> = {};
    const mockFetch: FetchLike = async (url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (String(url).endsWith('/responses/compact')) {
        return new Response(
          JSON.stringify({
            output: [{ type: 'compaction', encrypted_content: 'enc_compact_xyz', text: '摘要' }],
            usage: { input_tokens: 50000, output_tokens: 8000 },
          }),
          { status: 200 }
        );
      }
      return makeSseResponse([
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"id":"rs_1","type":"reasoning"}}\n\n',
        'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","item_id":"rs_1","delta":"思考架构…"}\n\n',
        'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"id":"rs_1","type":"reasoning","encrypted_content":"enc_rs_123"}}\n\n',
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"id":"msg_1","type":"message"}}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg_1","delta":"你好，Quiet Agent。"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":1000,"output_tokens":120,"input_tokens_details":{"cached_tokens":600}}}}\n\n',
      ]);
    };

    const adapter = new OpenAIResponsesAdapter(mockFetch);
    const model = DEFAULT_MODEL_CATALOG.find((m) => m.protocol === 'openai-responses')!;
    const events: RunEvent[] = [];

    for await (const ev of adapter.stream({
      runId: 'r1',
      conversationId: 'c1',
      turnId: 't1',
      provider: {
        id: 'openai',
        name: 'OpenAI',
        protocol: 'openai-responses',
        authMode: 'api_key',
        baseUrl: 'https://api.openai.com/v1',
        enabled: true,
        hasStoredSecret: true,
      },
      model,
      credentials: { mode: 'api_key', apiKey: 'sk-test' },
      systemPrompt: 'You are Quiet Agent',
      items: [
        {
          id: 'u1',
          conversationId: 'c1',
          turnId: 't1',
          createdAt: new Date().toISOString(),
          type: 'user_message',
          text: 'hi',
          attachmentIds: [],
        },
      ],
      tools: MVP_WORKSPACE_TOOLS,
      thinkingEffort: 'high',
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(capturedBody.store).toBe(false);
    expect(capturedBody.reasoning).toEqual({ effort: 'high', summary: 'auto' });
    expect(events.some((e) => e.type === 'reasoning.delta' && e.delta === '思考架构…')).toBe(true);
    expect(events.some((e) => e.type === 'text.delta' && e.delta === '你好，Quiet Agent。')).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === 'item.added' &&
          e.item.providerOpaque?.protocol === 'openai-responses' &&
          e.item.providerOpaque.encryptedContent === 'enc_rs_123'
      )
    ).toBe(true);
    expect(events.some((e) => e.type === 'usage.updated' && e.usage.cacheHitRatio === 0.6)).toBe(true);

    const compacted = await adapter.compact({
      provider: {
        id: 'openai',
        name: 'OpenAI',
        protocol: 'openai-responses',
        authMode: 'api_key',
        enabled: true,
        hasStoredSecret: true,
      },
      model,
      credentials: { mode: 'api_key', apiKey: 'sk-test' },
      items: [],
      signal: new AbortController().signal,
    });
    expect(compacted.encryptedContent).toBe('enc_compact_xyz');
    expect(compacted.tokensAfter).toBe(8000);
  });

  it('AnthropicMessagesAdapter sends adaptive thinking + root output_config.effort and echoes thinking signature', async () => {
    let capturedBody: Record<string, unknown> = {};
    const mockFetch: FetchLike = async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return makeSseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":800,"cache_read_input_tokens":200}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"分析边界态"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_claude_999"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"完成分析。"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
      ]);
    };

    const adapter = new AnthropicMessagesAdapter(mockFetch);
    const model = DEFAULT_MODEL_CATALOG.find((m) => m.protocol === 'anthropic-messages')!;
    const events: RunEvent[] = [];

    for await (const ev of adapter.stream({
      runId: 'r2',
      conversationId: 'c1',
      turnId: 't2',
      provider: {
        id: 'anthropic',
        name: 'Anthropic',
        protocol: 'anthropic-messages',
        authMode: 'api_key',
        enabled: true,
        hasStoredSecret: true,
      },
      model,
      credentials: { mode: 'api_key', apiKey: 'sk-ant-test' },
      systemPrompt: 'sys',
      items: [],
      tools: MVP_WORKSPACE_TOOLS,
      thinkingEffort: 'high',
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(capturedBody.thinking).toEqual({ type: 'adaptive' });
    expect(capturedBody.output_config).toEqual({ effort: 'high' });
    expect(
      events.some(
        (e) =>
          e.type === 'item.added' &&
          e.item.providerOpaque?.protocol === 'anthropic-messages' &&
          e.item.providerOpaque.signature === 'sig_claude_999'
      )
    ).toBe(true);

    // Multi-turn serialization preserves thinking block + signature
    const history: ConversationItem[] = [
      {
        id: 'r_blk',
        conversationId: 'c1',
        turnId: 't2',
        createdAt: new Date().toISOString(),
        type: 'reasoning',
        text: '分析边界态',
        status: 'completed',
        providerOpaque: {
          protocol: 'anthropic-messages',
          kind: 'thinking_signature',
          signature: 'sig_claude_999',
        },
      },
      {
        id: 'tc_1',
        conversationId: 'c1',
        turnId: 't2',
        createdAt: new Date().toISOString(),
        type: 'tool_call',
        callId: 'toolu_1',
        toolName: 'read_file',
        argumentsJson: '{"path":"README.md"}',
        status: 'completed',
      },
    ];
    const serialized = buildAnthropicMessages(history);
    expect(serialized[0]?.role).toBe('assistant');
    expect(serialized[0]?.content[0]).toEqual({
      type: 'thinking',
      thinking: '分析边界态',
      signature: 'sig_claude_999',
    });
  });

  it('GoogleGeminiAdapter maps thinkingLevel and preserves thoughtSignature on tool calls', async () => {
    let capturedBody: Record<string, unknown> = {};
    const mockFetch: FetchLike = async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"先检查 tokens.css"}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"functionCall":{"id":"fc_1","name":"read_file","args":{"path":"tokens.css"}},"thoughtSignature":"gem_sig_77"}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"已读取完成。"}]}}],"usageMetadata":{"promptTokenCount":500,"cachedContentTokenCount":250}}\n\n',
      ]);
    };

    const adapter = new GoogleGeminiAdapter(mockFetch);
    const model = DEFAULT_MODEL_CATALOG.find((m) => m.protocol === 'google-gemini')!;
    const events: RunEvent[] = [];

    for await (const ev of adapter.stream({
      runId: 'r3',
      conversationId: 'c1',
      turnId: 't3',
      provider: {
        id: 'google',
        name: 'Google',
        protocol: 'google-gemini',
        authMode: 'api_key',
        enabled: true,
        hasStoredSecret: true,
      },
      model,
      credentials: { mode: 'api_key', apiKey: 'AIza-test' },
      systemPrompt: 'sys',
      items: [],
      tools: MVP_WORKSPACE_TOOLS,
      thinkingEffort: 'high',
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    const genCfg = capturedBody.generationConfig as { thinkingConfig?: Record<string, unknown> };
    expect(genCfg.thinkingConfig).toEqual({ thinkingLevel: 'HIGH', includeThoughts: true });
    expect(
      events.some(
        (e) =>
          e.type === 'item.added' &&
          e.item.type === 'tool_call' &&
          e.item.providerOpaque?.protocol === 'google-gemini' &&
          e.item.providerOpaque.signature === 'gem_sig_77'
      )
    ).toBe(true);

    const contents = buildGeminiContents([
      {
        id: 'tc_gem',
        conversationId: 'c1',
        turnId: 't3',
        createdAt: new Date().toISOString(),
        type: 'tool_call',
        callId: 'fc_1',
        toolName: 'read_file',
        argumentsJson: '{"path":"tokens.css"}',
        status: 'completed',
        providerOpaque: {
          protocol: 'google-gemini',
          kind: 'thought_signature',
          signature: 'gem_sig_77',
        },
      },
    ]);
    expect((contents[0]?.parts[0] as Record<string, unknown>).thoughtSignature).toBe('gem_sig_77');
  });

  it('OpenAIChatCompatAdapter streams DeepSeek reasoning_content and echoes it back alongside tool_calls', async () => {
    const mockFetch: FetchLike = async () =>
      makeSseResponse([
        'data: {"choices":[{"delta":{"reasoning_content":"深度推演中…"}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_ds_1","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"AGENTS.md\\"}"}}]}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":1000,"prompt_cache_hit_tokens":750}}\n\n',
        'data: [DONE]\n\n',
      ]);

    const adapter = new OpenAIChatCompatAdapter(mockFetch);
    const model = DEFAULT_MODEL_CATALOG.find((m) => m.protocol === 'openai-chat-compat')!;
    const events: RunEvent[] = [];

    for await (const ev of adapter.stream({
      runId: 'r4',
      conversationId: 'c1',
      turnId: 't4',
      provider: {
        id: 'deepseek',
        name: 'DeepSeek',
        protocol: 'openai-chat-compat',
        authMode: 'api_key',
        baseUrl: 'https://api.deepseek.com/v1',
        enabled: true,
        hasStoredSecret: true,
      },
      model,
      credentials: { mode: 'api_key', apiKey: 'sk-ds-test' },
      systemPrompt: 'sys',
      items: [],
      tools: MVP_WORKSPACE_TOOLS,
      thinkingEffort: 'high',
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(events.some((e) => e.type === 'reasoning.delta' && e.delta === '深度推演中…')).toBe(true);
    expect(events.some((e) => e.type === 'tool_call.arguments_delta' && e.delta === '"AGENTS.md"}')).toBe(true);
    const reasoningAdded = events.find(
      (e) =>
        e.type === 'item.added' &&
        e.item.type === 'reasoning' &&
        e.item.status === 'completed'
    );
    expect(reasoningAdded?.type === 'item.added' && reasoningAdded.item.providerOpaque).toEqual({
      protocol: 'openai-chat-compat',
      kind: 'deepseek_reasoning_content',
    });

    // Crucial regression check: DeepSeek echoes assistant.reasoning_content from item.text even when providerOpaque.reasoningContent is omitted
    const serializedFromItemText = buildChatCompatMessages('sys', [
      {
        id: 'u0',
        conversationId: 'c1',
        turnId: 't3',
        createdAt: new Date().toISOString(),
        type: 'user_message',
        text: 'read AGENTS.md',
        attachmentIds: [],
      },
      {
        id: 'ds_r0',
        conversationId: 'c1',
        turnId: 't3',
        createdAt: new Date().toISOString(),
        type: 'reasoning',
        text: '去重后的推演文本…',
        status: 'completed',
        providerOpaque: {
          protocol: 'openai-chat-compat',
          kind: 'deepseek_reasoning_content',
        },
      },
      {
        id: 'ds_tc0',
        conversationId: 'c1',
        turnId: 't3',
        createdAt: new Date().toISOString(),
        type: 'tool_call',
        callId: 'call_ds_0',
        toolName: 'read_file',
        argumentsJson: '{"path":"AGENTS.md"}',
        status: 'completed',
      },
    ]);
    expect(serializedFromItemText.find((m) => m.role === 'assistant')?.reasoning_content).toBe(
      '去重后的推演文本…'
    );

    // Crucial regression check: legacy items with explicit providerOpaque.reasoningContent also preserve compatibility
    const serialized = buildChatCompatMessages('sys', [
      {
        id: 'u1',
        conversationId: 'c1',
        turnId: 't4',
        createdAt: new Date().toISOString(),
        type: 'user_message',
        text: 'read AGENTS.md',
        attachmentIds: [],
      },
      {
        id: 'ds_r1',
        conversationId: 'c1',
        turnId: 't4',
        createdAt: new Date().toISOString(),
        type: 'reasoning',
        text: '深度推演中…',
        status: 'completed',
        providerOpaque: {
          protocol: 'openai-chat-compat',
          kind: 'deepseek_reasoning_content',
          reasoningContent: '深度推演中…',
        },
      },
      {
        id: 'ds_tc1',
        conversationId: 'c1',
        turnId: 't4',
        createdAt: new Date().toISOString(),
        type: 'tool_call',
        callId: 'call_ds_1',
        toolName: 'read_file',
        argumentsJson: '{"path":"AGENTS.md"}',
        status: 'completed',
      },
      {
        id: 'ds_tr1',
        conversationId: 'c1',
        turnId: 't4',
        createdAt: new Date().toISOString(),
        type: 'tool_result',
        callId: 'call_ds_1',
        toolName: 'read_file',
        outputText: '# Rules',
        isError: false,
      },
    ]);

    const assistantTurn = serialized.find((m) => m.role === 'assistant');
    expect(assistantTurn?.reasoning_content).toBe('深度推演中…');
    expect(Array.isArray(assistantTurn?.tool_calls)).toBe(true);
  });

  it('parseSseStream cancels reader on abort and rejects buffers exceeding maxBufferBytes', async () => {
    let readerCancelled = false;
    const ac = new AbortController();
    const hangingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"hello":1}\n\n'));
      },
      cancel() {
        readerCancelled = true;
      },
    });

    await expect(async () => {
      for await (const _frame of parseSseStream(hangingStream, ac.signal)) {
        ac.abort();
      }
    }).rejects.toThrow();
    expect(readerCancelled).toBe(true);

    const oversized = makeSseResponse([`data: ${'x'.repeat(256)}\n\n`]);
    await expect(async () => {
      for await (const _frame of parseSseStream(oversized.body, undefined, { maxBufferBytes: 64 })) {
        // should fail before emitting oversized frame
      }
    }).rejects.toThrow(/maximum buffer/i);
  });

  it('handles Responses missing compaction item, Anthropic legacy budget max_tokens & redacted_thinking, and single Gemini usage event', async () => {
    const badCompactAdapter = new OpenAIResponsesAdapter(async () =>
      new Response(JSON.stringify({ output: [] }), { status: 200 })
    );
    await expect(
      badCompactAdapter.compact({
        provider: {
          id: 'openai',
          name: 'OpenAI',
          protocol: 'openai-responses',
          authMode: 'api_key',
          enabled: true,
          hasStoredSecret: true,
        },
        model: DEFAULT_MODEL_CATALOG.find((m) => m.protocol === 'openai-responses')!,
        credentials: { mode: 'api_key', apiKey: 'sk-test' },
        items: [],
        signal: new AbortController().signal,
      })
    ).rejects.toThrow(/compaction/);

    let anthropicBody: Record<string, unknown> = {};
    const anthropicAdapter = new AnthropicMessagesAdapter(async (_url, init) => {
      anthropicBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return makeSseResponse([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"redacted_thinking","data":"enc_redacted_1"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":10}}\n\n',
      ]);
    });
    const legacyClaudeModel = {
      ...DEFAULT_MODEL_CATALOG.find((m) => m.protocol === 'anthropic-messages')!,
      id: 'claude-3-7-sonnet-20250219',
      capabilities: {
        vision: true,
        tools: true,
        reasoning: true,
        promptCaching: true,
        thinkingStyle: 'anthropic_budget_tokens' as const,
      },
    };
    const antEvents: RunEvent[] = [];
    for await (const ev of anthropicAdapter.stream({
      runId: 'r_ant_red',
      conversationId: 'c1',
      turnId: 't_ant_red',
      provider: {
        id: 'anthropic',
        name: 'Anthropic',
        protocol: 'anthropic-messages',
        authMode: 'api_key',
        enabled: true,
        hasStoredSecret: true,
      },
      model: legacyClaudeModel,
      credentials: { mode: 'api_key', apiKey: 'sk-ant' },
      systemPrompt: 'sys',
      items: [],
      tools: [],
      thinkingEffort: 'xhigh',
      signal: new AbortController().signal,
    })) {
      antEvents.push(ev);
    }

    const thinkingCfg = anthropicBody.thinking as { budget_tokens?: number } | undefined;
    expect(Number(anthropicBody.max_tokens)).toBeGreaterThan(Number(thinkingCfg?.budget_tokens ?? 0));
    const redactedItem = antEvents.find(
      (e) => e.type === 'item.added' && e.item.type === 'reasoning' && e.item.providerOpaque?.protocol === 'anthropic-messages'
    );
    expect(redactedItem?.type === 'item.added' && redactedItem.item.providerOpaque?.protocol === 'anthropic-messages' && redactedItem.item.providerOpaque.redactedData).toBe('enc_redacted_1');
    if (redactedItem?.type === 'item.added') {
      const roundTrip = buildAnthropicMessages([redactedItem.item]);
      expect(roundTrip[0]?.content[0]).toEqual({ type: 'redacted_thinking', data: 'enc_redacted_1' });
    }

    const geminiAdapter = new GoogleGeminiAdapter(async () =>
      makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"part 1"}]}}],"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":5}}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":" part 2"}]}}],"usageMetadata":{"promptTokenCount":250,"candidatesTokenCount":12}}\n\n',
      ])
    );
    const gemEvents: RunEvent[] = [];
    for await (const ev of geminiAdapter.stream({
      runId: 'r_gem_usage',
      conversationId: 'c1',
      turnId: 't_gem_usage',
      provider: {
        id: 'google',
        name: 'Google',
        protocol: 'google-gemini',
        authMode: 'api_key',
        enabled: true,
        hasStoredSecret: true,
      },
      model: DEFAULT_MODEL_CATALOG.find((m) => m.protocol === 'google-gemini')!,
      credentials: { mode: 'api_key', apiKey: 'AIzaTest' },
      systemPrompt: 'sys',
      items: [],
      tools: [],
      thinkingEffort: 'low',
      signal: new AbortController().signal,
    })) {
      gemEvents.push(ev);
    }
    const usageEvents = gemEvents.filter((e) => e.type === 'usage.updated');
    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]?.type === 'usage.updated' ? usageEvents[0].usage.historyTokens : 0).toBe(200);
  });

  it('repairs dangling interrupted tool calls across all protocol serializers so follow-up turns never HTTP 400', () => {
    const now = new Date().toISOString();
    const corrupted: ConversationItem[] = [
      {
        id: 'u1',
        conversationId: 'c1',
        turnId: 't1',
        createdAt: now,
        type: 'user_message',
        text: 'check files',
        attachmentIds: [],
      },
      {
        id: 'r1',
        conversationId: 'c1',
        turnId: 't1',
        createdAt: now,
        type: 'reasoning',
        text: 'thinking...',
        status: 'streaming',
      },
      {
        id: 'tc1',
        conversationId: 'c1',
        turnId: 't1',
        createdAt: now,
        type: 'tool_call',
        callId: 'call_done',
        toolName: 'list_dir',
        argumentsJson: '{"path":"."}',
        status: 'completed',
      },
      {
        id: 'tc2',
        conversationId: 'c1',
        turnId: 't1',
        createdAt: now,
        type: 'tool_call',
        callId: 'call_hung',
        toolName: 'run_command',
        argumentsJson: '{"command":"sleep 99', // truncated JSON!
        status: 'running',
        summaryLabel: '正在执行 sleep 99',
      },
      {
        id: 'tr1',
        conversationId: 'c1',
        turnId: 't1',
        createdAt: now,
        type: 'tool_result',
        callId: 'call_done',
        toolName: 'list_dir',
        outputText: 'README.md',
        isError: false,
      },
      {
        id: 'u2',
        conversationId: 'c1',
        turnId: 't2',
        createdAt: now,
        type: 'user_message',
        text: 'continue please',
        attachmentIds: [],
      },
    ];

    const repaired = repairInterruptedHistory(corrupted);
    expect(repaired.changed).toBe(true);
    expect(repaired.repairedCallIds).toEqual(['call_hung']);
    const repairedTc2 = repaired.items.find((i) => i.type === 'tool_call' && i.callId === 'call_hung');
    expect(repairedTc2?.type === 'tool_call' ? repairedTc2.status : '').toBe('cancelled');
    const repairedReasoning = repaired.items.find((i) => i.id === 'r1');
    expect(repairedReasoning?.type === 'reasoning' ? repairedReasoning.status : '').toBe('completed');

    // Verify OpenAI Chat Compat pairs both tool_calls with tool messages BEFORE u2
    const chatMsgs = buildChatCompatMessages('sys', corrupted);
    const roles = chatMsgs.map((m) => m.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'tool', 'user']);
    const toolMsgs = chatMsgs.filter((m) => m.role === 'tool');
    expect(toolMsgs.map((m) => m.tool_call_id)).toEqual(['call_done', 'call_hung']);
    const assistantMsg = chatMsgs.find((m) => m.role === 'assistant') as {
      tool_calls?: Array<{ id: string; function: { arguments: string } }>;
    };
    expect(assistantMsg.tool_calls?.find((c) => c.id === 'call_hung')?.function.arguments).toBe('{}');

    // Verify Anthropic pairs both tool_use blocks with tool_result blocks in immediately following user message
    const anthropicMsgs = buildAnthropicMessages(corrupted);
    expect(anthropicMsgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    const userAfterTool = anthropicMsgs[2]!.content as Array<{ type: string; tool_use_id?: string }>;
    expect(userAfterTool[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'call_done' });
    expect(userAfterTool[1]).toMatchObject({ type: 'tool_result', tool_use_id: 'call_hung' });
    expect(userAfterTool[2]).toMatchObject({ type: 'text' });

    // Verify Gemini pairs both functionCall parts with matching functionResponse parts
    const geminiContents = buildGeminiContents(corrupted);
    expect(geminiContents.map((c) => c.role)).toEqual(['user', 'model', 'user']);
    const gemUserParts = geminiContents[2]!.parts as Array<{ functionResponse?: { id: string }; text?: string }>;
    expect(gemUserParts[0]?.functionResponse?.id).toBe('call_done');
    expect(gemUserParts[1]?.functionResponse?.id).toBe('call_hung');
    expect(gemUserParts[2]?.text).toContain('continue please');

    // Verify sanitizeItemsForProtocol drops orphan tool_results without a preceding tool_call
    const withOrphan = sanitizeItemsForProtocol(
      [
        {
          id: 'orphan_tr',
          conversationId: 'c1',
          turnId: 't0',
          createdAt: now,
          type: 'tool_result',
          callId: 'missing_call',
          toolName: 'read_file',
          outputText: 'stale',
          isError: false,
        },
        corrupted[5]!,
      ],
      'openai-responses'
    );
    expect(withOrphan.some((i) => i.type === 'tool_result')).toBe(false);
    expect(withOrphan).toHaveLength(1);
  });

  it('flattens unmounted historical tool calls when switching mid-conversation from task mode to chat mode', () => {
    const now = new Date().toISOString();
    const mixedHistory: ConversationItem[] = [
      {
        id: 'u1',
        conversationId: 'c_mode',
        turnId: 't1',
        createdAt: now,
        type: 'user_message',
        text: '读一下 README 并联网查一下版本',
        attachmentIds: [],
      },
      {
        id: 'r1',
        conversationId: 'c_mode',
        turnId: 't1',
        createdAt: now,
        type: 'reasoning',
        text: '先调用本地读文件和联网搜索',
        status: 'completed',
        providerOpaque: {
          protocol: 'anthropic-messages',
          kind: 'thinking_signature',
          signature: 'sig_old_turn',
        },
      },
      {
        id: 'tc_read',
        conversationId: 'c_mode',
        turnId: 't1',
        createdAt: now,
        type: 'tool_call',
        callId: 'call_read',
        toolName: 'read_file',
        argumentsJson: '{"path":"README.md"}',
        status: 'completed',
      },
      {
        id: 'tc_web',
        conversationId: 'c_mode',
        turnId: 't1',
        createdAt: now,
        type: 'tool_call',
        callId: 'call_web',
        toolName: 'search_web',
        argumentsJson: '{"query":"quiet agent"}',
        status: 'completed',
      },
      {
        id: 'tr_read',
        conversationId: 'c_mode',
        turnId: 't1',
        createdAt: now,
        type: 'tool_result',
        callId: 'call_read',
        toolName: 'read_file',
        outputText: '# Quiet Agent Docs',
        isError: false,
      },
      {
        id: 'tr_web',
        conversationId: 'c_mode',
        turnId: 't1',
        createdAt: now,
        type: 'tool_result',
        callId: 'call_web',
        toolName: 'search_web',
        outputText: 'Latest release v0.2.0',
        isError: false,
      },
      {
        id: 'a1',
        conversationId: 'c_mode',
        turnId: 't1',
        createdAt: now,
        type: 'assistant_message',
        text: '已经查完。',
        status: 'completed',
        modelId: 'claude-sonnet',
      },
      {
        id: 'u2',
        conversationId: 'c_mode',
        turnId: 't2',
        createdAt: now,
        type: 'user_message',
        text: '总结一下刚才的内容',
        attachmentIds: [],
      },
    ];

    // 1. Chat mode with NO tools mounted: zero structured tool calls/results across all 4 protocols
    const noTools = new Set<string>();
    const chatCompatNoTools = buildChatCompatMessages('sys', mixedHistory, true, noTools);
    expect(chatCompatNoTools.some((m) => m.role === 'tool' || Boolean(m.tool_calls))).toBe(false);
    expect(
      chatCompatNoTools.some(
        (m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.includes('# Quiet Agent Docs')
      )
    ).toBe(true);

    const anthropicNoTools = buildAnthropicMessages(mixedHistory, true, noTools);
    const antAllBlocks = anthropicNoTools.flatMap((m) => m.content as Array<{ type: string }>);
    expect(antAllBlocks.some((b) => b.type === 'tool_use' || b.type === 'tool_result' || b.type === 'thinking')).toBe(false);

    const geminiNoTools = buildGeminiContents(mixedHistory, true, noTools);
    const gemAllParts = geminiNoTools.flatMap((c) => c.parts as Array<{ functionCall?: unknown; functionResponse?: unknown }>);
    expect(gemAllParts.some((p) => Boolean(p.functionCall) || Boolean(p.functionResponse))).toBe(false);

    const responsesNoTools = buildResponsesInput(mixedHistory, true, noTools) as Array<{ type?: string }>;
    expect(responsesNoTools.some((i) => i.type === 'function_call' || i.type === 'function_call_output')).toBe(false);

    // 2. Chat mode with ONLY search_web mounted: keeps search_web structured, flattens read_file
    const webOnly = new Set<string>(['search_web']);
    const chatCompatWebOnly = buildChatCompatMessages('sys', mixedHistory, true, webOnly);
    const toolRoleMsgs = chatCompatWebOnly.filter((m) => m.role === 'tool');
    expect(toolRoleMsgs).toHaveLength(1);
    expect(toolRoleMsgs[0]?.tool_call_id).toBe('call_web');
    const assistantWithCalls = chatCompatWebOnly.find((m) => Array.isArray(m.tool_calls)) as
      | { content?: string; tool_calls?: Array<{ id: string; function: { name: string } }> }
      | undefined;
    expect(assistantWithCalls?.tool_calls?.map((c) => c.function.name)).toEqual(['search_web']);
    expect(assistantWithCalls?.content).toContain('read_file');
  });

  it('translates HTTP errors and low-level network/timeout errors into clear Chinese messages', () => {
    const http504 = formatProviderHttpError(
      'OpenAI Responses 请求失败',
      504,
      JSON.stringify({ error: { message: 'Gateway request timed out', type: 'timeout' } })
    );
    expect(http504).toContain('HTTP 504');
    expect(http504).toContain('上游网关超时');
    expect(http504).toContain('上游处理超时');

    const http429 = formatProviderHttpError(
      'Anthropic Messages 请求失败',
      429,
      JSON.stringify({ error: { message: 'Rate limit reached for requests' } })
    );
    expect(http429).toContain('HTTP 429');
    expect(http429).toContain('触发速率限制');

    const timeoutErr = new DOMException('Request timed out after 45000ms', 'TimeoutError');
    expect(isTimeoutError(timeoutErr)).toBe(true);
    expect(isRetryableNetworkError(timeoutErr)).toBe(true);
    expect(formatFriendlyNetworkError(timeoutErr)).toContain('请求连接超时');
    expect(formatFriendlyNetworkError(timeoutErr)).toContain('45 秒');

    const fetchErr = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), {
        code: 'ECONNREFUSED',
      }),
    });
    expect(isRetryableNetworkError(fetchErr)).toBe(false);
    expect(formatFriendlyNetworkError(fetchErr)).toContain('连接被目标服务器拒绝');
    expect(formatFriendlyNetworkError(fetchErr)).toContain('ECONNREFUSED');

    const sseIdle = new DOMException('SSE stream idle timeout after 120000ms', 'TimeoutError');
    expect(formatFriendlyNetworkError(sseIdle)).toContain('流式响应空闲超时');
    expect(formatFriendlyNetworkError(sseIdle)).toContain('120 秒');
  });
});
