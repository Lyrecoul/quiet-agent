import type { RunEvent } from '../protocol/events.js';
import type { ConversationItem } from '../protocol/items.js';
import type { ModelDefinition, ProviderConfig, ThinkingEffort } from '../protocol/models.js';
import {
  formatProviderHttpError,
  sanitizeItemsForProtocol,
  type ProviderAdapter,
  type ProviderCompactionRequest,
  type ProviderCompactionResult,
  type ProviderConnectionTestResult,
  type ProviderStreamRequest,
  type ResolvedCredentials,
} from './adapter.js';
import { normalizeBaseUrl, parseSseStream } from './sse.js';
import { buildUserMessageTextWithAttachments, getAttachmentImages } from './attachments.js';
import { fetchWithConnectTimeoutManaged, fetchWithTimeout, formatFriendlyNetworkError } from '../shared/http.js';

const DEFAULT_OPENAI_BASE = 'https://api.openai.com/v1';

export type FetchLike = typeof fetch;

function mapEffortToOpenAI(effort: ThinkingEffort | null): string | undefined {
  if (!effort || effort === 'auto') return undefined;
  if (effort === 'none') return 'none';
  return effort; // low | medium | high | xhigh
}

export function buildResponsesInput(
  items: readonly ConversationItem[],
  supportsVision = true,
  allowedToolNames?: ReadonlySet<string>
): unknown[] {
  const sanitized = sanitizeItemsForProtocol(items, 'openai-responses', allowedToolNames);
  const input: unknown[] = [];

  for (const item of sanitized) {
    switch (item.type) {
      case 'user_message': {
        const combinedText = buildUserMessageTextWithAttachments(item, supportsVision);
        const images = supportsVision ? getAttachmentImages(item.attachments) : [];
        const content: unknown[] = [{ type: 'input_text', text: combinedText }];
        for (const img of images) {
          content.push({ type: 'input_image', image_url: img.dataUrl });
        }
        input.push({
          type: 'message',
          role: 'user',
          content,
        });
        break;
      }
      case 'assistant_message':
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: item.text }],
        });
        break;
      case 'reasoning':
        if (item.providerOpaque?.protocol === 'openai-responses') {
          input.push({
            type: 'reasoning',
            id: item.providerOpaque.itemId,
            encrypted_content: item.providerOpaque.encryptedContent,
            summary: item.text ? [{ type: 'summary_text', text: item.text }] : [],
          });
        }
        break;
      case 'tool_call':
        input.push({
          type: 'function_call',
          call_id: item.callId,
          name: item.toolName,
          arguments: item.argumentsJson,
        });
        break;
      case 'tool_result': {
        const toolImages = supportsVision ? item.images ?? [] : [];
        if (toolImages.length > 0) {
          const outputParts: unknown[] = [{ type: 'input_text', text: item.outputText }];
          for (const img of toolImages) {
            if (img.dataUrl) {
              outputParts.push({ type: 'input_image', image_url: img.dataUrl });
            }
          }
          input.push({
            type: 'function_call_output',
            call_id: item.callId,
            output: outputParts,
          });
        } else {
          input.push({
            type: 'function_call_output',
            call_id: item.callId,
            output: item.outputText,
          });
        }
        break;
      }
      case 'compaction':
        if (item.providerOpaque?.protocol === 'openai-responses') {
          input.push({
            type: 'compaction',
            encrypted_content: item.providerOpaque.encryptedContent,
          });
        } else if (item.summaryText) {
          input.push({
            type: 'message',
            role: 'developer',
            content: [{ type: 'input_text', text: `[上下文摘要]\n${item.summaryText}` }],
          });
        }
        break;
    }
  }
  return input;
}

/**
 * Primary modern adapter implementing the OpenAI Responses API & Open Responses specification.
 * Supports Item-based semantic streaming, reasoning effort/summary, ZDR `encrypted_content`,
 * and native `/v1/responses/compact`.
 */
export class OpenAIResponsesAdapter implements ProviderAdapter {
  readonly protocol = 'openai-responses' as const;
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
    const base = normalizeBaseUrl(provider.baseUrl, DEFAULT_OPENAI_BASE);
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
        message: 'OpenAI Responses 端点连通正常',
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
    const base = normalizeBaseUrl(provider.baseUrl, DEFAULT_OPENAI_BASE);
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
    const json = (await res.json()) as { data?: Array<{ id?: string }> };
    const nonChatRe = /(embedding|whisper|tts|dall-e|moderation|transcribe|realtime|audio|sora|davinci|babbage)/i;

    return (json.data ?? [])
      .map((entry) => String(entry.id ?? '').trim())
      .filter((id) => id.length > 0 && !nonChatRe.test(id))
      .sort()
      .map((id): ModelDefinition => {
        const isReasoning = /^(o1|o3|o4|gpt-5|gpt-6)/i.test(id) && !/mini-realtime/i.test(id);
        const isMini = /mini|nano/i.test(id);
        const ctx = /^gpt-5|^gpt-6/i.test(id) ? 400_000 : 128_000;
        return {
          id,
          providerId: provider.id,
          protocol: 'openai-responses',
          displayName: id,
          contextWindowTokens: ctx,
          contextLabel: ctx >= 1_000_000 ? `${Math.round(ctx / 1_000_000)}M` : `${Math.round(ctx / 1000)}K`,
          defaultEffort: isReasoning && !isMini ? 'auto' : null,
          supportedEfforts: isReasoning ? ['auto', 'low', 'medium', 'high', 'xhigh'] : [],
          capabilitiesSummary: isReasoning ? '推理 · 工具 · Responses API' : '通用对话 · 工具',
          capabilities: {
            vision: true,
            tools: true,
            reasoning: isReasoning,
            promptCaching: true,
            nativeCompaction: true,
            thinkingStyle: isReasoning ? 'openai_reasoning_effort' : 'none',
          },
          enabled: false,
          source: 'remote',
        };
      });
  }

  async compact(request: ProviderCompactionRequest): Promise<ProviderCompactionResult> {
    const base = normalizeBaseUrl(request.provider.baseUrl, DEFAULT_OPENAI_BASE);
    const res = await fetchWithTimeout(
      this.fetchImpl,
      `${base}/responses/compact`,
      {
        method: 'POST',
        headers: this.buildHeaders(request.provider, request.credentials),
        signal: request.signal,
        body: JSON.stringify({
          model: request.model.id,
          input: buildResponsesInput(request.items),
        }),
      },
      60_000
    );

    if (!res.ok) {
      throw new Error(`Compaction failed (HTTP ${res.status}): ${await res.text()}`);
    }

    const data = (await res.json()) as {
      output?: Array<{ type?: string; encrypted_content?: string; text?: string }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    const compactionItem = data.output?.find((o) => o.type === 'compaction');
    const compactionText = typeof compactionItem?.text === 'string' ? compactionItem.text.trim() : '';
    if (!compactionItem || (!compactionItem.encrypted_content && !compactionText)) {
      throw new Error('OpenAI Responses compact endpoint did not return a valid compaction item');
    }
    return {
      summaryText: compactionText || '已通过 OpenAI Responses 原生压缩接口精简上下文。',
      encryptedContent: compactionItem.encrypted_content,
      tokensBefore: data.usage?.input_tokens ?? 0,
      tokensAfter: data.usage?.output_tokens ?? 0,
    };
  }

  async *stream(request: ProviderStreamRequest): AsyncIterable<RunEvent> {
    const { runId, conversationId, turnId, provider, model, credentials, signal } = request;
    const base = normalizeBaseUrl(provider.baseUrl, DEFAULT_OPENAI_BASE);
    const effort = mapEffortToOpenAI(request.thinkingEffort);

    const allowedToolNames = new Set(
      model.capabilities.tools ? request.tools.map((t) => t.name) : []
    );

    const payload: Record<string, unknown> = {
      model: model.id,
      instructions: request.systemPrompt,
      input: buildResponsesInput(request.items, model.capabilities.vision, allowedToolNames),
      stream: true,
      store: false,
      include: ['reasoning.encrypted_content'],
    };

    if (model.capabilities.reasoning) {
      if (request.thinkingEffort === 'auto') {
        payload.reasoning = { summary: 'auto' };
      } else if (effort && effort !== 'none') {
        payload.reasoning = { effort, summary: 'auto' };
      }
    }

    if (request.tools.length > 0 && model.capabilities.tools) {
      payload.tools = request.tools.map((t) => ({
        type: 'function',
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
      if (request.toolChoice) {
        payload.tool_choice = request.toolChoice;
      }
    }

    const { response: res, cleanup: cleanupConnect } = await fetchWithConnectTimeoutManaged(
      this.fetchImpl,
      `${base}/responses`,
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
        message: formatProviderHttpError('OpenAI Responses 请求失败', res.status, errText),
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

    const itemMap = new Map<
      string,
      { localId: string; startedAt: number; callId?: string; reasoningText?: string }
    >();
    let activeMessageId: string | null = null;
    let activeReasoningId: string | null = null;
    let activeReasoningRemoteId: string | null = null;

    for await (const frame of parseSseStream(res.body, signal, { idleTimeoutMs: 120_000 })) {
      if (frame.data === '[DONE]') break;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(frame.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      const evType = String(ev.type ?? frame.event ?? '');

      if (evType === 'response.output_item.added') {
        const item = (ev.item ?? {}) as Record<string, unknown>;
        const remoteId = String(item.id ?? `${turnId}_${itemMap.size}`);
        const itemType = String(item.type ?? '');
        const now = new Date().toISOString();

        if (itemType === 'reasoning') {
          const localId = `${turnId}_reasoning_${remoteId}`;
          activeReasoningId = localId;
          activeReasoningRemoteId = remoteId;
          itemMap.set(remoteId, { localId, startedAt: Date.now(), reasoningText: '' });
          yield {
            type: 'item.added',
            runId,
            item: {
              id: localId,
              conversationId,
              turnId,
              createdAt: now,
              type: 'reasoning',
              text: '',
              status: 'streaming',
            },
          };
        } else if (itemType === 'message') {
          const localId = `${turnId}_msg_${remoteId}`;
          activeMessageId = localId;
          itemMap.set(remoteId, { localId, startedAt: Date.now() });
          yield {
            type: 'item.added',
            runId,
            item: {
              id: localId,
              conversationId,
              turnId,
              createdAt: now,
              type: 'assistant_message',
              text: '',
              status: 'streaming',
              modelId: model.id,
            },
          };
        } else if (itemType === 'function_call') {
          const localId = `${turnId}_tool_${remoteId}`;
          const callId = String(item.call_id ?? remoteId);
          itemMap.set(remoteId, { localId, startedAt: Date.now(), callId });
          yield {
            type: 'item.added',
            runId,
            item: {
              id: localId,
              conversationId,
              turnId,
              createdAt: now,
              type: 'tool_call',
              callId,
              toolName: String(item.name ?? 'unknown_tool'),
              argumentsJson: String(item.arguments ?? ''),
              status: 'streaming_args',
            },
          };
        }
      } else if (
        evType === 'response.reasoning_summary_text.delta' ||
        evType === 'response.reasoning.delta'
      ) {
        const remoteId = String(ev.item_id ?? '');
        let mapped = remoteId ? itemMap.get(remoteId) : undefined;
        if (!mapped && activeReasoningRemoteId) {
          mapped = itemMap.get(activeReasoningRemoteId);
        }
        const delta = String(ev.delta ?? '');
        if (!delta) continue;
        if (!mapped) {
          const fallbackRemote = remoteId || 'default_reasoning';
          const localId = `${turnId}_reasoning_${fallbackRemote}`;
          mapped = { localId, startedAt: Date.now(), reasoningText: '' };
          itemMap.set(fallbackRemote, mapped);
          activeReasoningId = localId;
          activeReasoningRemoteId = fallbackRemote;
          yield {
            type: 'item.added',
            runId,
            item: {
              id: localId,
              conversationId,
              turnId,
              createdAt: new Date().toISOString(),
              type: 'reasoning',
              text: '',
              status: 'streaming',
            },
          };
        }
        mapped.reasoningText = (mapped.reasoningText ?? '') + delta;
        yield { type: 'reasoning.delta', runId, itemId: mapped.localId, delta };
      } else if (evType === 'response.output_text.delta' || evType === 'response.text.delta') {
        const remoteId = String(ev.item_id ?? '');
        const delta = String(ev.delta ?? '');
        if (!delta) continue;
        let itemId: string | null = itemMap.get(remoteId)?.localId ?? activeMessageId;
        if (!itemId) {
          const fallbackRemote = remoteId || 'default_msg';
          itemId = `${turnId}_msg_${fallbackRemote}`;
          activeMessageId = itemId;
          itemMap.set(fallbackRemote, { localId: itemId, startedAt: Date.now() });
          yield {
            type: 'item.added',
            runId,
            item: {
              id: itemId,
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
        yield { type: 'text.delta', runId, itemId, delta };
      } else if (evType === 'response.function_call_arguments.delta') {
        const remoteId = String(ev.item_id ?? '');
        const mapped = itemMap.get(remoteId);
        const delta = String(ev.delta ?? '');
        if (mapped && delta) {
          yield {
            type: 'tool_call.arguments_delta',
            runId,
            itemId: mapped.localId,
            callId: mapped.callId ?? remoteId,
            delta,
          };
        }
      } else if (evType === 'response.output_item.done') {
        const item = (ev.item ?? {}) as Record<string, unknown>;
        const remoteId = String(item.id ?? '');
        const mapped = itemMap.get(remoteId);
        if (item.type === 'reasoning' && mapped) {
          const encrypted = typeof item.encrypted_content === 'string' ? item.encrypted_content : undefined;
          const summaryFromDone = Array.isArray(item.summary)
            ? (item.summary as Array<{ text?: string } | string>)
                .map((s) => (typeof s === 'string' ? s : String(s?.text ?? '')))
                .filter(Boolean)
                .join('\n')
            : '';
          const preservedText = mapped.reasoningText || summaryFromDone;
          if (encrypted) {
            // Re-emit completed item metadata with opaque encrypted_content AND preserved summary text
            yield {
              type: 'item.added',
              runId,
              item: {
                id: mapped.localId,
                conversationId,
                turnId,
                createdAt: new Date().toISOString(),
                type: 'reasoning',
                text: preservedText,
                status: 'completed',
                durationMs: Date.now() - mapped.startedAt,
                providerOpaque: {
                  protocol: 'openai-responses',
                  kind: 'reasoning_encrypted_content',
                  itemId: remoteId,
                  encryptedContent: encrypted,
                },
              },
            };
          }
          yield {
            type: 'reasoning.completed',
            runId,
            itemId: mapped.localId,
            durationMs: Date.now() - mapped.startedAt,
          };
        }
      } else if (evType === 'response.completed') {
        const resp = (ev.response ?? {}) as Record<string, unknown>;
        const usage = (resp.usage ?? {}) as {
          input_tokens?: number;
          output_tokens?: number;
          input_tokens_details?: { cached_tokens?: number };
        };
        if (usage.input_tokens !== undefined) {
          const cached = usage.input_tokens_details?.cached_tokens ?? 0;
          yield {
            type: 'usage.updated',
            runId,
            usage: {
              modelContextWindow: model.contextWindowTokens,
              systemAndToolsTokens: Math.round(usage.input_tokens * 0.2),
              historyTokens: Math.round(usage.input_tokens * 0.8),
              attachmentsTokens: 0,
              cacheHitRatio: usage.input_tokens > 0 ? cached / usage.input_tokens : 0,
            },
          };
        }
        yield { type: 'run.completed', runId, conversationId, finishReason: 'stop' };
        return;
      } else if (evType === 'response.failed' || evType === 'error') {
        const errObj = (ev.error ?? (ev.response as Record<string, unknown> | undefined)?.error ?? {}) as {
          message?: string;
        };
        yield {
          type: 'run.error',
          runId,
          conversationId,
          code: 'provider_error',
          message: errObj.message ?? 'OpenAI Responses stream error',
          retryable: true,
        };
        return;
      }
    }

    yield { type: 'run.completed', runId, conversationId, finishReason: 'stop' };
    } finally {
      cleanupConnect();
    }
  }
}
