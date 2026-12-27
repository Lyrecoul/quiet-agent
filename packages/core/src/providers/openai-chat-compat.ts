import type { RunEvent } from '../protocol/events.js';
import type { ConversationItem } from '../protocol/items.js';
import type { ModelDefinition, ProviderConfig } from '../protocol/models.js';
import {
  formatProviderHttpError,
  sanitizeItemsForProtocol,
  type ProviderAdapter,
  type ProviderConnectionTestResult,
  type ProviderStreamRequest,
  type ResolvedCredentials,
} from './adapter.js';
import { normalizeBaseUrl, parseSseStream } from './sse.js';
import { buildUserMessageTextWithAttachments, getAttachmentImages } from './attachments.js';
import type { FetchLike } from './openai-responses.js';
import { fetchWithConnectTimeoutManaged, fetchWithTimeout, formatFriendlyNetworkError } from '../shared/http.js';

const DEFAULT_COMPAT_BASE = 'https://api.deepseek.com/v1';

/**
 * Serializes ConversationItem[] into OpenAI Chat Completions format.
 * CRITICAL (DeepSeek thinking + tool calling):
 * Preserves and echoes `reasoning_content` on assistant messages containing `tool_calls`
 * to prevent HTTP 400 invalid_request_error from DeepSeek / compatible reasoning endpoints.
 */
export function buildChatCompatMessages(
  systemPrompt: string,
  items: readonly ConversationItem[],
  supportsVision = true,
  allowedToolNames?: ReadonlySet<string>
): Array<Record<string, unknown>> {
  const sanitized = sanitizeItemsForProtocol(items, 'openai-chat-compat', allowedToolNames);
  const messages: Array<Record<string, unknown>> = [{ role: 'system', content: systemPrompt }];

  let pendingReasoning: string | undefined;
  let pendingAssistantText = '';
  let pendingToolCalls: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }> = [];

  let pendingToolImages: Array<{ dataUrl: string; label?: string }> = [];

  const flushToolImages = () => {
    if (pendingToolImages.length === 0) return;
    const labels = pendingToolImages.map((img) => img.label).filter(Boolean).join('、');
    const parts: Array<Record<string, unknown>> = [
      {
        type: 'text',
        text: labels
          ? `[文档页面图像] 以下是刚调用工具渲染的页面图像（${labels}），请结合工具文本结果识别其中的公式、图表或版面细节：`
          : '[文档页面图像] 以下是刚调用工具渲染的页面图像，请结合工具文本结果识别细节：',
      },
    ];
    for (const img of pendingToolImages) {
      parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
    }
    messages.push({ role: 'user', content: parts });
    pendingToolImages = [];
  };

  const flushAssistant = () => {
    if (!pendingReasoning && !pendingAssistantText && pendingToolCalls.length === 0) return;
    const msg: Record<string, unknown> = {
      role: 'assistant',
      content: pendingAssistantText,
    };
    if (pendingReasoning) {
      msg.reasoning_content = pendingReasoning;
    }
    if (pendingToolCalls.length > 0) {
      msg.tool_calls = pendingToolCalls;
    }
    messages.push(msg);
    pendingReasoning = undefined;
    pendingAssistantText = '';
    pendingToolCalls = [];
  };

  for (const item of sanitized) {
    if (item.type !== 'tool_result') {
      flushToolImages();
    }
    switch (item.type) {
      case 'user_message': {
        flushAssistant();
        const combinedText = buildUserMessageTextWithAttachments(item, supportsVision);
        const images = supportsVision ? getAttachmentImages(item.attachments) : [];
        if (images.length > 0) {
          const parts: Array<Record<string, unknown>> = [];
          if (combinedText) {
            parts.push({ type: 'text', text: combinedText });
          }
          for (const img of images) {
            parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
          }
          messages.push({ role: 'user', content: parts });
        } else {
          messages.push({ role: 'user', content: combinedText });
        }
        break;
      }
      case 'reasoning': {
        const text =
          item.providerOpaque?.protocol === 'openai-chat-compat' &&
          item.providerOpaque.reasoningContent
            ? item.providerOpaque.reasoningContent
            : item.text;
        pendingReasoning = pendingReasoning ? `${pendingReasoning}\n${text}` : text;
        break;
      }
      case 'assistant_message':
        pendingAssistantText = pendingAssistantText
          ? `${pendingAssistantText}\n\n${item.text}`
          : item.text;
        break;
      case 'tool_call':
        pendingToolCalls.push({
          id: item.callId,
          type: 'function',
          function: {
            name: item.toolName,
            arguments: item.argumentsJson || '{}',
          },
        });
        break;
      case 'tool_result':
        flushAssistant();
        messages.push({
          role: 'tool',
          tool_call_id: item.callId,
          content: item.outputText,
        });
        if (supportsVision && item.images && item.images.length > 0) {
          for (const img of item.images) {
            if (img.dataUrl) {
              pendingToolImages.push({ dataUrl: img.dataUrl, label: img.label });
            }
          }
        }
        break;
      case 'compaction':
        flushAssistant();
        if (item.summaryText) {
          messages.push({ role: 'system', content: `[上下文摘要]\n${item.summaryText}` });
        }
        break;
    }
  }

  flushAssistant();
  flushToolImages();
  return messages;
}

/**
 * Compatibility adapter for `/v1/chat/completions` endpoints (DeepSeek, Qwen, custom relays, Ollama).
 * Handles `delta.reasoning_content` / `delta.reasoning` streaming and multi-turn echo.
 */
export class OpenAIChatCompatAdapter implements ProviderAdapter {
  readonly protocol = 'openai-chat-compat' as const;
  private readonly fetchImpl: FetchLike;

  constructor(fetchImpl: FetchLike = fetch) {
    this.fetchImpl = fetchImpl;
  }

  private buildHeaders(provider: ProviderConfig, credentials: ResolvedCredentials): Record<string, string> {
    const token = credentials.accessToken || credentials.apiKey;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...provider.customHeaders,
      ...credentials.extraHeaders,
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  }

  async testConnection(
    provider: ProviderConfig,
    credentials: ResolvedCredentials
  ): Promise<ProviderConnectionTestResult> {
    const base = normalizeBaseUrl(provider.baseUrl, DEFAULT_COMPAT_BASE);
    const start = Date.now();
    try {
      const res = await fetchWithTimeout(
        this.fetchImpl,
        `${base}/models`,
        {
          method: 'GET',
          headers: this.buildHeaders(provider, credentials),
        },
        15_000
      );
      const latencyMs = Date.now() - start;
      if (!res.ok) {
        return {
          ok: false,
          latencyMs,
          message: formatProviderHttpError('连接测试失败', res.status, await res.text()),
        };
      }
      const json = (await res.json()) as { data?: unknown[] };
      return {
        ok: true,
        latencyMs,
        message: 'Chat Completions 兼容端点连通正常',
        discoveredModelCount: Array.isArray(json.data) ? json.data.length : undefined,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: formatFriendlyNetworkError(err),
      };
    }
  }

  async listModels(
    provider: ProviderConfig,
    credentials: ResolvedCredentials
  ): Promise<ModelDefinition[]> {
    const base = normalizeBaseUrl(provider.baseUrl, DEFAULT_COMPAT_BASE);
    const res = await fetchWithTimeout(
      this.fetchImpl,
      `${base}/models`,
      {
        method: 'GET',
        headers: this.buildHeaders(provider, credentials),
      },
      15_000
    );
    if (!res.ok) {
      throw new Error(formatProviderHttpError('拉取模型失败', res.status, await res.text()));
    }
    const json = (await res.json()) as {
      data?: Array<{ id?: string; context_length?: number }>;
    };
    const nonChatRe = /(embedding|rerank|whisper|tts|bge-|e5-)/i;

    return (json.data ?? [])
      .filter((m) => Boolean(m.id) && !nonChatRe.test(String(m.id)))
      .map((m): ModelDefinition => {
        const id = String(m.id);
        const isReasoning = /(reasoner|r1|thinking|qwq|deepseek-v4|deepseek-chat|o1|o3|o4)/i.test(id);
        const isVision = /(vl|vision|gpt-4o|gpt-5|claude|gemini|pixtral)/i.test(id);
        const ctx = m.context_length ?? 128_000;
        const ctxLabel = ctx >= 1_000_000 ? `${Math.round(ctx / 1_000_000)}M` : `${Math.round(ctx / 1000)}K`;
        return {
          id,
          providerId: provider.id,
          protocol: 'openai-chat-compat',
          displayName: id,
          contextWindowTokens: ctx,
          contextLabel: ctxLabel,
          defaultEffort: isReasoning ? 'auto' : null,
          supportedEfforts: isReasoning ? ['auto', 'none', 'low', 'medium', 'high'] : [],
          capabilitiesSummary: [isVision ? '视觉' : null, isReasoning ? '思考' : null, '工具']
            .filter(Boolean)
            .join(' · '),
          capabilities: {
            vision: isVision,
            tools: true,
            reasoning: isReasoning,
            promptCaching: true,
            thinkingStyle: isReasoning ? 'deepseek_reasoning_content' : 'none',
          },
          enabled: false,
          source: 'remote',
        };
      });
  }

  async *stream(request: ProviderStreamRequest): AsyncIterable<RunEvent> {
    const { runId, conversationId, turnId, provider, model, credentials, signal } = request;
    const base = normalizeBaseUrl(provider.baseUrl, DEFAULT_COMPAT_BASE);

    const allowedToolNames = new Set(
      model.capabilities.tools ? request.tools.map((t) => t.name) : []
    );

    const payload: Record<string, unknown> = {
      model: model.id,
      messages: buildChatCompatMessages(
        request.systemPrompt,
        request.items,
        model.capabilities.vision,
        allowedToolNames
      ),
      stream: true,
      stream_options: { include_usage: true },
    };

    if (model.capabilities.reasoning) {
      if (request.thinkingEffort === 'none') {
        payload.thinking = { type: 'disabled' };
      } else if (request.thinkingEffort && request.thinkingEffort !== 'auto') {
        payload.reasoning_effort = request.thinkingEffort === 'xhigh' ? 'high' : request.thinkingEffort;
        if (model.capabilities.thinkingStyle === 'deepseek_reasoning_content') {
          payload.thinking = { type: 'enabled' };
        }
      }
    }

    if (request.tools.length > 0 && model.capabilities.tools) {
      payload.tools = request.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
      if (request.toolChoice) {
        payload.tool_choice = request.toolChoice;
      }
    }

    const { response: res, cleanup: cleanupConnect } = await fetchWithConnectTimeoutManaged(
      this.fetchImpl,
      `${base}/chat/completions`,
      {
        method: 'POST',
        headers: this.buildHeaders(provider, credentials),
        signal,
        body: JSON.stringify(payload),
      },
      45_000
    );

    try {
    if (!res.ok) {
      const errText = await res.text();
      yield {
        type: 'run.error',
        runId,
        conversationId,
        code: res.status === 401 ? 'auth_failed' : res.status === 429 ? 'rate_limited' : 'provider_error',
        message: formatProviderHttpError('Chat Compat 请求失败', res.status, errText),
        retryable: res.status === 408 || res.status === 429 || res.status >= 500,
      };
      return;
    }

    yield {
      type: 'run.started',
      runId,
      conversationId,
      turnId,
      modelId: model.id,
      timestamp: new Date().toISOString(),
    };

    let reasoningId: string | null = null;
    let reasoningText = '';
    let reasoningStartedAt = 0;
    let reasoningCounter = 0;
    let messageId: string | null = null;
    const toolByIndex = new Map<number, { localId: string; callId: string }>();
    const toolIndexById = new Map<string, number>();

    const finishReasoning = function* (): Generator<RunEvent> {
      if (!reasoningId) return;
      const durationMs = Date.now() - reasoningStartedAt;
      if (reasoningText) {
        yield {
          type: 'item.added',
          runId,
          item: {
            id: reasoningId,
            conversationId,
            turnId,
            createdAt: new Date().toISOString(),
            type: 'reasoning',
            text: reasoningText,
            status: 'completed',
            durationMs,
            providerOpaque: {
              protocol: 'openai-chat-compat',
              kind: 'deepseek_reasoning_content',
            },
          },
        };
      }
      yield { type: 'reasoning.completed', runId, itemId: reasoningId, durationMs };
      reasoningId = null;
      reasoningText = '';
    };

    for await (const frame of parseSseStream(res.body, signal, { idleTimeoutMs: 120_000 })) {
      if (frame.data === '[DONE]') break;
      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(frame.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      const choices = (chunk.choices ?? []) as Array<{
        delta?: {
          reasoning_content?: string | null;
          reasoning?: string | null;
          content?: string | null;
          tool_calls?: Array<{
            index?: number;
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;

      const delta = choices[0]?.delta;
      if (delta) {
        const thoughtDelta = delta.reasoning_content ?? delta.reasoning;
        if (thoughtDelta) {
          if (!reasoningId) {
            reasoningId = `${turnId}_compat_reasoning_${++reasoningCounter}`;
            reasoningText = '';
            reasoningStartedAt = Date.now();
            yield {
              type: 'item.added',
              runId,
              item: {
                id: reasoningId,
                conversationId,
                turnId,
                createdAt: new Date().toISOString(),
                type: 'reasoning',
                text: '',
                status: 'streaming',
              },
            };
          }
          reasoningText += thoughtDelta;
          yield { type: 'reasoning.delta', runId, itemId: reasoningId, delta: thoughtDelta };
        }

        if (delta.content) {
          yield* finishReasoning();
          if (!messageId) {
            messageId = `${turnId}_compat_msg`;
            yield {
              type: 'item.added',
              runId,
              item: {
                id: messageId,
                conversationId,
                turnId,
                createdAt: new Date().toISOString(),
                type: 'assistant_message',
                text: '',
                status: 'streaming',
                modelId: model.id,
              },
            };
          }
          yield { type: 'text.delta', runId, itemId: messageId, delta: delta.content };
        }

        if (delta.tool_calls) {
          yield* finishReasoning();
          for (const tc of delta.tool_calls) {
            let idx: number;
            if (typeof tc.index === 'number') {
              idx = tc.index;
            } else if (tc.id) {
              const existingIdx = toolIndexById.get(tc.id);
              if (existingIdx !== undefined) {
                idx = existingIdx;
              } else {
                idx = toolByIndex.size;
                toolIndexById.set(tc.id, idx);
              }
            } else {
              idx = toolByIndex.size;
            }
            let entry = toolByIndex.get(idx);
            if (!entry) {
              const callId = tc.id ?? `${turnId}_tc_${idx}`;
              const localId = `${turnId}_tool_${callId}`;
              entry = { localId, callId };
              toolByIndex.set(idx, entry);
              yield {
                type: 'item.added',
                runId,
                item: {
                  id: localId,
                  conversationId,
                  turnId,
                  createdAt: new Date().toISOString(),
                  type: 'tool_call',
                  callId,
                  toolName: tc.function?.name ?? 'unknown_tool',
                  argumentsJson: tc.function?.arguments ?? '',
                  status: 'streaming_args',
                },
              };
            } else if (tc.function?.arguments) {
              yield {
                type: 'tool_call.arguments_delta',
                runId,
                itemId: entry.localId,
                callId: entry.callId,
                delta: tc.function.arguments,
              };
            }
          }
        }
      }

      const usage = chunk.usage as
        | { prompt_tokens?: number; prompt_cache_hit_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }
        | undefined;
      if (usage?.prompt_tokens) {
        const cached = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0;
        yield {
          type: 'usage.updated',
          runId,
          usage: {
            modelContextWindow: model.contextWindowTokens,
            systemAndToolsTokens: Math.round(usage.prompt_tokens * 0.2),
            historyTokens: Math.round(usage.prompt_tokens * 0.8),
            attachmentsTokens: 0,
            cacheHitRatio: cached / usage.prompt_tokens,
          },
        };
      }
    }

    yield* finishReasoning();
    yield { type: 'run.completed', runId, conversationId, finishReason: 'stop' };
    } finally {
      cleanupConnect();
    }
  }
}
