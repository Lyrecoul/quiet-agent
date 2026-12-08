import type { RunEvent } from '../protocol/events.js';
import type {
  ConversationItem,
  ToolCallItem,
  ToolExecutionStatus,
  ToolResultItem,
} from '../protocol/items.js';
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

export const DEFAULT_INTERRUPTED_TOOL_REASON =
  '工具调用已被中断，未完成执行。';

export function isNonTerminalToolStatus(status: ToolExecutionStatus): boolean {
  return status === 'streaming_args' || status === 'awaiting_approval' || status === 'running';
}

function normalizeOutboundToolArgumentsJson(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '{}';
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return trimmed;
    }
  } catch {
    // Truncated JSON from mid-stream interruption
  }
  return '{}';
}

export interface RepairInterruptedHistoryOptions {
  /** Error message injected into synthetic `tool_result` items for dangling `tool_call`s. */
  reason?: string;
  /** Terminal status applied to unfinished `tool_call` items (default: `'cancelled'`). */
  status?: 'cancelled' | 'failed';
  /** When true (outbound API sanitization), also normalizes truncated JSON args and drops orphan tool_results. */
  forProtocol?: boolean;
}

export interface RepairInterruptedHistoryResult {
  items: ConversationItem[];
  changed: boolean;
  repairedCallIds: string[];
}

/**
 * Self-heals interrupted or crash-truncated conversation histories so:
 * 1. Non-terminal `tool_call` / `reasoning` / `assistant_message` items transition cleanly to terminal states.
 * 2. Every dangling `tool_call` missing a `tool_result` receives a paired synthetic error `tool_result`
 *    immediately before any subsequent turn/message boundary (preventing HTTP 400 on OpenAI, Anthropic,
 *    Gemini, and DeepSeek/Chat-Compat APIs).
 */
export function repairInterruptedHistory(
  items: readonly ConversationItem[],
  options?: RepairInterruptedHistoryOptions
): RepairInterruptedHistoryResult {
  const reason = options?.reason ?? DEFAULT_INTERRUPTED_TOOL_REASON;
  const terminalToolStatus = options?.status ?? 'cancelled';
  const forProtocol = Boolean(options?.forProtocol);

  const out: ConversationItem[] = [];
  const repairedCallIds: string[] = [];
  let changed = false;

  // Track currently open tool_call batch waiting for matching tool_result items
  let openCalls: ToolCallItem[] = [];
  let openCallIds = new Set<string>();
  let resolvedInBatch = new Set<string>();

  const flushOpenToolBatch = () => {
    if (openCalls.length === 0) return;
    for (const tc of openCalls) {
      if (resolvedInBatch.has(tc.callId)) continue;
      // Mark the persisted tool_call in `out` as terminal if it was still non-terminal
      for (let i = out.length - 1; i >= 0; i--) {
        const cur = out[i];
        if (cur?.type === 'tool_call' && cur.callId === tc.callId) {
          if (isNonTerminalToolStatus(cur.status)) {
            const nextLabel = cur.summaryLabel
              ? cur.summaryLabel.replace(/^正在执行\s*/, '已中断 ')
              : `已中断 ${cur.toolName}`;
            out[i] = {
              ...cur,
              status: terminalToolStatus,
              summaryLabel: nextLabel,
            };
          }
          break;
        }
      }
      const syntheticResult: ToolResultItem = {
        id: `${tc.turnId}_res_${tc.callId}_interrupted`,
        conversationId: tc.conversationId,
        turnId: tc.turnId,
        createdAt: tc.createdAt,
        type: 'tool_result',
        callId: tc.callId,
        toolName: tc.toolName,
        outputText: reason,
        isError: true,
      };
      out.push(syntheticResult);
      repairedCallIds.push(tc.callId);
      changed = true;
    }
    openCalls = [];
    openCallIds = new Set<string>();
    resolvedInBatch = new Set<string>();
  };

  // Pre-check whether a given callId has a matching tool_result before the next user/compaction boundary
  const hasUpcomingResultBeforeBoundary = (startIndex: number, callIds: Iterable<string>): boolean => {
    const wanted = new Set(callIds);
    if (wanted.size === 0) return false;
    for (let j = startIndex; j < items.length; j++) {
      const ahead = items[j]!;
      if (ahead.type === 'user_message' || ahead.type === 'compaction') {
        return false;
      }
      if (ahead.type === 'tool_result' && wanted.has(ahead.callId)) {
        return true;
      }
    }
    return false;
  };

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx]!;
    if (item.type === 'tool_call') {
      if (forProtocol && (!item.callId?.trim() || !item.toolName?.trim())) {
        changed = true;
        continue;
      }
      // If we already saw tool_results for an earlier batch and now a NEW tool_call arrives,
      // close any dangling calls from the previous batch first.
      if (resolvedInBatch.size > 0 && !openCallIds.has(item.callId)) {
        flushOpenToolBatch();
      }
      let nextCall: ToolCallItem = item;
      if (forProtocol) {
        const safeArgs = normalizeOutboundToolArgumentsJson(item.argumentsJson);
        if (safeArgs !== item.argumentsJson) {
          nextCall = { ...nextCall, argumentsJson: safeArgs };
          changed = true;
        }
      }
      if (!openCallIds.has(nextCall.callId)) {
        openCalls.push(nextCall);
        openCallIds.add(nextCall.callId);
      }
      out.push(nextCall);
      continue;
    }

    if (item.type === 'tool_result') {
      if (openCallIds.has(item.callId)) {
        resolvedInBatch.add(item.callId);
        // If the paired tool_call was left non-terminal despite having a result, finalize its status
        for (let i = out.length - 1; i >= 0; i--) {
          const cur = out[i];
          if (cur?.type === 'tool_call' && cur.callId === item.callId) {
            if (isNonTerminalToolStatus(cur.status)) {
              out[i] = {
                ...cur,
                status: item.isError ? 'failed' : 'completed',
              };
              changed = true;
            }
            break;
          }
        }
        out.push(item);
      } else if (forProtocol) {
        // Drop orphan tool_result with no preceding matching tool_call on outbound API requests
        changed = true;
      } else {
        out.push(item);
      }
      continue;
    }

    // Flush open tool batch at hard boundaries (user_message / compaction), or when an assistant/reasoning
    // item starts a new step after tool_results have already appeared or no matching tool_result follows.
    if (openCalls.length > 0) {
      const isHardBoundary = item.type === 'user_message' || item.type === 'compaction';
      const unresolvedIds = openCalls
        .filter((tc) => !resolvedInBatch.has(tc.callId))
        .map((tc) => tc.callId);
      if (
        isHardBoundary ||
        resolvedInBatch.size > 0 ||
        !hasUpcomingResultBeforeBoundary(idx + 1, unresolvedIds)
      ) {
        flushOpenToolBatch();
      }
    }

    if (item.type === 'reasoning' && item.status === 'streaming') {
      out.push({ ...item, status: 'completed' });
      changed = true;
      continue;
    }

    if (item.type === 'assistant_message' && item.status === 'streaming') {
      out.push({
        ...item,
        status: terminalToolStatus === 'failed' ? 'error' : 'aborted',
      });
      changed = true;
      continue;
    }

    out.push(item);
  }

  flushOpenToolBatch();

  return { items: changed ? out : [...items], changed, repairedCallIds };
}

/**
 * Repairs any dangling tool calls / truncated tool arguments and strips provider-specific opaque
 * reasoning/signature metadata when continuing a thread on a different protocol, while preserving
 * opaque payloads for same-protocol continuations.
 */
export function sanitizeItemsForProtocol(
  items: readonly ConversationItem[],
  targetProtocol: ProviderProtocol
): ConversationItem[] {
  const repaired = repairInterruptedHistory(items, { forProtocol: true }).items;
  return repaired.map((item) => {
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
