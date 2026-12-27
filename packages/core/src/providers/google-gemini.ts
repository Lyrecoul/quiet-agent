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

const DEFAULT_GEMINI_BASE = 'https://generativelanguage.googleapis.com';

function mapEffortToGeminiLevel(effort: ThinkingEffort | null): string | undefined {
  switch (effort) {
    case 'none':
      return 'MINIMAL';
    case 'low':
      return 'LOW';
    case 'medium':
      return 'MEDIUM';
    case 'high':
      return 'HIGH';
    case 'xhigh':
      return 'XHIGH';
    default:
      return undefined;
  }
}

function mapEffortToGeminiBudget(effort: ThinkingEffort | null): number {
  switch (effort) {
    case 'auto':
      return -1;
    case 'none':
      return 0;
    case 'low':
      return 2048;
    case 'medium':
      return 8192;
    case 'high':
      return 16384;
    case 'xhigh':
      return 24576;
    default:
      return 0;
  }
}

export function buildGeminiContents(
  items: readonly ConversationItem[],
  supportsVision = true,
  allowedToolNames?: ReadonlySet<string>
): Array<{ role: 'user' | 'model'; parts: unknown[] }> {
  const sanitized = sanitizeItemsForProtocol(items, 'google-gemini', allowedToolNames);
  const contents: Array<{ role: 'user' | 'model'; parts: unknown[] }> = [];

  const pushPart = (role: 'user' | 'model', part: unknown) => {
    const last = contents[contents.length - 1];
    if (last && last.role === role) {
      last.parts.push(part);
    } else {
      contents.push({ role, parts: [part] });
    }
  };

  for (const item of sanitized) {
    switch (item.type) {
      case 'user_message': {
        const combinedText = buildUserMessageTextWithAttachments(item, supportsVision);
        const images = supportsVision ? getAttachmentImages(item.attachments) : [];
        if (combinedText) {
          pushPart('user', { text: combinedText });
        }
        for (const img of images) {
          const parsed = parseImageDataUrl(img.dataUrl);
          if (parsed) {
            pushPart('user', {
              inlineData: {
                mimeType: parsed.mimeType,
                data: parsed.base64,
              },
            });
          }
        }
        break;
      }
      case 'assistant_message':
        if (item.text) pushPart('model', { text: item.text });
        break;
      case 'tool_call': {
        let parsedArgs: unknown = {};
        try {
          parsedArgs = item.argumentsJson ? JSON.parse(item.argumentsJson) : {};
        } catch {
          parsedArgs = {};
        }
        const part: Record<string, unknown> = {
          functionCall: {
            id: item.callId,
            name: item.toolName,
            args: parsedArgs,
          },
        };
        if (item.providerOpaque?.protocol === 'google-gemini') {
          part.thoughtSignature = item.providerOpaque.signature;
        }
        pushPart('model', part);
        break;
      }
      case 'tool_result': {
        pushPart('user', {
          functionResponse: {
            id: item.callId,
            name: item.toolName,
            response: item.isError ? { error: item.outputText } : { output: item.outputText },
          },
        });
        const toolImages = supportsVision ? item.images ?? [] : [];
        for (const img of toolImages) {
          const parsed = parseImageDataUrl(img.dataUrl);
          if (parsed) {
            pushPart('user', {
              inlineData: {
                mimeType: parsed.mimeType,
                data: parsed.base64,
              },
            });
          }
        }
        break;
      }
      case 'compaction':
        if (item.summaryText) pushPart('user', { text: `[上下文摘要]\n${item.summaryText}` });
        break;
      default:
        break;
    }
  }

  return contents;
}

/**
 * Google Gemini API adapter (`streamGenerateContent?alt=sse`) supporting:
 * - `thinkingConfig.thinkingLevel` (`MINIMAL`..`XHIGH`) + `includeThoughts: true`
 * - Legacy `thinkingBudget` fallback for Gemini 2.5 models
 * - `thoughtSignature` preservation across multi-turn function calling
 */
export class GoogleGeminiAdapter implements ProviderAdapter {
  readonly protocol = 'google-gemini' as const;
  private readonly fetchImpl: FetchLike;

  constructor(fetchImpl: FetchLike = fetch) {
    this.fetchImpl = fetchImpl;
  }

  private buildHeaders(provider: ProviderConfig, credentials: ResolvedCredentials): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...provider.customHeaders,
      ...credentials.extraHeaders,
    };
    if (credentials.apiKey) {
      headers['x-goog-api-key'] = credentials.apiKey;
    } else if (credentials.accessToken) {
      headers.Authorization = `Bearer ${credentials.accessToken}`;
    }
    return headers;
  }

  async testConnection(
    provider: ProviderConfig,
    credentials: ResolvedCredentials
  ): Promise<ProviderConnectionTestResult> {
    const base = normalizeBaseUrl(provider.baseUrl, DEFAULT_GEMINI_BASE);
    const start = Date.now();
    try {
      const res = await fetchWithTimeout(
        this.fetchImpl,
        `${base}/v1beta/models`,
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
      const json = (await res.json()) as { models?: unknown[] };
      return {
        ok: true,
        latencyMs,
        message: 'Google Gemini API 端点连通正常',
        discoveredModelCount: Array.isArray(json.models) ? json.models.length : undefined,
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
    const base = normalizeBaseUrl(provider.baseUrl, DEFAULT_GEMINI_BASE);
    const res = await fetchWithTimeout(
      this.fetchImpl,
      `${base}/v1beta/models?pageSize=100`,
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
      models?: Array<{
        name?: string;
        displayName?: string;
        inputTokenLimit?: number;
        supportedGenerationMethods?: string[];
      }>;
    };

    return (json.models ?? [])
      .filter((m) => (m.supportedGenerationMethods ?? []).includes('generateContent'))
      .map((m): ModelDefinition => {
        const id = String(m.name ?? '').replace(/^models\//, '');
        const ctx = m.inputTokenLimit ?? 1_000_000;
        const ctxLabel = ctx >= 1_000_000 ? `${Math.round(ctx / 1_000_000)}M` : `${Math.round(ctx / 1000)}K`;
        const isBudget = /gemini-2\.5/i.test(id);
        const reasoning = /gemini-(2\.5|3|4)|thinking/i.test(id);
        return {
          id,
          providerId: provider.id,
          protocol: 'google-gemini',
          displayName: m.displayName?.trim() || id,
          contextWindowTokens: ctx,
          contextLabel: ctxLabel,
          defaultEffort: reasoning ? 'auto' : null,
          supportedEfforts: reasoning ? ['auto', 'none', 'low', 'medium', 'high', 'xhigh'] : [],
          capabilitiesSummary: reasoning ? '视觉 · 思考 · 工具调用' : '视觉 · 工具调用',
          capabilities: {
            vision: true,
            tools: true,
            reasoning,
            promptCaching: true,
            thinkingStyle: !reasoning
              ? 'none'
              : isBudget
                ? 'gemini_thinking_budget'
                : 'gemini_thinking_level',
          },
          enabled: false,
          source: 'remote',
        };
      });
  }

  async *stream(request: ProviderStreamRequest): AsyncIterable<RunEvent> {
    const { runId, conversationId, turnId, provider, model, credentials, signal } = request;
    const base = normalizeBaseUrl(provider.baseUrl, DEFAULT_GEMINI_BASE);

    const generationConfig: Record<string, unknown> = {};
    if (model.capabilities.reasoning && request.thinkingEffort) {
      if (model.capabilities.thinkingStyle === 'gemini_thinking_budget') {
        generationConfig.thinkingConfig = {
          thinkingBudget: mapEffortToGeminiBudget(request.thinkingEffort),
          includeThoughts: request.thinkingEffort !== 'none',
        };
      } else if (request.thinkingEffort === 'auto') {
        generationConfig.thinkingConfig = {
          includeThoughts: true,
        };
      } else {
        const level = mapEffortToGeminiLevel(request.thinkingEffort);
        if (level) {
          generationConfig.thinkingConfig = {
            thinkingLevel: level,
            includeThoughts: request.thinkingEffort !== 'none',
          };
        }
      }
    }

    const allowedToolNames = new Set(
      model.capabilities.tools ? request.tools.map((t) => t.name) : []
    );

    const body: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: request.systemPrompt }] },
      contents: buildGeminiContents(request.items, model.capabilities.vision, allowedToolNames),
      generationConfig,
    };

    if (request.tools.length > 0 && model.capabilities.tools) {
      body.tools = [
        {
          functionDeclarations: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ];
      if (request.toolChoice === 'none') {
        body.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
      }
    }

    const url = `${base}/v1beta/models/${encodeURIComponent(model.id)}:streamGenerateContent?alt=sse`;
    const { response: res, cleanup: cleanupConnect } = await fetchWithConnectTimeoutManaged(
      this.fetchImpl,
      url,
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
        code: res.status === 401 || res.status === 403 ? 'auth_failed' : res.status === 429 ? 'rate_limited' : 'provider_error',
        message: formatProviderHttpError('Google Gemini 请求失败', res.status, errText),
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
    let reasoningStartedAt = 0;
    let reasoningCounter = 0;
    let messageId: string | null = null;
    let toolCounter = 0;
    let latestUsage: { promptTokenCount?: number; cachedContentTokenCount?: number } | undefined;

    for await (const frame of parseSseStream(res.body, signal, { idleTimeoutMs: 120_000 })) {
      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(frame.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      const candidates = (chunk.candidates ?? []) as Array<{
        content?: {
          parts?: Array<{
            thought?: boolean;
            text?: string;
            thoughtSignature?: string;
            functionCall?: { id?: string; name?: string; args?: Record<string, unknown> };
          }>;
        };
      }>;

      const parts = candidates[0]?.content?.parts ?? [];
      for (const part of parts) {
        if (part.thought && part.text) {
          if (!reasoningId) {
            reasoningId = `${turnId}_gemini_thought_${++reasoningCounter}`;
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
          yield { type: 'reasoning.delta', runId, itemId: reasoningId, delta: part.text };
        } else if (part.functionCall) {
          if (reasoningId) {
            yield {
              type: 'reasoning.completed',
              runId,
              itemId: reasoningId,
              durationMs: Date.now() - reasoningStartedAt,
            };
            reasoningId = null;
          }
          const callId = part.functionCall.id ?? `${turnId}_fc_${++toolCounter}`;
          const localId = `${turnId}_tool_${callId}`;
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
              toolName: part.functionCall.name ?? 'unknown_tool',
              argumentsJson: JSON.stringify(part.functionCall.args ?? {}),
              status: 'streaming_args',
              providerOpaque: part.thoughtSignature
                ? {
                    protocol: 'google-gemini',
                    kind: 'thought_signature',
                    signature: part.thoughtSignature,
                  }
                : undefined,
            },
          };
        } else if (part.text) {
          if (reasoningId) {
            yield {
              type: 'reasoning.completed',
              runId,
              itemId: reasoningId,
              durationMs: Date.now() - reasoningStartedAt,
            };
            reasoningId = null;
          }
          if (!messageId) {
            messageId = `${turnId}_gemini_msg`;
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
          yield { type: 'text.delta', runId, itemId: messageId, delta: part.text };
        }
      }

      const usage = chunk.usageMetadata as
        | { promptTokenCount?: number; cachedContentTokenCount?: number }
        | undefined;
      if (usage?.promptTokenCount) {
        latestUsage = usage;
      }
    }

    if (reasoningId) {
      yield {
        type: 'reasoning.completed',
        runId,
        itemId: reasoningId,
        durationMs: Date.now() - reasoningStartedAt,
      };
    }

    if (latestUsage?.promptTokenCount) {
      yield {
        type: 'usage.updated',
        runId,
        usage: {
          modelContextWindow: model.contextWindowTokens,
          systemAndToolsTokens: Math.round(latestUsage.promptTokenCount * 0.2),
          historyTokens: Math.round(latestUsage.promptTokenCount * 0.8),
          attachmentsTokens: 0,
          cacheHitRatio: (latestUsage.cachedContentTokenCount ?? 0) / latestUsage.promptTokenCount,
        },
      };
    }

    yield { type: 'run.completed', runId, conversationId, finishReason: 'stop' };
    } finally {
      cleanupConnect();
    }
  }
}
