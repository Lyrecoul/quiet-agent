import {
  buildContextUsageSnapshot,
  compactConversationHistory,
  DEFAULT_AUTO_COMPACT_THRESHOLD,
  estimateSystemAndToolsTokens,
  shouldAutoCompact,
  sliceEffectiveContextItems,
} from '../context/compaction.js';
import {
  analyzeCommandRisk,
  evaluateToolPermission,
  formatSessionRuleKey,
  type PolicyEvaluationResult,
} from '../policy/permissions.js';
import {
  evaluateWithDecisionModel,
  type DecisionModelTarget,
} from '../policy/decision-model.js';
import type {
  ApprovalDecision,
  ApprovalResolution,
  DecisionModelAssessment,
  RunEvent,
} from '../protocol/events.js';
import type {
  ConversationItem,
  ToolApprovalAudit,
  ToolCallItem,
  ToolResultItem,
} from '../protocol/items.js';
import type {
  ApprovalRule,
  DecisionModelConfig,
  ModelDefinition,
  PermissionPresetId,
  ProviderConfig,
  SandboxCapabilities,
  SandboxPolicyConfig,
  ThinkingEffort,
} from '../protocol/models.js';
import {
  isNonTerminalToolStatus,
  type ProviderAdapter,
  type ProviderStreamRequest,
  type ResolvedCredentials,
} from '../providers/adapter.js';
import {
  formatFriendlyNetworkError,
  isRetryableNetworkError,
  isTimeoutError,
  sleepAbortable,
} from '../shared/http.js';
import { detectSandboxCapabilities } from '../sandbox/sandbox.js';
import {
  formatQuestionResolutionForModel,
  normalizeAskQuestionSpec,
} from '../interactive/normalize.js';
import type { UserQuestionGate, UserQuestionResolution } from '../interactive/types.js';
import {
  LocalWorkspaceToolExecutor,
  type DocumentExecutionContext,
  type McpExecutionContext,
  type SkillExecutionContext,
  type ToolExecutionOutput,
  type WebSearchExecutionContext,
} from '../tools/executor.js';
import {
  MVP_WORKSPACE_TOOLS,
  type LocalToolDefinition,
  type ToolConcurrencyMode,
  type ToolRiskLevel,
} from '../tools/types.js';
import type { BackgroundTaskManager } from './background-tasks.js';
import {
  AsyncEventQueue,
  ConcurrencySemaphore,
  DEFAULT_MAX_PARALLEL_TOOLS,
  partitionToolCallsByConcurrency,
  resolveToolConcurrency,
} from './tool-scheduler.js';

export interface ApprovalGate {
  waitForDecision(approvalId: string, signal: AbortSignal): Promise<ApprovalResolution>;
}

export function normalizeApprovalResolution(
  input: ApprovalDecision | ApprovalResolution
): ApprovalResolution {
  if (typeof input === 'string') {
    return { decision: input };
  }
  return input;
}

/**
 * Simple in-memory approval gate used by Electron Main IPC (`run:resolveApproval`) and tests.
 */
export class PendingApprovalRegistry implements ApprovalGate {
  private readonly waiters = new Map<string, (resolution: ApprovalResolution) => void>();

  waitForDecision(approvalId: string, signal: AbortSignal): Promise<ApprovalResolution> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }

      const onAbort = () => {
        this.waiters.delete(approvalId);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });

      this.waiters.set(approvalId, (resolution) => {
        signal.removeEventListener('abort', onAbort);
        this.waiters.delete(approvalId);
        resolve(resolution);
      });
    });
  }

  resolve(approvalId: string, resolution: ApprovalDecision | ApprovalResolution): boolean {
    const fn = this.waiters.get(approvalId);
    if (!fn) return false;
    fn(normalizeApprovalResolution(resolution));
    return true;
  }
}

export interface AgentLoopParams {
  runId: string;
  conversationId: string;
  turnId: string;
  provider: ProviderConfig;
  model: ModelDefinition;
  credentials: ResolvedCredentials;
  adapter: ProviderAdapter;
  systemPrompt: string;
  compactionSystemPrompt?: string;
  decisionModelSystemPrompt?: string;
  initialHistory: ConversationItem[];
  thinkingEffort: ThinkingEffort | null;
  permissionPreset: PermissionPresetId;
  /** Optional dynamic getter for live mid-run permission preset changes (e.g. switching to `turbo`). */
  getPermissionPreset?: () => PermissionPresetId;
  /** Optional subscription for mid-run permission preset changes, returning an unsubscribe callback. */
  subscribePermissionPreset?: (listener: (preset: PermissionPresetId) => void) => () => void;
  workspaceRoot?: string;
  webSearch?: WebSearchExecutionContext;
  documents?: DocumentExecutionContext;
  skills?: SkillExecutionContext;
  mcp?: McpExecutionContext;
  tools?: LocalToolDefinition[];
  executor?: LocalWorkspaceToolExecutor;
  backgroundTasks?: BackgroundTaskManager;
  maxParallelTools?: number;
  approvalGate: ApprovalGate;
  questionGate?: UserQuestionGate;
  sessionAllowedTools?: Set<string>;
  persistentRules?: ApprovalRule[];
  sandboxPolicy?: SandboxPolicyConfig;
  sandboxCapabilities?: SandboxCapabilities;
  decisionModelConfig?: DecisionModelConfig;
  decisionModelTarget?: DecisionModelTarget;
  onAddApprovalRule?: (rule: ApprovalRule) => void;
  /** Automatically compact older turns when effective context crosses threshold (default: true). */
  autoCompact?: boolean;
  /** Fraction of model context window that triggers auto-compaction (default: 0.80). */
  autoCompactThreshold?: number;
  /** Maximum automatic retries for transient timeouts/network/5xx/429 errors before emitting output (default: 3). */
  maxRetries?: number;
  /** Base exponential backoff delay in ms for automatic retries (default: 1200). */
  retryBaseDelayMs?: number;
  maxSteps?: number;
  signal: AbortSignal;
  onPersistItem?: (item: ConversationItem, options?: { streaming?: boolean }) => void;
  /** Called when auto-compaction inserts a CompactionItem into the conversation history. */
  onReplaceHistory?: (items: ConversationItem[]) => void;
}

function formatApprovalTarget(toolName: string, args: Record<string, unknown>): string {
  if (toolName.startsWith('mcp__')) {
    const parts = toolName.split('__');
    const serverPart = parts[1] ?? 'mcp';
    const methodPart = parts.slice(2).join('__') || toolName;
    const argsBrief = Object.keys(args).length > 0 ? ` · ${JSON.stringify(args).slice(0, 72)}` : '';
    return `MCP ${serverPart}/${methodPart}${argsBrief}`;
  }
  if (toolName === 'use_skill') {
    const filePart = typeof args.file === 'string' && args.file.trim() ? ` · ${args.file.trim()}` : '';
    return `use_skill · ${String(args.slug ?? '')}${filePart}`;
  }
  if (toolName === 'run_command') {
    const cmd = String(args.command ?? '');
    return args.background === true ? `[后台] ${cmd}` : cmd;
  }
  if (toolName === 'list_background_tasks') return 'list_background_tasks';
  if (toolName === 'check_background_task') {
    return `check_background_task · ${String(args.taskId ?? '')}`;
  }
  if (toolName === 'stop_background_task') {
    return `stop_background_task · ${String(args.taskId ?? '')}`;
  }
  if (toolName === 'search_web') return `search_web · ${String(args.query ?? '')}`;
  if (toolName === 'scrape_web') return `scrape_web · ${String(args.url ?? '')}`;
  if (toolName === 'read_attachment_pages') {
    const start = args.start_page ?? args.startPage ?? 1;
    const end = args.end_page ?? args.endPage;
    const range = end && end !== start ? `第 ${start}-${end} 页` : `第 ${start} 页`;
    return `read_attachment_pages · ${String(args.doc_id ?? '')} ${range}`;
  }
  if (toolName === 'search_attachment_document') {
    return `search_attachment_document · ${String(args.query ?? '')}`;
  }
  if (toolName === 'ask_user_question') {
    const title = typeof args.title === 'string' && args.title.trim() ? ` · ${args.title.trim()}` : '';
    return `ask_user_question${title}`;
  }
  if (toolName === 'render_chart') {
    const title = typeof args.title === 'string' && args.title.trim() ? ` · ${args.title.trim()}` : '';
    return `render_chart${title}`;
  }
  if (toolName === 'render_widget') {
    const title = typeof args.title === 'string' && args.title.trim() ? ` · ${args.title.trim()}` : '';
    return `render_widget${title}`;
  }
  if (toolName === 'update_focus') {
    const focus = typeof args.focus === 'string' && args.focus.trim() ? ` · ${args.focus.trim()}` : '';
    return `update_focus${focus}`;
  }
  if (toolName === 'update_todos') {
    const title = typeof args.title === 'string' && args.title.trim() ? ` · ${args.title.trim()}` : '';
    return `update_todos${title}`;
  }
  if (typeof args.path === 'string') return `${toolName} · ${args.path}`;
  return `${toolName}(${JSON.stringify(args).slice(0, 80)})`;
}

function extractSandboxBypassRequest(args: Record<string, unknown>): {
  requested: boolean;
  reason?: string;
} {
  const requested = args.bypassSandbox === true || args.bypass_sandbox === true;
  const rawReason =
    typeof args.bypassReason === 'string'
      ? args.bypassReason
      : typeof args.bypass_reason === 'string'
        ? args.bypass_reason
        : undefined;
  const reason = rawReason?.trim() ? rawReason.trim().slice(0, 240) : undefined;
  return { requested, reason };
}

function getLatestUserIntent(history: readonly ConversationItem[]): string | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const item = history[i];
    if (item?.type === 'user_message' && item.text.trim()) {
      return item.text;
    }
  }
  return undefined;
}

const LEAKED_DSML_START_RE = /<[｜|]\s*(?:DSML|tool_calls_section_begin)\b/i;
const PARTIAL_DSML_TAIL_RE = /<[｜|]?(?:\s*D(?:S(?:M(?:L(?:[｜|]?)?)?)?)?)?$/i;

function computeSafeStreamFlushEnd(
  raw: string,
  scanFrom = 0
): { end: number; hitLeakedMarkup: boolean } {
  const safeStart = Math.max(0, scanFrom);
  const windowText = safeStart > 0 ? raw.slice(safeStart) : raw;
  const leakMatch = LEAKED_DSML_START_RE.exec(windowText);
  if (leakMatch) {
    return { end: safeStart + leakMatch.index, hitLeakedMarkup: true };
  }
  const partialMatch = PARTIAL_DSML_TAIL_RE.exec(windowText);
  if (partialMatch && partialMatch[0].length > 0) {
    return { end: safeStart + partialMatch.index, hitLeakedMarkup: false };
  }
  return { end: raw.length, hitLeakedMarkup: false };
}

export const MAX_ACTIVE_TOOL_RESULT_IMAGES = 6;
const DELTA_PERSIST_INTERVAL_MS = 3_000;

/**
 * Keeps at most `maxImages` most-recent multimodal images across `tool_result` items in outbound
 * context so multi-step on-demand PDF reading loops never accumulate unbounded multi-megabyte
 * base64 payloads on every subsequent LLM API request.
 * All `outputText` and `user_message` attachments remain intact.
 */
export function pruneOldToolResultImages(
  items: readonly ConversationItem[],
  maxImages = MAX_ACTIVE_TOOL_RESULT_IMAGES
): ConversationItem[] {
  let totalToolImages = 0;
  for (const item of items) {
    if (item.type === 'tool_result' && item.images && item.images.length > 0) {
      totalToolImages += item.images.length;
    }
  }
  if (totalToolImages <= maxImages) {
    return items as ConversationItem[];
  }

  let remaining = Math.max(0, maxImages);
  const result = new Array<ConversationItem>(items.length);

  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.type !== 'tool_result' || !item.images || item.images.length === 0) {
      result[i] = item;
      continue;
    }
    if (remaining >= item.images.length) {
      remaining -= item.images.length;
      result[i] = item;
    } else if (remaining > 0) {
      const kept = item.images.slice(-remaining);
      remaining = 0;
      result[i] = {
        ...item,
        images: kept,
        outputText: `${item.outputText}\n[提示：本工具结果中较早的页面图像已自动释放以控制上下文开销，纯文本内容完整保留]`,
      };
    } else {
      result[i] = {
        ...item,
        images: undefined,
        outputText: `${item.outputText}\n[提示：较早步骤渲染的页面图像已自动释放以控制内存与带宽，纯文本内容完整保留；如需再次视觉核对，可重新调用 read_attachment_pages]`,
      };
    }
  }

  return result;
}

/**
 * Multi-turn Agent Runtime Loop:
 * Streams model output -> enforces 4-tier permission policy & persistent/session rules ->
 * optionally consults Decision Model (auto-approve in `auto` preset / risk-assist in `default`) ->
 * pauses for inline approval when needed (supporting reject feedback, sandbox bypass, and rule creation) ->
 * executes local workspace tools (sandboxed via bwrap / Seatbelt / Windows AppContainer when available) ->
 * upserts artifacts -> feeds results back to the model until final response.
 */
export async function* runAgentLoop(params: AgentLoopParams): AsyncIterable<RunEvent> {
  const {
    runId,
    conversationId,
    turnId,
    provider,
    model,
    credentials,
    adapter,
    systemPrompt,
    compactionSystemPrompt,
    decisionModelSystemPrompt,
    thinkingEffort,
    permissionPreset,
    workspaceRoot,
    webSearch,
    documents,
    skills,
    mcp,
    backgroundTasks,
    approvalGate,
    questionGate,
    sandboxPolicy,
    decisionModelConfig,
    decisionModelTarget,
    onAddApprovalRule,
    autoCompact = true,
    autoCompactThreshold = DEFAULT_AUTO_COMPACT_THRESHOLD,
    signal,
    onPersistItem,
    onReplaceHistory,
  } = params;

  const maxParallelTools = Math.max(1, params.maxParallelTools ?? DEFAULT_MAX_PARALLEL_TOOLS);

  const tools = params.tools ?? MVP_WORKSPACE_TOOLS;
  const allowedToolNames = new Set(tools.map((t) => t.name));
  const executor = params.executor ?? new LocalWorkspaceToolExecutor();
  const resolvePermissionPreset = (): PermissionPresetId =>
    params.getPermissionPreset?.() ?? permissionPreset;
  const sessionAllowedTools = params.sessionAllowedTools ?? new Set<string>();
  const persistentRules: ApprovalRule[] = [...(params.persistentRules ?? [])];
  const sandboxCaps = params.sandboxCapabilities ?? detectSandboxCapabilities();
  const maxSteps = params.maxSteps ?? 24;
  const maxRetries = Math.max(0, params.maxRetries ?? 3);
  const retryBaseDelayMs = Math.max(0, params.retryBaseDelayMs ?? 1_200);
  const history: ConversationItem[] = [...params.initialHistory];
  const historyIndexById = new Map<string, number>();
  const rebuildHistoryIndex = () => {
    historyIndexById.clear();
    for (let i = 0; i < history.length; i++) {
      historyIndexById.set(history[i]!.id, i);
    }
  };
  rebuildHistoryIndex();

  let autoCompactionsThisRun = 0;
  const precomputedSystemAndToolsTokens = estimateSystemAndToolsTokens(systemPrompt, tools);
  const dirtyItemIds = new Set<string>();
  const startedAtByCallId = new Map<string, number>();
  let lastDeltaPersistAt = Date.now();

  const upsertHistory = (item: ConversationItem) => {
    const idx = historyIndexById.get(item.id);
    if (idx !== undefined) {
      history[idx] = item;
    } else {
      historyIndexById.set(item.id, history.length);
      history.push(item);
    }
  };

  const flushDirtyItems = (options?: { streaming?: boolean }) => {
    if (dirtyItemIds.size === 0) return;
    if (onPersistItem) {
      for (const id of dirtyItemIds) {
        const idx = historyIndexById.get(id);
        if (idx !== undefined) {
          onPersistItem(history[idx]!, options);
        }
      }
    }
    dirtyItemIds.clear();
    lastDeltaPersistAt = Date.now();
  };

  const persist = (item: ConversationItem) => {
    upsertHistory(item);
    dirtyItemIds.delete(item.id);
    lastDeltaPersistAt = Date.now();
    onPersistItem?.(item, { streaming: false });
  };

  const persistDelta = (item: ConversationItem) => {
    upsertHistory(item);
    dirtyItemIds.add(item.id);
    const now = Date.now();
    if (now - lastDeltaPersistAt >= DELTA_PERSIST_INTERVAL_MS) {
      flushDirtyItems({ streaming: true });
    }
  };

  /**
   * Transitions any unfinished `tool_call`, `reasoning`, or `assistant_message` items in `history`
   * into terminal states and persists paired synthetic `tool_result` items for any dangling
   * `tool_call` so subsequent turns remain 100% protocol-valid across all LLM providers.
   */
  const finalizeDanglingItems = (
    reason: string,
    terminalStatus: 'cancelled' | 'failed'
  ): RunEvent[] => {
    flushDirtyItems({ streaming: false });
    const emitted: RunEvent[] = [];
    const resolvedCallIds = new Set<string>();
    const resultErrorByCallId = new Map<string, boolean>();
    for (const item of history) {
      if (item.type === 'tool_result') {
        resolvedCallIds.add(item.callId);
        resultErrorByCallId.set(item.callId, item.isError);
      }
    }

    const danglingCalls: ToolCallItem[] = [];
    for (const item of history) {
      if (item.type === 'reasoning' && item.status === 'streaming') {
        persist({ ...item, status: 'completed' });
      } else if (item.type === 'assistant_message' && item.status === 'streaming') {
        persist({
          ...item,
          status: terminalStatus === 'cancelled' ? 'aborted' : 'error',
        });
      } else if (item.type === 'tool_call') {
        if (!resolvedCallIds.has(item.callId)) {
          danglingCalls.push(item);
        } else if (isNonTerminalToolStatus(item.status)) {
          persist({
            ...item,
            status: resultErrorByCallId.get(item.callId) ? 'failed' : 'completed',
          });
        }
      }
    }

    const prefix = terminalStatus === 'cancelled' ? '已中断' : '执行失败';
    for (const tc of danglingCalls) {
      const startedAt = startedAtByCallId.get(tc.callId);
      const durationMs = startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : tc.durationMs;
      const summaryLabel = tc.summaryLabel
        ? tc.summaryLabel.replace(/^正在执行\s*/, `${prefix} `)
        : `${prefix} ${tc.toolName}`;
      persist({
        ...tc,
        status: terminalStatus,
        summaryLabel,
        durationMs,
      });
      const syntheticResult: ToolResultItem = {
        id: `${tc.turnId}_res_${tc.callId}`,
        conversationId,
        turnId: tc.turnId,
        createdAt: new Date().toISOString(),
        type: 'tool_result',
        callId: tc.callId,
        toolName: tc.toolName,
        outputText: reason,
        isError: true,
      };
      persist(syntheticResult);
      emitted.push({
        type: 'tool_call.failed',
        runId,
        itemId: tc.id,
        callId: tc.callId,
        errorMessage: reason,
        summaryLabel,
        durationMs,
      });
    }

    return emitted;
  };

  const classifyRetryReason = (errOrEvent: unknown, code?: string): string => {
    if (code === 'rate_limited') return '服务限流';
    if (isTimeoutError(errOrEvent)) return '请求超时';
    if (code === 'provider_error') return '上游服务暂时异常';
    return '网络连接波动';
  };

  /**
   * Streams a single LLM step with automatic exponential-backoff retry on transient
   * timeouts, network drops, 429 rate limits, and 5xx errors — ONLY when no substantive
   * output (`item.added` / `*.delta`) has been emitted yet in that attempt.
   */
  async function* streamStepWithRetry(
    streamRequest: ProviderStreamRequest,
    suppressRepeatedRunStarted: boolean
  ): AsyncIterable<RunEvent> {
    let emittedRunStarted = suppressRepeatedRunStarted;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let emittedSubstantiveOutput = false;
      let retrySignal: { reason: string } | null = null;
      let terminalErrorEvent: Extract<RunEvent, { type: 'run.error' }> | null = null;

      try {
        for await (const ev of adapter.stream(streamRequest)) {
          if (ev.type === 'run.started') {
            if (!emittedRunStarted) {
              emittedRunStarted = true;
              yield ev;
            }
            continue;
          }

          if (
            ev.type === 'item.added' ||
            ev.type === 'text.delta' ||
            ev.type === 'reasoning.delta' ||
            ev.type === 'tool_call.arguments_delta'
          ) {
            emittedSubstantiveOutput = true;
            yield ev;
            continue;
          }

          if (ev.type === 'run.cancelled') {
            yield ev;
            return;
          }

          if (ev.type === 'run.error') {
            if (ev.retryable && !emittedSubstantiveOutput && !signal.aborted && attempt < maxRetries) {
              retrySignal = { reason: classifyRetryReason(ev.message, ev.code) };
              break;
            }
            const friendlyMsg =
              attempt > 0 && ev.retryable
                ? `${ev.message}（已自动重试 ${attempt} 次）`
                : ev.message;
            terminalErrorEvent = { ...ev, message: friendlyMsg };
            break;
          }

          yield ev;
        }

        if (terminalErrorEvent) {
          yield terminalErrorEvent;
          return;
        }

        if (!retrySignal) {
          return;
        }
      } catch (err) {
        if (signal.aborted || (err instanceof Error && err.name === 'AbortError' && !isTimeoutError(err))) {
          throw err;
        }
        const canRetry =
          !emittedSubstantiveOutput &&
          attempt < maxRetries &&
          isRetryableNetworkError(err, signal);
        if (!canRetry) {
          const friendly = formatFriendlyNetworkError(err);
          const message =
            attempt > 0 && isRetryableNetworkError(err, signal)
              ? `${friendly}（已自动重试 ${attempt} 次）`
              : friendly;
          yield {
            type: 'run.error',
            runId,
            conversationId,
            code: 'network',
            message,
            retryable: isRetryableNetworkError(err, signal),
          };
          return;
        }
        retrySignal = { reason: classifyRetryReason(err) };
      }

      // Compute exponential backoff with light jitter before the next attempt
      const jitter = retryBaseDelayMs > 0 ? Math.floor(Math.random() * Math.min(350, retryBaseDelayMs * 0.35)) : 0;
      const delayMs = retryBaseDelayMs * Math.pow(2, attempt) + jitter;
      const nextAttempt = attempt + 1;
      yield {
        type: 'run.retrying',
        runId,
        conversationId,
        attempt: nextAttempt,
        maxAttempts: maxRetries,
        delayMs,
        reason: retrySignal.reason,
      };
      await sleepAbortable(delayMs, signal);
    }
  }

  try {
  for (let step = 0; step < maxSteps; step++) {
    if (signal.aborted) {
      for (const fev of finalizeDanglingItems('工具调用已被用户手动中断，未完成执行。', 'cancelled')) {
        yield fev;
      }
      yield { type: 'run.cancelled', runId, conversationId };
      return;
    }
    const stepTurnId = step === 0 ? turnId : `${turnId}_s${step}`;
    const stepToolCalls = new Map<string, ToolCallItem>();
    const stepItemsById = new Map<string, ConversationItem>();
    let providerEmittedUsage = false;

    const finalizeStepAssistantMessages = () => {
      for (const item of stepItemsById.values()) {
        if (item.type === 'assistant_message' && item.status === 'streaming') {
          const completed = { ...item, status: 'completed' as const };
          stepItemsById.set(item.id, completed);
          persist(completed);
        }
      }
    };

    // Auto-compact older history when approaching the active model's context window
    if (autoCompact && autoCompactionsThisRun < 2) {
      const preUsage = buildContextUsageSnapshot({
        items: pruneOldToolResultImages(history),
        modelContextWindow: model.contextWindowTokens,
        systemPrompt,
        tools,
        precomputedSystemAndToolsTokens,
      });
      if (shouldAutoCompact(preUsage, autoCompactThreshold)) {
        try {
          const outcome = await compactConversationHistory({
            conversationId,
            items: history,
            provider,
            model,
            credentials,
            adapter,
            systemPrompt,
            compactionSystemPrompt,
            tools,
            preserveRecentTurns: 2,
            minTokensToCompact: 1_200,
            automatic: true,
            signal,
          });
          if (outcome.status === 'ok') {
            autoCompactionsThisRun++;
            history.splice(0, history.length, ...outcome.nextItems);
            rebuildHistoryIndex();
            dirtyItemIds.clear();
            onReplaceHistory?.([...history]);
            yield {
              type: 'context.compacted',
              runId,
              conversationId,
              item: outcome.compactionItem,
              usage: outcome.usage,
              automatic: true,
              items: [...history],
            };
            yield { type: 'usage.updated', runId, usage: outcome.usage };
          }
        } catch {
          if (signal.aborted) {
            yield { type: 'run.cancelled', runId, conversationId };
            return;
          }
          // Never abort the main agent turn if background auto-compaction fails
        }
      }
    }

    if (signal.aborted) {
      yield { type: 'run.cancelled', runId, conversationId };
      return;
    }

    const effectiveItems = pruneOldToolResultImages(sliceEffectiveContextItems(history));
    const bgStatusSection = backgroundTasks?.buildAmbientStatusSection(conversationId);
    const effectiveSystemPrompt = bgStatusSection
      ? `${systemPrompt}\n\n${bgStatusSection}`
      : systemPrompt;

    for await (const ev of streamStepWithRetry(
      {
        runId,
        conversationId,
        turnId: stepTurnId,
        provider,
        model,
        credentials,
        systemPrompt: effectiveSystemPrompt,
        items: effectiveItems,
        tools,
        thinkingEffort,
        signal,
      },
      step > 0
    )) {
      if (ev.type === 'run.started') {
        if (step === 0) yield ev;
        continue;
      }

      if (ev.type === 'item.added') {
        flushDirtyItems({ streaming: false });
        stepItemsById.set(ev.item.id, ev.item);
        if (ev.item.type === 'tool_call') {
          stepToolCalls.set(ev.item.callId, ev.item);
        }
        persist(ev.item);
        yield ev;
        continue;
      }

      if (ev.type === 'reasoning.delta') {
        const cur = stepItemsById.get(ev.itemId);
        if (cur?.type === 'reasoning') {
          const updated = { ...cur, text: cur.text + ev.delta };
          stepItemsById.set(ev.itemId, updated);
          persistDelta(updated);
        }
        yield ev;
        continue;
      }

      if (ev.type === 'reasoning.completed') {
        flushDirtyItems({ streaming: false });
        yield ev;
        continue;
      }

      if (ev.type === 'text.delta') {
        const cur = stepItemsById.get(ev.itemId);
        if (cur?.type === 'assistant_message') {
          const updated = { ...cur, text: cur.text + ev.delta };
          stepItemsById.set(ev.itemId, updated);
          persistDelta(updated);
        }
        yield ev;
        continue;
      }

      if (ev.type === 'tool_call.arguments_delta') {
        const tc = stepToolCalls.get(ev.callId);
        if (tc) {
          const updated: ToolCallItem = { ...tc, argumentsJson: tc.argumentsJson + ev.delta };
          stepToolCalls.set(ev.callId, updated);
          persistDelta(updated);
        }
        yield ev;
        continue;
      }

      if (ev.type === 'usage.updated') {
        providerEmittedUsage = true;
        yield ev;
        continue;
      }

      if (ev.type === 'run.completed') {
        flushDirtyItems({ streaming: false });
        // Delay emitting final run.completed until we know whether tool calls need another turn
        continue;
      }

      if (ev.type === 'run.error' || ev.type === 'run.cancelled') {
        const isCancel = ev.type === 'run.cancelled' || signal.aborted;
        const reason = isCancel
          ? '工具调用已被用户手动中断，未完成执行。'
          : `工具调用因请求失败中止：${ev.message}`;
        for (const fev of finalizeDanglingItems(reason, isCancel ? 'cancelled' : 'failed')) {
          yield fev;
        }
        yield ev;
        return;
      }

      yield ev;
    }

    flushDirtyItems({ streaming: false });
    finalizeStepAssistantMessages();

    if (signal.aborted) {
      for (const fev of finalizeDanglingItems('工具调用已被用户手动中断，未完成执行。', 'cancelled')) {
        yield fev;
      }
      yield { type: 'run.cancelled', runId, conversationId };
      return;
    }

    if (!providerEmittedUsage) {
      yield {
        type: 'usage.updated',
        runId,
        usage: buildContextUsageSnapshot({
          items: pruneOldToolResultImages(history),
          modelContextWindow: model.contextWindowTokens,
          systemPrompt,
          tools,
          precomputedSystemAndToolsTokens,
        }),
      };
    }

    // If the model didn't emit any tool calls (or fixture already ran synthetic tools), we are done!
    const pendingCalls = Array.from(stepToolCalls.values()).filter((tc) => tc.status === 'streaming_args');
    if (pendingCalls.length === 0) {
      yield {
        type: 'run.completed',
        runId,
        conversationId,
        finishReason: 'stop',
      };
      return;
    }

    const latestUserIntent = getLatestUserIntent(history);

    interface PreparedCall {
      tc: ToolCallItem;
      isMounted: boolean;
      parsedArgs: Record<string, unknown> | null;
      argsParseError: string | null;
      commandAnalysis: ReturnType<typeof analyzeCommandRisk> | undefined;
      riskLevel: ToolRiskLevel;
      targetLabel: string;
      isCommandTool: boolean;
      sandboxPlanned: boolean;
      sandboxNetworkAllowed: boolean;
      canBypassSandbox: boolean;
      bypassSandboxRequested: boolean;
      bypassSandboxReason: string | undefined;
      concurrency: ToolConcurrencyMode;
      canRunParallel: boolean;
    }

    type GateOutcome =
      | { outcome: 'approved'; effectiveRiskLevel: ToolRiskLevel; bypassSandbox: boolean; approvalAudit?: ToolApprovalAudit }
      | { outcome: 'rejected'; resultItem: ToolResultItem }
      | { outcome: 'aborted' };

    const preparedCalls: PreparedCall[] = pendingCalls.map((tc) => {
      const isMounted = allowedToolNames.has(tc.toolName);
      let parsedArgs: Record<string, unknown> | null = null;
      let argsParseError: string | null = null;
      if (isMounted) {
        try {
          const raw = tc.argumentsJson.trim() ? (JSON.parse(tc.argumentsJson) as unknown) : {};
          if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
            parsedArgs = raw as Record<string, unknown>;
          } else {
            argsParseError = '工具参数必须是 JSON 对象（Object），不能为 null、数组或原始值。';
          }
        } catch (e) {
          argsParseError = `工具参数 JSON 解析失败：${e instanceof Error ? e.message : String(e)}`;
        }
      }

      const commandAnalysis =
        isMounted && parsedArgs && tc.toolName === 'run_command'
          ? analyzeCommandRisk(String(parsedArgs.command ?? ''))
          : undefined;
      const toolDef = tools.find((t) => t.name === tc.toolName);
      const riskLevel: ToolRiskLevel =
        commandAnalysis?.riskLevel ?? toolDef?.defaultRisk ?? 'command_sensitive';
      const targetLabel = parsedArgs ? formatApprovalTarget(tc.toolName, parsedArgs) : tc.toolName;
      const isCommandTool = tc.toolName === 'run_command';
      const sandboxPlanned = Boolean(
        isCommandTool && sandboxPolicy?.mode === 'workspace' && sandboxCaps.available
      );
      const sandboxNetworkAllowed = Boolean(sandboxPolicy?.allowNetwork);
      const canBypassSandbox = Boolean(
        sandboxPlanned && (sandboxPolicy?.allowBypassInApproval ?? true)
      );
      const bypassReq =
        isCommandTool && parsedArgs ? extractSandboxBypassRequest(parsedArgs) : { requested: false };
      const bypassSandboxRequested = Boolean(sandboxPlanned && bypassReq.requested);
      const bypassSandboxReason = bypassSandboxRequested ? bypassReq.reason : undefined;
      const concurrency = resolveToolConcurrency(toolDef, parsedArgs, riskLevel);
      const canRunParallel = Boolean(
        isMounted && parsedArgs && tc.toolName !== 'ask_user_question' && concurrency === 'shared'
      );

      return {
        tc,
        isMounted,
        parsedArgs,
        argsParseError,
        commandAnalysis,
        riskLevel,
        targetLabel,
        isCommandTool,
        sandboxPlanned,
        sandboxNetworkAllowed,
        canBypassSandbox,
        bypassSandboxRequested,
        bypassSandboxReason,
        concurrency,
        canRunParallel,
      };
    });

    async function* gateToolCall(item: PreparedCall): AsyncGenerator<RunEvent, GateOutcome, void> {
      const {
        tc,
        parsedArgs,
        commandAnalysis,
        riskLevel,
        targetLabel,
        sandboxPlanned,
        sandboxNetworkAllowed,
        canBypassSandbox,
        bypassSandboxRequested,
        bypassSandboxReason,
      } = item;
      const argsObj = parsedArgs ?? {};

      const evaluatePolicyForPreset = (preset: PermissionPresetId): PolicyEvaluationResult =>
        evaluateToolPermission({
          preset,
          toolName: tc.toolName,
          riskLevel,
          args: argsObj,
          commandAnalysis,
          sessionAllowedTools,
          persistentRules,
          bypassSandboxRequested,
        });

      const activePreset = resolvePermissionPreset();
      const policy = evaluatePolicyForPreset(activePreset);
      const effectiveRiskLevel = policy.riskLevel;

      let bypassSandbox = false;
      let approvalAudit: ToolApprovalAudit | undefined;

      // Case 1: Blocked by explicit user denylist rule
      if (policy.action === 'deny') {
        approvalAudit = {
          decision: 'reject',
          source: 'rule',
          reason: policy.reason,
          bypassSandboxRequested: bypassSandboxRequested || undefined,
          bypassSandboxReason,
        };
        persist({ ...tc, status: 'rejected', riskLevel: effectiveRiskLevel, approvalAudit });
        yield {
          type: 'tool_call.failed',
          runId,
          itemId: tc.id,
          callId: tc.callId,
          errorMessage: policy.reason,
        };
        return {
          outcome: 'rejected',
          resultItem: {
            id: `${stepTurnId}_res_${tc.callId}`,
            conversationId,
            turnId: stepTurnId,
            createdAt: new Date().toISOString(),
            type: 'tool_result',
            callId: tc.callId,
            toolName: tc.toolName,
            outputText: `工具调用被本地安全规则拒绝：${policy.reason}`,
            isError: true,
          },
        };
      }

      // Case 1b: Agent requested sandbox bypass while user policy forbids bypass in approval
      if (bypassSandboxRequested && !canBypassSandbox) {
        const denyReason = '当前安全设置已禁止沙盒外运行申请';
        approvalAudit = {
          decision: 'reject',
          source: 'policy',
          reason: denyReason,
          bypassSandboxRequested: true,
          bypassSandboxReason,
        };
        persist({ ...tc, status: 'rejected', riskLevel: effectiveRiskLevel, approvalAudit });
        const errMessage = '当前安全设置已禁止「允许审批时单次绕过沙盒」，已拒绝沙盒外运行申请。';
        yield {
          type: 'tool_call.failed',
          runId,
          itemId: tc.id,
          callId: tc.callId,
          errorMessage: errMessage,
        };
        return {
          outcome: 'rejected',
          resultItem: {
            id: `${stepTurnId}_res_${tc.callId}`,
            conversationId,
            turnId: stepTurnId,
            createdAt: new Date().toISOString(),
            type: 'tool_result',
            callId: tc.callId,
            toolName: tc.toolName,
            outputText:
              '工具调用被本地安全策略拒绝：当前设置已禁用「允许审批时单次绕过沙盒」，无法在沙盒外运行命令。请改用沙盒内可执行的方案，或提示用户在「设置 → 权限与安全」中开启「允许审批时单次绕过沙盒」。',
            isError: true,
          },
        };
      }

      // Case 2: Allowed directly by persistent or session allow rule
      if (policy.action === 'allow' && (policy.matchedBy === 'persistent_rule' || policy.matchedBy === 'session_rule')) {
        approvalAudit = {
          decision: 'auto_approved',
          source: 'rule',
          reason: policy.reason,
        };
        yield {
          type: 'approval.auto_resolved',
          runId,
          callId: tc.callId,
          toolName: tc.toolName,
          riskLevel: effectiveRiskLevel,
          commandOrTarget: targetLabel,
          source: 'rule',
          reason: policy.reason,
          sandboxPlanned,
          sandboxBackend: sandboxPlanned ? sandboxCaps.backend : 'none',
        };
      }

      // Case 3: Needs evaluation or manual user approval
      if (policy.action === 'ask') {
        let dmAssessment: DecisionModelAssessment | undefined;
        let autoApproved = false;

        const shouldInvokeDecisionModel = Boolean(
          decisionModelConfig &&
            decisionModelConfig.mode !== 'off' &&
            policy.eligibleForDecisionModel &&
            decisionModelTarget &&
            (activePreset === 'auto' || activePreset === 'default')
        );

        if (shouldInvokeDecisionModel && decisionModelTarget && decisionModelConfig) {
          yield {
            type: 'approval.evaluating',
            runId,
            callId: tc.callId,
            toolName: tc.toolName,
            commandOrTarget: targetLabel,
            modelName: decisionModelTarget.model.displayName,
          };

          const dmController = new AbortController();
          const onRunAbortDm = () => dmController.abort();
          if (signal.aborted) {
            dmController.abort();
          } else {
            signal.addEventListener('abort', onRunAbortDm, { once: true });
          }

          let dmAutoPolicy: PolicyEvaluationResult | undefined;
          const unsubDmPreset = params.subscribePermissionPreset?.((nextPreset) => {
            const nextPolicy = evaluatePolicyForPreset(nextPreset);
            if (nextPolicy.action === 'allow') {
              dmAutoPolicy = nextPolicy;
              dmController.abort();
            }
          });

          const immediateDmPolicy = evaluatePolicyForPreset(resolvePermissionPreset());
          if (immediateDmPolicy.action === 'allow') {
            dmAutoPolicy = immediateDmPolicy;
            dmController.abort();
          }

          try {
            dmAssessment = await evaluateWithDecisionModel({
              runId,
              conversationId,
              callId: tc.callId,
              toolName: tc.toolName,
              args: argsObj,
              riskLevel: effectiveRiskLevel,
              riskFlags: policy.riskFlags ?? [],
              workspaceRoot,
              latestUserIntent,
              sandboxPlanned,
              sandboxBackend: sandboxPlanned ? sandboxCaps.backend : 'none',
              sandboxNetworkAllowed,
              bypassSandboxRequested,
              bypassSandboxReason,
              config: decisionModelConfig,
              target: decisionModelTarget,
              systemPrompt: decisionModelSystemPrompt,
              signal: dmController.signal,
            });
          } catch (err) {
            if (signal.aborted) {
              return { outcome: 'aborted' };
            }
            if (!dmAutoPolicy) {
              throw err;
            }
          } finally {
            signal.removeEventListener('abort', onRunAbortDm);
            unsubDmPreset?.();
          }

          if (signal.aborted) {
            return { outcome: 'aborted' };
          }

          const postDmPreset = resolvePermissionPreset();
          const postDmPolicy = dmAutoPolicy ?? evaluatePolicyForPreset(postDmPreset);
          if (postDmPolicy.action === 'allow') {
            autoApproved = true;
            approvalAudit = {
              decision: 'auto_approved',
              source: 'policy',
              reason: postDmPolicy.reason,
            };
            yield {
              type: 'approval.auto_resolved',
              runId,
              callId: tc.callId,
              toolName: tc.toolName,
              riskLevel: effectiveRiskLevel,
              commandOrTarget: targetLabel,
              source: 'policy',
              reason: postDmPolicy.reason,
              sandboxPlanned,
              sandboxBackend: sandboxPlanned ? sandboxCaps.backend : 'none',
            };
          } else {
            const canAutoApprove =
              postDmPreset === 'auto' &&
              decisionModelConfig.mode === 'auto_approve' &&
              !bypassSandboxRequested &&
              !commandAnalysis?.hardBlockedFromAutoApprove &&
              dmAssessment?.verdict === 'approve' &&
              dmAssessment.confidence >= decisionModelConfig.minConfidence;

            if (canAutoApprove && dmAssessment) {
              autoApproved = true;
              approvalAudit = {
                decision: 'auto_approved',
                source: 'decision_model',
                reason: dmAssessment.reason,
                modelName: dmAssessment.modelName,
                confidence: dmAssessment.confidence,
              };
              yield {
                type: 'approval.auto_resolved',
                runId,
                callId: tc.callId,
                toolName: tc.toolName,
                riskLevel: effectiveRiskLevel,
                commandOrTarget: targetLabel,
                source: 'decision_model',
                reason: dmAssessment.reason,
                sandboxPlanned,
                sandboxBackend: sandboxPlanned ? sandboxCaps.backend : 'none',
                decisionModel: dmAssessment,
              };
            }
          }
        }

        if (!autoApproved) {
          const approvalId = `appr_${runId}_${tc.callId}`;
          persist({ ...tc, status: 'awaiting_approval', riskLevel: effectiveRiskLevel });
          yield {
            type: 'approval.required',
            runId,
            approval: {
              approvalId,
              runId,
              callId: tc.callId,
              toolName: tc.toolName,
              riskLevel: effectiveRiskLevel,
              commandOrTarget: targetLabel,
              reason: policy.reason,
              args: argsObj,
              workspaceRoot,
              suggestedRulePattern: policy.suggestedRulePattern,
              riskFlags: policy.riskFlags,
              sandboxPlanned,
              sandboxBackend: sandboxPlanned ? sandboxCaps.backend : 'none',
              sandboxNetworkAllowed,
              canBypassSandbox,
              bypassSandboxRequested: bypassSandboxRequested || undefined,
              bypassSandboxReason,
              decisionModel: dmAssessment,
            },
          };

          const waitController = new AbortController();
          const onRunAbortWait = () => waitController.abort();
          if (signal.aborted) {
            waitController.abort();
          } else {
            signal.addEventListener('abort', onRunAbortWait, { once: true });
          }

          let waitAutoPolicy: PolicyEvaluationResult | undefined;
          const unsubWaitPreset = params.subscribePermissionPreset?.((nextPreset) => {
            const nextPolicy = evaluatePolicyForPreset(nextPreset);
            if (nextPolicy.action === 'allow') {
              waitAutoPolicy = nextPolicy;
              waitController.abort();
            }
          });

          const immediateWaitPolicy = evaluatePolicyForPreset(resolvePermissionPreset());
          if (immediateWaitPolicy.action === 'allow') {
            waitAutoPolicy = immediateWaitPolicy;
            waitController.abort();
          }

          let resolution: ApprovalResolution | undefined;
          try {
            resolution = await approvalGate.waitForDecision(approvalId, waitController.signal);
          } catch (err) {
            if (signal.aborted) {
              return { outcome: 'aborted' };
            }
            if (!waitAutoPolicy) {
              throw err;
            }
          } finally {
            signal.removeEventListener('abort', onRunAbortWait);
            unsubWaitPreset?.();
          }

          if (signal.aborted) {
            return { outcome: 'aborted' };
          }

          if (waitAutoPolicy) {
            approvalAudit = {
              decision: 'auto_approved',
              source: 'policy',
              reason: waitAutoPolicy.reason,
              modelName: dmAssessment?.modelName,
              confidence: dmAssessment?.confidence,
            };
            yield {
              type: 'approval.auto_resolved',
              runId,
              callId: tc.callId,
              toolName: tc.toolName,
              riskLevel: effectiveRiskLevel,
              commandOrTarget: targetLabel,
              source: 'policy',
              reason: waitAutoPolicy.reason,
              sandboxPlanned,
              sandboxBackend: sandboxPlanned ? sandboxCaps.backend : 'none',
              decisionModel: dmAssessment,
            };
          } else if (resolution) {
            const decision = resolution.decision;
            bypassSandbox = Boolean(resolution.bypassSandbox && canBypassSandbox);

            let ruleAdded: ApprovalRule | undefined;
            if (decision === 'allow_session') {
              const pattern = resolution.rulePattern ?? policy.suggestedRulePattern;
              sessionAllowedTools.add(formatSessionRuleKey(tc.toolName, pattern));
            } else if (decision === 'allow_always') {
              const pattern = resolution.rulePattern ?? policy.suggestedRulePattern;
              sessionAllowedTools.add(formatSessionRuleKey(tc.toolName, pattern));
              ruleAdded = {
                id: `rule_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                action: 'allow',
                toolName: tc.toolName,
                pattern,
                createdAt: new Date().toISOString(),
              };
              persistentRules.push(ruleAdded);
              onAddApprovalRule?.(ruleAdded);
            }

            approvalAudit = {
              decision,
              source: 'user',
              reason: policy.reason,
              feedback: resolution.feedback?.trim() || undefined,
              bypassSandbox,
              bypassSandboxRequested: bypassSandboxRequested || undefined,
              bypassSandboxReason,
              modelName: dmAssessment?.modelName,
              confidence: dmAssessment?.confidence,
            };

            yield {
              type: 'approval.resolved',
              runId,
              approvalId,
              decision,
              feedback: approvalAudit.feedback,
              bypassSandbox,
              ruleAdded,
            };

            if (decision === 'reject') {
              persist({ ...tc, status: 'rejected', riskLevel: effectiveRiskLevel, approvalAudit });
              const errMsg = bypassSandboxRequested
                ? approvalAudit.feedback
                  ? `用户已拒绝沙盒外运行申请。用户说明：${approvalAudit.feedback}`
                  : '用户已拒绝沙盒外运行申请。'
                : approvalAudit.feedback
                  ? `用户已拒绝执行该工具调用。用户说明：${approvalAudit.feedback}`
                  : '用户已拒绝执行该工具调用。';
              yield {
                type: 'tool_call.failed',
                runId,
                itemId: tc.id,
                callId: tc.callId,
                errorMessage: errMsg,
              };
              return {
                outcome: 'rejected',
                resultItem: {
                  id: `${stepTurnId}_res_${tc.callId}`,
                  conversationId,
                  turnId: stepTurnId,
                  createdAt: new Date().toISOString(),
                  type: 'tool_result',
                  callId: tc.callId,
                  toolName: tc.toolName,
                  outputText: errMsg,
                  isError: true,
                },
              };
            }
          }
        }
      }

      return {
        outcome: 'approved',
        effectiveRiskLevel,
        bypassSandbox,
        approvalAudit,
      };
    }

    async function executeWorkspaceToolCall(
      item: PreparedCall,
      gate: { effectiveRiskLevel: ToolRiskLevel; bypassSandbox: boolean; approvalAudit?: ToolApprovalAudit },
      options: {
        parallelGroupId?: string;
        parallelBatchSize?: number;
        emit: (ev: RunEvent) => void;
      }
    ): Promise<{ aborted: boolean; resultItem?: ToolResultItem }> {
      const { tc, parsedArgs, targetLabel, isCommandTool, sandboxPlanned } = item;
      const argsObj = parsedArgs ?? {};
      const { effectiveRiskLevel, bypassSandbox, approvalAudit } = gate;

      const willRunSandboxed = Boolean(sandboxPlanned && !bypassSandbox);
      const startedAt = Date.now();
      startedAtByCallId.set(tc.callId, startedAt);
      const compactTarget = targetLabel.length > 56 ? `${targetLabel.slice(0, 56)}…` : targetLabel;
      const runningSummaryLabel = `正在执行 ${compactTarget}`;
      persist({
        ...tc,
        status: 'running',
        summaryLabel: runningSummaryLabel,
        riskLevel: effectiveRiskLevel,
        sandboxed: isCommandTool ? willRunSandboxed : undefined,
        sandboxBackend: isCommandTool ? (willRunSandboxed ? sandboxCaps.backend : 'none') : undefined,
        approvalAudit,
        parallelGroupId: options.parallelGroupId,
        parallelBatchSize: options.parallelBatchSize,
      });
      options.emit({
        type: 'tool_call.started',
        runId,
        itemId: tc.id,
        callId: tc.callId,
        toolName: tc.toolName,
        summaryLabel: runningSummaryLabel,
        fullCommand: isCommandTool ? String(argsObj.command ?? '') : undefined,
        sandboxed: isCommandTool ? willRunSandboxed : undefined,
        sandboxBackend: isCommandTool ? (willRunSandboxed ? sandboxCaps.backend : 'none') : undefined,
        parallelGroupId: options.parallelGroupId,
        parallelBatchSize: options.parallelBatchSize,
      });

      let res: ToolExecutionOutput;
      try {
        if (signal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        const execPromise = executor.execute(tc.toolName, argsObj, {
          workspaceRoot,
          conversationId,
          callId: tc.callId,
          signal,
          sandboxPolicy,
          sandboxCapabilities: sandboxCaps,
          bypassSandbox,
          backgroundTasks,
          webSearch,
          documents,
          skills,
          mcp,
        });
        res = await new Promise<ToolExecutionOutput>((resolve, reject) => {
          if (signal.aborted) {
            execPromise.catch(() => {});
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          const onAbort = () => {
            execPromise.catch(() => {});
            reject(new DOMException('Aborted', 'AbortError'));
          };
          signal.addEventListener('abort', onAbort, { once: true });
          execPromise.then(
            (val) => {
              signal.removeEventListener('abort', onAbort);
              resolve(val);
            },
            (err) => {
              signal.removeEventListener('abort', onAbort);
              reject(err);
            }
          );
        });
      } catch (err) {
        if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return { aborted: true };
        }
        res = {
          outputText: `工具执行异常：${err instanceof Error ? err.message : String(err)}`,
          isError: true,
          summaryLabel: `执行失败 ${compactTarget}`,
        };
      }

      if (signal.aborted) {
        return { aborted: true };
      }

      startedAtByCallId.delete(tc.callId);
      const durationMs = Date.now() - startedAt;

      if (res.artifact) {
        options.emit({
          type: 'artifact.upserted',
          runId,
          artifact: res.artifact,
          callId: tc.callId,
          autoOpen: res.artifact.kind !== 'chart' && res.artifact.kind !== 'widget',
        });
      }

      if (res.isError) {
        persist({
          ...tc,
          status: 'failed',
          durationMs,
          summaryLabel: res.summaryLabel,
          riskLevel: effectiveRiskLevel,
          sandboxed: res.sandboxed,
          sandboxBackend: res.sandboxBackend,
          approvalAudit,
          backgroundTaskId: res.backgroundTaskId,
          parallelGroupId: options.parallelGroupId,
          parallelBatchSize: options.parallelBatchSize,
        });
        options.emit({
          type: 'tool_call.failed',
          runId,
          itemId: tc.id,
          callId: tc.callId,
          errorMessage: res.outputText,
          summaryLabel: res.summaryLabel,
          durationMs,
        });
      } else {
        persist({
          ...tc,
          status: 'completed',
          durationMs,
          summaryLabel: res.summaryLabel,
          artifactId: res.artifact?.id,
          fileChange: res.fileChange,
          riskLevel: effectiveRiskLevel,
          sandboxed: res.sandboxed,
          sandboxBackend: res.sandboxBackend,
          approvalAudit,
          backgroundTaskId: res.backgroundTaskId,
          parallelGroupId: options.parallelGroupId,
          parallelBatchSize: options.parallelBatchSize,
        });
        const previewLimit =
          tc.toolName === 'search_web' || tc.toolName === 'scrape_web' ? 32_000 : 8_000;
        const outputPreview =
          res.outputText.length > previewLimit
            ? `${res.outputText.slice(0, previewLimit)}\n…（输出已截断）`
            : res.outputText;
        options.emit({
          type: 'tool_call.completed',
          runId,
          itemId: tc.id,
          callId: tc.callId,
          durationMs,
          outputPreview,
          summaryLabel: res.summaryLabel,
          artifactId: res.artifact?.id,
          fileChange: res.fileChange,
          diffPreview: res.diffPreview,
          sandboxed: res.sandboxed,
          sandboxBackend: res.sandboxBackend,
          parallelGroupId: options.parallelGroupId,
          parallelBatchSize: options.parallelBatchSize,
          backgroundTaskId: res.backgroundTaskId,
        });
        if (res.focusUpdate) {
          options.emit({
            type: 'turn.focus_updated',
            runId,
            turnId: stepTurnId,
            callId: tc.callId,
            focus: res.focusUpdate,
          });
        }
        if (res.todoList) {
          options.emit({
            type: 'turn.todos_updated',
            runId,
            turnId: stepTurnId,
            callId: tc.callId,
            todoList: res.todoList,
          });
        }
      }

      return {
        aborted: false,
        resultItem: {
          id: `${stepTurnId}_res_${tc.callId}`,
          conversationId,
          turnId: stepTurnId,
          createdAt: new Date().toISOString(),
          type: 'tool_result',
          callId: tc.callId,
          toolName: tc.toolName,
          outputText: res.outputText,
          isError: res.isError,
          artifactId: res.artifact?.id,
          images: res.images && res.images.length > 0 ? res.images : undefined,
        },
      };
    }

    const batches = partitionToolCallsByConcurrency(preparedCalls);

    for (let batchIdx = 0; batchIdx < batches.length; batchIdx++) {
      const batch = batches[batchIdx]!;

      if (signal.aborted) {
        for (const fev of finalizeDanglingItems('工具调用已被用户手动中断，未完成执行。', 'cancelled')) {
          yield fev;
        }
        yield { type: 'run.cancelled', runId, conversationId };
        return;
      }

      // Parallel batch of 2+ shared, mounted, valid-args tool calls
      if (batch.mode === 'parallel' && batch.items.length > 1) {
        const parallelGroupId = `${stepTurnId}_pg_${batchIdx}`;
        const parallelBatchSize = batch.items.length;
        const semaphore = new ConcurrencySemaphore(maxParallelTools);
        const eventQueue = new AsyncEventQueue<RunEvent>();
        const orderedResults: Array<ToolResultItem | undefined> = new Array(batch.items.length);
        const inFlightPromises: Promise<void>[] = [];
        let abortedInGating = false;

        for (let i = 0; i < batch.items.length; i++) {
          if (signal.aborted) {
            abortedInGating = true;
            break;
          }

          const item = batch.items[i]!;
          const gateRes = yield* gateToolCall(item);
          for (const readyEv of eventQueue.drainReady()) {
            yield readyEv;
          }

          if (gateRes.outcome === 'aborted') {
            abortedInGating = true;
            break;
          }

          if (gateRes.outcome === 'rejected') {
            orderedResults[i] = gateRes.resultItem;
            continue;
          }

          const slotIndex = i;
          const workerPromise = (async () => {
            let acquired = false;
            try {
              await semaphore.acquire(signal);
              acquired = true;
              const execOutcome = await executeWorkspaceToolCall(item, gateRes, {
                parallelGroupId,
                parallelBatchSize,
                emit: (ev) => eventQueue.push(ev),
              });
              if (!execOutcome.aborted && execOutcome.resultItem) {
                orderedResults[slotIndex] = execOutcome.resultItem;
              }
            } catch (err) {
              if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
                return;
              }
              throw err;
            } finally {
              if (acquired) {
                semaphore.release();
              }
            }
          })();
          inFlightPromises.push(workerPromise);
        }

        void Promise.allSettled(inFlightPromises).finally(() => {
          eventQueue.close();
        });

        for await (const ev of eventQueue) {
          yield ev;
        }

        const settledWorkers = await Promise.allSettled(inFlightPromises);
        const workerError = settledWorkers.find(
          (r): r is PromiseRejectedResult => r.status === 'rejected'
        );
        if (workerError && !signal.aborted) {
          throw workerError.reason;
        }

        if (abortedInGating || signal.aborted) {
          // Commit any already-resolved results and seal unfinished slots in strict source order
          for (let i = 0; i < batch.items.length; i++) {
            const existing = orderedResults[i];
            if (existing) {
              persist(existing);
              continue;
            }
            const tc = batch.items[i]!.tc;
            const startedAt = startedAtByCallId.get(tc.callId);
            startedAtByCallId.delete(tc.callId);
            const durationMs =
              startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : tc.durationMs;
            const summaryLabel = tc.summaryLabel
              ? tc.summaryLabel.replace(/^正在执行\s*/, '已中断 ')
              : `已中断 ${tc.toolName}`;
            persist({
              ...tc,
              status: 'cancelled',
              summaryLabel,
              durationMs,
              parallelGroupId,
              parallelBatchSize,
            });
            const cancelMsg = '工具调用已被用户手动中断，未完成执行。';
            persist({
              id: `${stepTurnId}_res_${tc.callId}`,
              conversationId,
              turnId: stepTurnId,
              createdAt: new Date().toISOString(),
              type: 'tool_result',
              callId: tc.callId,
              toolName: tc.toolName,
              outputText: cancelMsg,
              isError: true,
            });
            yield {
              type: 'tool_call.failed',
              runId,
              itemId: tc.id,
              callId: tc.callId,
              errorMessage: cancelMsg,
              summaryLabel,
              durationMs,
            };
          }
          for (const fev of finalizeDanglingItems('工具调用已被用户手动中断，未完成执行。', 'cancelled')) {
            yield fev;
          }
          yield { type: 'run.cancelled', runId, conversationId };
          return;
        }

        // Persist all tool_result items in strict original assistant order
        for (let i = 0; i < batch.items.length; i++) {
          if (orderedResults[i]) {
            persist(orderedResults[i]!);
          }
        }
        continue;
      }

      // Serial barrier batch (single tool call, exclusive tool, or unmounted/invalid call)
      const item = batch.items[0]!;
      const tc = item.tc;

      if (!item.isMounted) {
        const errMessage = `当前模式未挂载工具「${tc.toolName}」，已拒绝执行。`;
        persist({ ...tc, status: 'rejected', summaryLabel: `未挂载 ${tc.toolName}` });
        yield {
          type: 'tool_call.failed',
          runId,
          itemId: tc.id,
          callId: tc.callId,
          errorMessage: errMessage,
          summaryLabel: `未挂载 ${tc.toolName}`,
        };
        const unavailableResult: ToolResultItem = {
          id: `${stepTurnId}_res_${tc.callId}`,
          conversationId,
          turnId: stepTurnId,
          createdAt: new Date().toISOString(),
          type: 'tool_result',
          callId: tc.callId,
          toolName: tc.toolName,
          outputText: `${errMessage} 请不要再尝试调用未挂载的工具；如需使用本地工作区或任务工具，请提示用户切换到「自主任务」模式。`,
          isError: true,
        };
        persist(unavailableResult);
        continue;
      }

      if (!item.parsedArgs || item.argsParseError) {
        const errMessage = item.argsParseError ?? '工具参数无效';
        persist({ ...tc, status: 'failed' });
        yield {
          type: 'tool_call.failed',
          runId,
          itemId: tc.id,
          callId: tc.callId,
          errorMessage: errMessage,
        };
        const invalidArgsResult: ToolResultItem = {
          id: `${stepTurnId}_res_${tc.callId}`,
          conversationId,
          turnId: stepTurnId,
          createdAt: new Date().toISOString(),
          type: 'tool_result',
          callId: tc.callId,
          toolName: tc.toolName,
          outputText: `${errMessage} 请修正后重新以合法 JSON 对象格式调用该工具。`,
          isError: true,
        };
        persist(invalidArgsResult);
        continue;
      }

      const gateRes = yield* gateToolCall(item);
      if (gateRes.outcome === 'aborted') {
        for (const fev of finalizeDanglingItems('工具调用已被用户手动中断，未完成执行。', 'cancelled')) {
          yield fev;
        }
        yield { type: 'run.cancelled', runId, conversationId };
        return;
      }
      if (gateRes.outcome === 'rejected') {
        persist(gateRes.resultItem);
        continue;
      }

      const { effectiveRiskLevel, approvalAudit } = gateRes;

      if (tc.toolName === 'ask_user_question') {
        const norm = normalizeAskQuestionSpec(item.parsedArgs);
        if (!norm.ok || !questionGate) {
          const errMessage = !norm.ok
            ? norm.error
            : '当前运行环境未挂载用户提问通道（questionGate），无法向用户提问。';
          const failLabel = !norm.ok ? '提问参数无效' : '提问服务不可用';
          persist({
            ...tc,
            status: 'failed',
            summaryLabel: failLabel,
            riskLevel: effectiveRiskLevel,
            approvalAudit,
          });
          yield {
            type: 'tool_call.failed',
            runId,
            itemId: tc.id,
            callId: tc.callId,
            errorMessage: errMessage,
            summaryLabel: failLabel,
          };
          const errResult: ToolResultItem = {
            id: `${stepTurnId}_res_${tc.callId}`,
            conversationId,
            turnId: stepTurnId,
            createdAt: new Date().toISOString(),
            type: 'tool_result',
            callId: tc.callId,
            toolName: tc.toolName,
            outputText: errMessage,
            isError: true,
          };
          persist(errResult);
          continue;
        }

        const spec = norm.value;
        const questionId = `q_${runId}_${tc.callId}`;
        const startedAt = Date.now();
        startedAtByCallId.set(tc.callId, startedAt);
        const waitingLabel = spec.title
          ? `等待回答 · ${spec.title}`
          : `等待用户回答（${spec.questions.length} 题）`;
        persist({
          ...tc,
          status: 'awaiting_input',
          summaryLabel: waitingLabel,
          riskLevel: effectiveRiskLevel,
          approvalAudit,
        });
        yield {
          type: 'tool_call.started',
          runId,
          itemId: tc.id,
          callId: tc.callId,
          toolName: tc.toolName,
          summaryLabel: waitingLabel,
        };
        yield {
          type: 'question.required',
          runId,
          question: {
            questionId,
            runId,
            callId: tc.callId,
            spec,
          },
        };

        let resolution: UserQuestionResolution;
        try {
          resolution = await questionGate.waitForAnswer(questionId, signal);
        } catch (err) {
          if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
            for (const fev of finalizeDanglingItems('工具调用已被用户手动中断，未完成执行。', 'cancelled')) {
              yield fev;
            }
            yield { type: 'run.cancelled', runId, conversationId };
            return;
          }
          throw err;
        }

        if (signal.aborted) {
          for (const fev of finalizeDanglingItems('工具调用已被用户手动中断，未完成执行。', 'cancelled')) {
            yield fev;
          }
          yield { type: 'run.cancelled', runId, conversationId };
          return;
        }

        startedAtByCallId.delete(tc.callId);
        const durationMs = Date.now() - startedAt;
        yield {
          type: 'question.resolved',
          runId,
          questionId,
          resolution,
        };

        const outputText = formatQuestionResolutionForModel(spec, resolution);
        const answeredCount = resolution.answers.filter(
          (a) => a.selectedOptions.length > 0 || Boolean(a.customText?.trim())
        ).length;
        const doneLabel =
          resolution.status === 'skipped'
            ? '已跳过提问'
            : answeredCount > 0
              ? `已回答 ${answeredCount} 个问题`
              : '已提交回答';

        persist({
          ...tc,
          status: 'completed',
          durationMs,
          summaryLabel: doneLabel,
          riskLevel: effectiveRiskLevel,
          approvalAudit,
        });
        yield {
          type: 'tool_call.completed',
          runId,
          itemId: tc.id,
          callId: tc.callId,
          durationMs,
          outputPreview: outputText,
          summaryLabel: doneLabel,
        };
        const questionResultItem: ToolResultItem = {
          id: `${stepTurnId}_res_${tc.callId}`,
          conversationId,
          turnId: stepTurnId,
          createdAt: new Date().toISOString(),
          type: 'tool_result',
          callId: tc.callId,
          toolName: tc.toolName,
          outputText,
          isError: false,
        };
        persist(questionResultItem);
        continue;
      }

      const serialQueue = new AsyncEventQueue<RunEvent>();
      const serialPromise = executeWorkspaceToolCall(item, gateRes, {
        emit: (ev) => serialQueue.push(ev),
      }).finally(() => {
        serialQueue.close();
      });

      for await (const ev of serialQueue) {
        yield ev;
      }

      const execOutcome = await serialPromise;
      if (execOutcome.aborted || signal.aborted) {
        for (const fev of finalizeDanglingItems('工具调用已被用户手动中断，未完成执行。', 'cancelled')) {
          yield fev;
        }
        yield { type: 'run.cancelled', runId, conversationId };
        return;
      }
      if (execOutcome.resultItem) {
        persist(execOutcome.resultItem);
      }
    }
  }

  if (signal.aborted) {
    yield { type: 'run.cancelled', runId, conversationId };
    return;
  }

  // Reached maxSteps while still calling tools: run one final wrap-up turn with
  // `tools` still declared + `toolChoice: 'none'` (keeps provider tool-schema templates
  // valid so DeepSeek / chat-compat relays do NOT leak raw `<｜DSML｜calls>` tokens)
  // plus an ephemeral trailing user directive telling the model to stop and summarize.
  const wrapUpTurnId = `${turnId}_wrapup`;
  const wrapItemsById = new Map<string, ConversationItem>();
  const wrapUpDirective: ConversationItem = {
    id: `${wrapUpTurnId}_directive`,
    conversationId,
    turnId: wrapUpTurnId,
    createdAt: new Date().toISOString(),
    type: 'user_message',
    text: `[系统提示] 本轮已达到单轮工具调用步数上限（${maxSteps} 步），当前已禁止继续调用任何工具。请直接用清晰的 Markdown 向用户总结：1）已完成的工作与关键结果；2）尚未完成的部分与建议的下一步。不要输出任何工具调用指令或 DSML/XML 标签。`,
    attachmentIds: [],
  };
  const wrapUpItems = [
    ...pruneOldToolResultImages(sliceEffectiveContextItems(history)),
    wrapUpDirective,
  ];

  let wrapRawText = '';
  let wrapEmittedLen = 0;
  let wrapHitLeak = false;
  let wrapAssistantItemId: string | null = null;
  let wrapEmittedProse = '';

  for await (const ev of streamStepWithRetry(
    {
      runId,
      conversationId,
      turnId: wrapUpTurnId,
      provider,
      model,
      credentials,
      systemPrompt: `${systemPrompt}\n\n[System Note] Tool step limit (${maxSteps}) reached. Tool calling is disabled for this turn; summarize completed work and next steps in plain Markdown.`,
      items: wrapUpItems,
      tools,
      toolChoice: 'none',
      thinkingEffort,
      signal,
    },
    true
  )) {
    if (ev.type === 'run.started' || ev.type === 'run.completed') {
      continue;
    }
    if (ev.type === 'tool_call.arguments_delta') {
      continue;
    }
    if (ev.type === 'item.added') {
      if (ev.item.type === 'tool_call') {
        continue;
      }
      flushDirtyItems({ streaming: false });
      wrapItemsById.set(ev.item.id, ev.item);
      if (ev.item.type === 'assistant_message') {
        wrapAssistantItemId = ev.item.id;
      }
      persist(ev.item);
      yield ev;
      continue;
    }
    if (ev.type === 'reasoning.delta') {
      const cur = wrapItemsById.get(ev.itemId);
      if (cur?.type === 'reasoning') {
        const updated = { ...cur, text: cur.text + ev.delta };
        wrapItemsById.set(ev.itemId, updated);
        persistDelta(updated);
      }
      yield ev;
      continue;
    }
    if (ev.type === 'reasoning.completed') {
      flushDirtyItems({ streaming: false });
      yield ev;
      continue;
    }
    if (ev.type === 'text.delta') {
      wrapAssistantItemId = ev.itemId;
      if (wrapHitLeak) {
        continue;
      }
      wrapRawText += ev.delta;
      const { end, hitLeakedMarkup } = computeSafeStreamFlushEnd(
        wrapRawText,
        Math.max(0, wrapEmittedLen - 32)
      );
      if (hitLeakedMarkup) {
        wrapHitLeak = true;
      }
      if (end > wrapEmittedLen) {
        const cleanDelta = wrapRawText.slice(wrapEmittedLen, end);
        wrapEmittedLen = end;
        wrapEmittedProse += cleanDelta;
        const cur = wrapItemsById.get(ev.itemId);
        if (cur?.type === 'assistant_message') {
          const updated = { ...cur, text: cur.text + cleanDelta };
          wrapItemsById.set(ev.itemId, updated);
          persistDelta(updated);
        }
        yield { ...ev, delta: cleanDelta };
      }
      continue;
    }
    if (ev.type === 'run.error' || ev.type === 'run.cancelled') {
      flushDirtyItems({ streaming: false });
      yield ev;
      return;
    }
    yield ev;
  }

  // Flush any safe tail held back during partial `<` check
  if (!wrapHitLeak && wrapAssistantItemId && wrapRawText.length > wrapEmittedLen) {
    const tailDelta = wrapRawText.slice(wrapEmittedLen);
    wrapEmittedProse += tailDelta;
    const cur = wrapItemsById.get(wrapAssistantItemId);
    if (cur?.type === 'assistant_message') {
      const updated = { ...cur, text: cur.text + tailDelta };
      wrapItemsById.set(wrapAssistantItemId, updated);
      persist(updated);
    }
    yield { type: 'text.delta', runId, itemId: wrapAssistantItemId, delta: tailDelta };
  }

  flushDirtyItems({ streaming: false });

  if (signal.aborted) {
    yield { type: 'run.cancelled', runId, conversationId };
    return;
  }

  // If the model still produced no usable summary (e.g. relay emitted only leaked DSML),
  // emit a clean human-readable wrap-up notice so the user never sees blank/broken output.
  if (wrapEmittedProse.trim().length === 0) {
    const fallbackText = `已达到本轮工具调用步数上限（${maxSteps} 步），以上工具步骤均已执行完毕。如需继续执行剩余检查或操作，请回复「继续」。`;
    const fallbackItemId = wrapAssistantItemId ?? `${wrapUpTurnId}_fallback`;
    if (!wrapItemsById.has(fallbackItemId)) {
      const emptyFallbackItem: ConversationItem = {
        id: fallbackItemId,
        conversationId,
        turnId: wrapUpTurnId,
        createdAt: new Date().toISOString(),
        type: 'assistant_message',
        text: '',
        status: 'streaming',
        modelId: model.id,
      };
      wrapItemsById.set(fallbackItemId, emptyFallbackItem);
      persist(emptyFallbackItem);
      yield { type: 'item.added', runId, item: emptyFallbackItem };
    }
    const cur = wrapItemsById.get(fallbackItemId);
    if (cur?.type === 'assistant_message') {
      persist({ ...cur, text: fallbackText, status: 'completed' });
    }
    yield { type: 'text.delta', runId, itemId: fallbackItemId, delta: fallbackText };
  } else if (wrapAssistantItemId) {
    const cur = wrapItemsById.get(wrapAssistantItemId);
    if (cur?.type === 'assistant_message' && cur.status === 'streaming') {
      persist({ ...cur, status: 'completed' });
    }
  }

  yield { type: 'run.completed', runId, conversationId, finishReason: 'tool_limit' };
  } catch (err) {
    if (signal.aborted || (err instanceof Error && err.name === 'AbortError' && !isTimeoutError(err))) {
      for (const fev of finalizeDanglingItems('工具调用已被用户手动中断，未完成执行。', 'cancelled')) {
        yield fev;
      }
      yield { type: 'run.cancelled', runId, conversationId };
      return;
    }
    const errMsg = formatFriendlyNetworkError(err);
    for (const fev of finalizeDanglingItems(`工具调用因执行异常中止：${errMsg}`, 'failed')) {
      yield fev;
    }
    yield {
      type: 'run.error',
      runId,
      conversationId,
      code: 'network',
      message: errMsg,
      retryable: isRetryableNetworkError(err, signal),
    };
  } finally {
    // Safety net even if the caller terminates the async generator early (e.g. `.return()`):
    // never leave unterminated tool calls or streaming items persisted in storage.
    finalizeDanglingItems('工具调用已被中断，未完成执行。', 'cancelled');
    flushDirtyItems({ streaming: false });
  }
}
