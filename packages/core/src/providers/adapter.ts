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
  return (
    status === 'streaming_args' ||
    status === 'awaiting_approval' ||
    status === 'awaiting_input' ||
    status === 'running'
  );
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

const MAX_FLATTENED_TOOL_ARGS_CHARS = 300;
const MAX_FLATTENED_TOOL_OUTPUT_CHARS = 2400;

function formatCompactHistoricalToolNote(
  tc: ToolCallItem,
  res?: ToolResultItem
): string {
  const lines: string[] = [
    `[历史工具记录 · ${tc.toolName}（当前模式未挂载此工具，不可再调用）]`,
  ];
  const compactArgs = tc.argumentsJson.trim().replace(/\s+/g, ' ');
  if (compactArgs && compactArgs !== '{}') {
    lines.push(
      `参数：${
        compactArgs.length > MAX_FLATTENED_TOOL_ARGS_CHARS
          ? `${compactArgs.slice(0, MAX_FLATTENED_TOOL_ARGS_CHARS)}…`
          : compactArgs
      }`
    );
  }
  if (res?.outputText) {
    const output = res.outputText.trim();
    if (output) {
      const clipped =
        output.length > MAX_FLATTENED_TOOL_OUTPUT_CHARS
          ? `${output.slice(0, MAX_FLATTENED_TOOL_OUTPUT_CHARS)}…（已截断）`
          : output;
      lines.push(`${res.isError ? '错误' : '结果'}：${clipped}`);
    }
  }
  return lines.join('\n');
}

/**
 * Downgrades historical `tool_call` / `tool_result` items whose tool is not present in
 * `allowedToolNames` into plain-text assistant notes. This prevents HTTP 400 rejections on
 * strict APIs (Anthropic / Gemini / DeepSeek) when switching mid-conversation from `task` to
 * `chat` mode (or unmounting MCP/local tools), and stops models from imitating unmounted tool
 * calls seen in earlier turns — while preserving factual continuity in plain text.
 */
export function flattenUnmountedToolHistory(
  items: readonly ConversationItem[],
  allowedToolNames: ReadonlySet<string>
): ConversationItem[] {
  const unmountedCallIds = new Set<string>();
  const affectedTurnIds = new Set<string>();

  for (const item of items) {
    if (item.type === 'tool_call' && !allowedToolNames.has(item.toolName)) {
      unmountedCallIds.add(item.callId);
      affectedTurnIds.add(item.turnId);
    }
  }

  const hasOrphanUnmountedResult = items.some(
    (item) =>
      item.type === 'tool_result' &&
      !unmountedCallIds.has(item.callId) &&
      !allowedToolNames.has(item.toolName)
  );

  if (unmountedCallIds.size === 0 && !hasOrphanUnmountedResult) {
    return items as ConversationItem[];
  }

  const resultByCallId = new Map<string, ToolResultItem>();
  for (const item of items) {
    if (item.type === 'tool_result' && unmountedCallIds.has(item.callId)) {
      resultByCallId.set(item.callId, item);
    }
  }

  const out: ConversationItem[] = [];
  for (const item of items) {
    if (item.type === 'tool_call' && unmountedCallIds.has(item.callId)) {
      const pairedResult = resultByCallId.get(item.callId);
      out.push({
        id: `${item.id}_flattened`,
        conversationId: item.conversationId,
        turnId: item.turnId,
        createdAt: item.createdAt,
        type: 'assistant_message',
        text: formatCompactHistoricalToolNote(item, pairedResult),
        status: 'completed',
        modelId: 'historical-tool',
      });
      continue;
    }

    if (
      item.type === 'tool_result' &&
      (unmountedCallIds.has(item.callId) || !allowedToolNames.has(item.toolName))
    ) {
      continue;
    }

    if (item.type === 'reasoning' && affectedTurnIds.has(item.turnId) && item.providerOpaque) {
      const { providerOpaque: _dropped, ...rest } = item;
      out.push(rest);
      continue;
    }

    out.push(item);
  }

  return out;
}

/**
 * Repairs any dangling tool calls / truncated tool arguments, optionally flattens historical
 * tool calls that are no longer mounted in the active mode/toolset, and strips provider-specific
 * opaque reasoning/signature metadata when continuing a thread on a different protocol.
 */
export function sanitizeItemsForProtocol(
  items: readonly ConversationItem[],
  targetProtocol: ProviderProtocol,
  allowedToolNames?: ReadonlySet<string>
): ConversationItem[] {
  const repaired = repairInterruptedHistory(items, { forProtocol: true }).items;
  const scoped =
    allowedToolNames !== undefined
      ? flattenUnmountedToolHistory(repaired, allowedToolNames)
      : repaired;
  return scoped.map((item) => {
    if (!item.providerOpaque || item.providerOpaque.protocol === targetProtocol) {
      return item;
    }
    const { providerOpaque: _dropped, ...rest } = item;
    return rest;
  });
}

const HTTP_STATUS_LABELS: Record<number, string> = {
  400: '请求参数无效',
  401: '认证失败（请检查 API Key）',
  403: '访问被拒绝（无权限或区域受限）',
  404: '接口地址或模型不存在',
  408: '请求超时',
  413: '请求体过大（请精简上下文或附件）',
  422: '请求参数校验失败',
  429: '请求过于频繁或额度不足',
  500: '服务内部错误',
  502: '上游网关错误',
  503: '服务暂时不可用或过载',
  504: '上游网关超时',
};

export function redactSecretsFromText(text: string): string {
  return text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, 'sk-[REDACTED]')
    .replace(/\b(AIza[0-9A-Za-z_-]{20,})\b/g, 'AIza[REDACTED]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{16,})\b/g, 'gh*_[REDACTED]')
    .replace(/\b(xox[baprs]-[A-Za-z0-9-]{16,})\b/g, 'xox*-[REDACTED]')
    .replace(/\b(tvly-[A-Za-z0-9_-]{12,})\b/g, 'tvly-[REDACTED]');
}

function translateProviderErrorDetail(msg: string): string {
  const trimmed = msg.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();

  const hints: string[] = [];
  if (
    lower.includes('context_length_exceeded') ||
    lower.includes('maximum context length') ||
    lower.includes('prompt is too long') ||
    lower.includes('too many tokens')
  ) {
    hints.push('上下文长度超出模型上限，请尝试压缩上下文或减少附件');
  } else if (lower.includes('insufficient_quota') || lower.includes('exceeded your current quota')) {
    hints.push('账户余额或可用额度不足');
  } else if (
    lower.includes('invalid_api_key') ||
    lower.includes('incorrect api key') ||
    lower.includes('invalid x-api-key') ||
    lower.includes('api key not valid')
  ) {
    hints.push('API Key 无效或已过期');
  } else if (lower.includes('model_not_found') || lower.includes('does not exist') || lower.includes('not found for api version')) {
    hints.push('指定模型不存在或当前账号无权调用');
  } else if (lower.includes('rate_limit') || lower.includes('rate limit') || lower.includes('too many requests')) {
    hints.push('触发速率限制，请稍后再试');
  } else if (lower.includes('overloaded')) {
    hints.push('上游模型服务当前负载过高，请稍后重试');
  } else if (lower.includes('timed out') || lower.includes('timeout')) {
    hints.push('上游处理超时');
  } else if (lower.includes('connection reset') || lower.includes('bad gateway')) {
    hints.push('上游网关连接异常');
  }

  const scrubbed = redactSecretsFromText(trimmed);
  const compact = scrubbed.length > 500 ? `${scrubbed.slice(0, 500)}…` : scrubbed;
  if (hints.length > 0 && !compact.includes(hints[0]!)) {
    return `${hints.join('；')}（原始信息：${compact}）`;
  }
  return compact;
}

/**
 * Formats HTTP error responses from provider APIs into concise, readable Chinese messages
 * instead of dumping truncated raw JSON payloads.
 */
export function formatProviderHttpError(prefix: string, status: number, rawBody: string): string {
  const statusLabel = HTTP_STATUS_LABELS[status];
  const baseTag = statusLabel ? `HTTP ${status} · ${statusLabel}` : `HTTP ${status}`;
  const trimmed = rawBody.trim();
  if (!trimmed) {
    return `${prefix} (${baseTag})`;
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
      const codeStr = code ? String(code).trim() : '';
      const tag =
        codeStr && codeStr !== String(status) && !baseTag.includes(codeStr)
          ? `${baseTag} · ${codeStr}`
          : baseTag;
      return `${prefix} (${tag}): ${translateProviderErrorDetail(msg)}`;
    }
  } catch {
    // Not JSON — fall through to clean plain-text formatting.
  }
  const compact = trimmed.replace(/\s+/g, ' ');
  return `${prefix} (${baseTag}): ${translateProviderErrorDetail(compact)}`;
}
