import type { RunEvent } from '../protocol/events.js';
import type { ConversationItem } from '../protocol/items.js';
import type {
  AuthMode,
  ModelDefinition,
  ProviderConfig,
  ProviderProtocol,
  ThinkingEffort,
} from '../protocol/models.js';
import type { LocalToolDefinition } from '../tools/types.js';

export interface ResolvedCredentials {
  mode: AuthMode;
  apiKey?: string;
  accessToken?: string;
  extraHeaders?: Record<string, string>;
}

/**
 * AuthStrategy extension boundary:
 * - MVP implements `api_key` (OS keychain encrypted via Electron safeStorage).
 * - Future official subscriptions (Claude / ChatGPT OAuth) plug in here without changing adapters.
 */
export interface AuthStrategy {
  readonly mode: AuthMode;
  resolve(provider: ProviderConfig): Promise<ResolvedCredentials>;
  refresh?(provider: ProviderConfig): Promise<ResolvedCredentials>;
}

export interface ProviderStreamRequest {
  runId: string;
  conversationId: string;
  turnId: string;
  provider: ProviderConfig;
  model: ModelDefinition;
  credentials: ResolvedCredentials;
  systemPrompt: string;
  items: ConversationItem[];
  tools: LocalToolDefinition[];
  /** Explicit tool choice override (e.g. `'none'` for wrap-up turns with tool history). */
  toolChoice?: 'auto' | 'none';
  thinkingEffort: ThinkingEffort | null;
  signal: AbortSignal;
}

export interface ProviderCompactionRequest {
  provider: ProviderConfig;
  model: ModelDefinition;
  credentials: ResolvedCredentials;
  items: ConversationItem[];
  signal: AbortSignal;
}

export interface ProviderCompactionResult {
  summaryText: string;
  tokensBefore: number;
  tokensAfter: number;
  encryptedContent?: string;
}

export interface ProviderConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  discoveredModelCount?: number;
}

/**
 * Unified interface implemented by:
 * - OpenAIResponsesAdapter (`openai-responses` + Open Responses spec)
 * - AnthropicMessagesAdapter (`anthropic-messages` + adaptive thinking & output_config.effort)
 * - GoogleGeminiAdapter (`google-gemini` + thinkingConfig.thinkingLevel)
 * - OpenAIChatCompatAdapter (`openai-chat-compat` + DeepSeek reasoning_content echo)
 * - FixtureProviderAdapter (`fixture` for zero-key UI dev & CI regression tests)
 */
export interface ProviderAdapter {
  readonly protocol: ProviderProtocol;
  stream(request: ProviderStreamRequest): AsyncIterable<RunEvent>;
  testConnection(
    provider: ProviderConfig,
    credentials: ResolvedCredentials
  ): Promise<ProviderConnectionTestResult>;
  listModels?(
    provider: ProviderConfig,
    credentials: ResolvedCredentials
  ): Promise<ModelDefinition[]>;
  compact?(request: ProviderCompactionRequest): Promise<ProviderCompactionResult>;
}

/**
 * Strips provider-specific opaque reasoning/signature metadata when continuing a thread
 * on a different protocol, while preserving opaque payloads for same-protocol continuations.
 */
export function sanitizeItemsForProtocol(
  items: readonly ConversationItem[],
  targetProtocol: ProviderProtocol
): ConversationItem[] {
  return items.map((item) => {
    if (!item.providerOpaque || item.providerOpaque.protocol === targetProtocol) {
      return item;
    }
    const { providerOpaque: _dropped, ...rest } = item;
    return rest;
  });
}

/**
 * Formats HTTP error responses from provider APIs into concise, readable messages
 * instead of dumping truncated raw JSON payloads.
 */
export function formatProviderHttpError(prefix: string, status: number, rawBody: string): string {
  const trimmed = rawBody.trim();
  if (!trimmed) {
    return `${prefix} (HTTP ${status})`;
  }
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: string; status?: string; type?: string; code?: string | number } | string;
      message?: string;
      detail?: string;
    };
    const errObj = typeof parsed.error === 'object' && parsed.error !== null ? parsed.error : undefined;
    const msg =
      (typeof parsed.error === 'string' ? parsed.error : errObj?.message) ??
      parsed.message ??
      parsed.detail;
    const code = errObj?.status ?? errObj?.type;
    if (msg && msg.trim()) {
      const tag = code && String(code) !== String(status) ? `HTTP ${status} · ${code}` : `HTTP ${status}`;
      return `${prefix} (${tag}): ${msg.trim()}`;
    }
  } catch {
    // Not JSON — fall through to clean plain-text formatting.
  }
  const compact = trimmed.replace(/\s+/g, ' ');
  return `${prefix} (HTTP ${status}): ${compact.length > 800 ? `${compact.slice(0, 800)}…` : compact}`;
}
