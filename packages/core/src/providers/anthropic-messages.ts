import type { RunEvent } from '../protocol/events.js';
import type { ConversationItem } from '../protocol/items.js';
import type { ModelDefinition, ProviderConfig, ThinkingEffort } from '../protocol/models.js';
import {
  formatProviderHttpError,
  sanitizeItemsForProtocol,
  type ProviderAdapter,
  type ProviderConnectionTestResult,
  type ProviderStreamRequest,
  type ResolvedCredentials,
} from './adapter.js';
import { normalizeBaseUrl, parseSseStream } from './sse.js';
import {
  buildUserMessageTextWithAttachments,
  getAttachmentImages,
  parseImageDataUrl,
} from './attachments.js';
import type { FetchLike } from './openai-responses.js';
import { fetchWithConnectTimeoutManaged, fetchWithTimeout, formatFriendlyNetworkError } from '../shared/http.js';

const DEFAULT_ANTHROPIC_BASE = 'https://api.anthropic.com';
const ANTHROPIC_VERSION = '2023-06-01';

function mapEffortToAnthropic(effort: ThinkingEffort | null): string | undefined {
  if (!effort || effort === 'none' || effort === 'auto') return undefined;
  if (effort === 'xhigh') return 'max';
  return effort; // low | medium | high
}

function mapEffortToBudgetTokens(effort: ThinkingEffort | null): number {
  switch (effort) {
    case 'auto':
      return 4096;
    case 'low':
      return 2048;
    case 'medium':
      return 6144;
    case 'high':
      return 12288;
    case 'xhigh':
      return 24576;
    default:
      return 0;
  }
}

/**
 * Serializes ConversationItem[] to Anthropic Messages API format.
 * Preserves thinking blocks + cryptographic `signature` verbatim during multi-turn tool loops.
 */
export function buildAnthropicMessages(
  items: readonly ConversationItem[],
  supportsVision = true,
  allowedToolNames?: ReadonlySet<string>
): Array<{ role: 'user' | 'assistant'; content: unknown[] }> {
  const sanitized = sanitizeItemsForProtocol(items, 'anthropic-messages', allowedToolNames);
  const messages: Array<{ role: 'user' | 'assistant'; content: unknown[] }> = [];

  const pushBlock = (role: 'user' | 'assistant', block: unknown) => {
    const last = messages[messages.length - 1];
    if (last && last.role === role) {
      last.content.push(block);
    } else {
      messages.push({ role, content: [block] });
    }
  };

  for (const item of sanitized) {
    switch (item.type) {
      case 'user_message': {
        const combinedText = buildUserMessageTextWithAttachments(item, supportsVision);
        const images = supportsVision ? getAttachmentImages(item.attachments) : [];
        for (const img of images) {
          const parsed = parseImageDataUrl(img.dataUrl);
          if (parsed) {
            pushBlock('user', {
              type: 'image',
              source: {
                type: 'base64',
                media_type: parsed.mimeType,
                data: parsed.base64,
              },
            });
          }
        }
        if (combinedText) {
          pushBlock('user', { type: 'text', text: combinedText });
        }
        break;
      }
      case 'reasoning':
        if (item.providerOpaque?.protocol === 'anthropic-messages') {
          if (item.providerOpaque.redactedData) {
            pushBlock('assistant', {
              type: 'redacted_thinking',
              data: item.providerOpaque.redactedData,
            });
          } else {
            pushBlock('assistant', {
              type: 'thinking',
              thinking: item.text,
              signature: item.providerOpaque.signature,
            });
          }
        }
        break;
      case 'assistant_message':
        if (item.text) {
          pushBlock('assistant', { type: 'text', text: item.text });
        }
        break;
      case 'tool_call': {
        let parsedInput: unknown = {};
        try {
          parsedInput = item.argumentsJson ? JSON.parse(item.argumentsJson) : {};
        } catch {
          parsedInput = {};
        }
        pushBlock('assistant', {
          type: 'tool_use',
          id: item.callId,
          name: item.toolName,
          input: parsedInput,
        });
        break;
      }
      case 'tool_result': {
        const toolImages = supportsVision ? item.images ?? [] : [];
        if (toolImages.length > 0) {
          const blocks: unknown[] = [{ type: 'text', text: item.outputText }];
          for (const img of toolImages) {
            const parsed = parseImageDataUrl(img.dataUrl);
            if (parsed) {
              blocks.push({
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: parsed.mimeType,
                  data: parsed.base64,
                },
              });
            }
          }
          pushBlock('user', {
            type: 'tool_result',
            tool_use_id: item.callId,
            content: blocks,
            is_error: item.isError,
          });
        } else {
          pushBlock('user', {
            type: 'tool_result',
            tool_use_id: item.callId,
            content: item.outputText,
            is_error: item.isError,
          });
        }
        break;
      }
      case 'compaction':
        if (item.summaryText) {
          pushBlock('user', { type: 'text', text: `[上下文摘要]\n${item.summaryText}` });
        }
        break;
    }
  }

  return messages;
}

/**
 * Anthropic Messages API adapter supporting:
 * - Adaptive Thinking (`thinking: { type: "adaptive" }` + top-level `output_config: { effort }`)
 * - Legacy `budget_tokens` fallback for older Claude models
 * - Cryptographic thinking `signature` preservation for interleaved tool loops
 */
export class AnthropicMessagesAdapter implements ProviderAdapter {
  readonly protocol = 'anthropic-messages' as const;
  private readonly fetchImpl: FetchLike;

  constructor(fetchImpl: FetchLike = fetch) {
    this.fetchImpl = fetchImpl;
  }

  private buildHeaders(provider: ProviderConfig, credentials: ResolvedCredentials): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'anthropic-version': ANTHROPIC_VERSION,
      ...provider.customHeaders,
      ...credentials.extraHeaders,
    };
    if (credentials.apiKey) {
      headers['x-api-key'] = credentials.apiKey;
    } else if (credentials.accessToken) {
      headers.Authorization = `Bearer ${credentials.accessToken}`;
    }
    return headers;
  }

  async testConnection(
    provider: ProviderConfig,
    credentials: ResolvedCredentials
  ): Promise<ProviderConnectionTestResult> {
    const base = normalizeBaseUrl(provider.baseUrl, DEFAULT_ANTHROPIC_BASE);
    const start = Date.now();
    try {
      const res = await fetchWithTimeout(
        this.fetchImpl,
        `${base}/v1/models`,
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
        message: 'Anthropic Messages 端点连通正常',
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
    const base = normalizeBaseUrl(provider.baseUrl, DEFAULT_ANTHROPIC_BASE);
    const res = await fetchWithTimeout(
      this.fetchImpl,
      `${base}/v1/models`,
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
      data?: Array<{ id?: string; display_name?: string }>;
    };
    return (json.data ?? [])
      .filter((m) => Boolean(m.id))
      .map((m): ModelDefinition => {
        const id = String(m.id);
        const isLegacyBudget = /claude-3-7|claude-sonnet-4-0|claude-opus-4-0/i.test(id);
        const isHaiku = /haiku/i.test(id);
        const reasoning = !isHaiku || /4-5|4-6|5-/i.test(id);
        return {
          id,
          providerId: provider.id,
          protocol: 'anthropic-messages',
          displayName: m.display_name?.trim() || id,
          contextWindowTokens: 200_000,
          contextLabel: '200K',
          defaultEffort: reasoning ? 'auto' : null,
          supportedEfforts: reasoning ? ['auto', 'none', 'low', 'medium', 'high', 'xhigh'] : [],
          capabilitiesSummary: reasoning ? '视觉 · 工具 · 自适应思考' : '快速对话 · 工具',
          capabilities: {
            vision: true,
            tools: true,
            reasoning,
            promptCaching: true,
            thinkingStyle: !reasoning
              ? 'none'
              : isLegacyBudget
                ? 'anthropic_budget_tokens'
                : 'anthropic_adaptive_effort',
          },
          enabled: false,
          source: 'remote',
        };
      });
  }

  async *stream(request: ProviderStreamRequest): AsyncIterable<RunEvent> {
    const { runId, conversationId, turnId, provider, model, credentials, signal } = request;
    const base = normalizeBaseUrl(provider.baseUrl, DEFAULT_ANTHROPIC_BASE);

    const allowedToolNames = new Set(
      model.capabilities.tools ? request.tools.map((t) => t.name) : []
    );

    let maxTokens = 16384;
    const body: Record<string, unknown> = {
      model: model.id,
      max_tokens: maxTokens,
      system: request.systemPrompt,
      messages: buildAnthropicMessages(request.items, model.capabilities.vision, allowedToolNames),
      stream: true,
    };

    if (model.capabilities.reasoning && request.thinkingEffort && request.thinkingEffort !== 'none') {
      if (model.capabilities.thinkingStyle === 'anthropic_budget_tokens') {
        const rawBudget = mapEffortToBudgetTokens(request.thinkingEffort);
        if (rawBudget > 0) {
          const modelLimit = 64_000;
          maxTokens = Math.min(modelLimit, Math.max(16384, rawBudget + 4096));
          const clampedBudget = Math.min(rawBudget, Math.max(1024, maxTokens - 1024));
          body.max_tokens = maxTokens;
          body.thinking = { type: 'enabled', budget_tokens: clampedBudget };
        }
      } else {
        // Latest Claude spec: adaptive thinking + root-level output_config.effort
        body.thinking = { type: 'adaptive' };
        const effort = mapEffortToAnthropic(request.thinkingEffort);
        if (effort) {
          body.output_config = { effort };
        }
      }
    }

    if (request.tools.length > 0 && model.capabilities.tools) {
      body.tools = request.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
      if (request.toolChoice === 'none') {
        body.tool_choice = { type: 'none' };
      }
    }

    const { response: res, cleanup: cleanupConnect } = await fetchWithConnectTimeoutManaged(
      this.fetchImpl,
      `${base}/v1/messages`,
      {
        method: 'POST',
        headers: this.buildHeaders(provider, credentials),
        signal,
        body: JSON.stringify(body),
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
        message: formatProviderHttpError('Anthropic Messages 请求失败', res.status, errText),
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

    const blocks = new Map<
      number,
      {
        kind: 'thinking' | 'text' | 'tool_use';
        localId: string;
        callId?: string;
        startedAt: number;
        thinkingText: string;
        signature: string;
      }
    >();

    let inputTokens = 0;
    let cacheReadTokens = 0;

    for await (const frame of parseSseStream(res.body, signal, { idleTimeoutMs: 120_000 })) {
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(frame.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      const evType = String(ev.type ?? frame.event ?? '');

      if (evType === 'message_start') {
        const msg = (ev.message ?? {}) as {
          usage?: { input_tokens?: number; cache_read_input_tokens?: number };
        };
        inputTokens = msg.usage?.input_tokens ?? 0;
        cacheReadTokens = msg.usage?.cache_read_input_tokens ?? 0;
      } else if (evType === 'content_block_start') {
        const index = Number(ev.index ?? 0);
        const cb = (ev.content_block ?? {}) as Record<string, unknown>;
        const cbType = String(cb.type ?? '');
        const now = new Date().toISOString();

        if (cbType === 'thinking') {
          const localId = `${turnId}_thinking_${index}`;
          blocks.set(index, {
            kind: 'thinking',
            localId,
            startedAt: Date.now(),
            thinkingText: '',
            signature: '',
          });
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
        } else if (cbType === 'redacted_thinking') {
          const localId = `${turnId}_redacted_thinking_${index}`;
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
              status: 'completed',
              providerOpaque: {
                protocol: 'anthropic-messages',
                kind: 'thinking_signature',
                signature: '',
                redactedData: String(cb.data ?? ''),
              },
            },
          };
        } else if (cbType === 'text') {
          const localId = `${turnId}_text_${index}`;
          blocks.set(index, {
            kind: 'text',
            localId,
            startedAt: Date.now(),
            thinkingText: '',
            signature: '',
          });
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
        } else if (cbType === 'tool_use') {
          const localId = `${turnId}_tool_${index}`;
          const callId = String(cb.id ?? localId);
          blocks.set(index, {
            kind: 'tool_use',
            localId,
            callId,
            startedAt: Date.now(),
            thinkingText: '',
            signature: '',
          });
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
              toolName: String(cb.name ?? 'unknown_tool'),
              argumentsJson: '',
              status: 'streaming_args',
            },
          };
        }
      } else if (evType === 'content_block_delta') {
        const index = Number(ev.index ?? 0);
        const state = blocks.get(index);
        const delta = (ev.delta ?? {}) as Record<string, unknown>;
        const deltaType = String(delta.type ?? '');
        if (!state) continue;

        if (deltaType === 'thinking_delta') {
          const chunk = String(delta.thinking ?? '');
          if (chunk) {
            state.thinkingText += chunk;
            yield { type: 'reasoning.delta', runId, itemId: state.localId, delta: chunk };
          }
        } else if (deltaType === 'signature_delta') {
          state.signature += String(delta.signature ?? '');
        } else if (deltaType === 'text_delta') {
          const chunk = String(delta.text ?? '');
          if (chunk) {
            yield { type: 'text.delta', runId, itemId: state.localId, delta: chunk };
          }
        } else if (deltaType === 'input_json_delta') {
          const chunk = String(delta.partial_json ?? '');
          if (chunk && state.callId) {
            yield {
              type: 'tool_call.arguments_delta',
              runId,
              itemId: state.localId,
              callId: state.callId,
              delta: chunk,
            };
          }
        }
      } else if (evType === 'content_block_stop') {
        const index = Number(ev.index ?? 0);
        const state = blocks.get(index);
        if (state?.kind === 'thinking') {
          const durationMs = Date.now() - state.startedAt;
          if (state.signature) {
            yield {
              type: 'item.added',
              runId,
              item: {
                id: state.localId,
                conversationId,
                turnId,
                createdAt: new Date().toISOString(),
                type: 'reasoning',
                text: state.thinkingText,
                status: 'completed',
                durationMs,
                providerOpaque: {
                  protocol: 'anthropic-messages',
                  kind: 'thinking_signature',
                  signature: state.signature,
                },
              },
            };
          }
          yield { type: 'reasoning.completed', runId, itemId: state.localId, durationMs };
        }
      } else if (evType === 'message_delta') {
        const totalIn = inputTokens + cacheReadTokens;
        if (totalIn > 0) {
          yield {
            type: 'usage.updated',
            runId,
            usage: {
              modelContextWindow: model.contextWindowTokens,
              systemAndToolsTokens: Math.round(totalIn * 0.2),
              historyTokens: Math.round(totalIn * 0.8),
              attachmentsTokens: 0,
              cacheHitRatio: cacheReadTokens / totalIn,
            },
          };
        }
      } else if (evType === 'error') {
        const errObj = (ev.error ?? {}) as { message?: string };
        yield {
          type: 'run.error',
          runId,
          conversationId,
          code: 'provider_error',
          message: errObj.message ?? 'Anthropic stream error',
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
