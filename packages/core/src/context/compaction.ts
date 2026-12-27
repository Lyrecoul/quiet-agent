import type { ContextUsageSnapshot } from '../protocol/domain.js';
import type { CompactionItem, ConversationItem } from '../protocol/items.js';
import type { ModelDefinition, ProviderConfig } from '../protocol/models.js';
import type { ProviderAdapter, ResolvedCredentials } from '../providers/adapter.js';
import type { LocalToolDefinition } from '../tools/types.js';
import { DEFAULT_COMPACTION_SYSTEM_PROMPT } from '../prompts/system-prompts.js';
import { createLinkedAbortController, pickMinimalThinkingEffort } from '../shared/http.js';

export const DEFAULT_AUTO_COMPACT_THRESHOLD = 0.8;
export const DEFAULT_AUTO_COMPACT_MIN_HISTORY_TOKENS = 4_000;
export const DEFAULT_MANUAL_MIN_TOKENS_TO_COMPACT = 320;

/**
 * Estimates token count for mixed CJK + ASCII/code text without external tokenizer dependencies.
 * CJK characters average ~0.7 tokens/char; ASCII/Latin/code averages ~0.28 tokens/char.
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.max(1, Math.ceil(cjk / 1.4 + other / 3.6));
}

/**
 * Estimates the outbound prompt token footprint of a single ConversationItem.
 */
export function estimateItemTokens(item: ConversationItem): number {
  switch (item.type) {
    case 'user_message': {
      let total = estimateTextTokens(item.text) + 6;
      if (item.quotedReply?.excerpt) {
        total += estimateTextTokens(item.quotedReply.excerpt) + 12;
      }
      if (item.attachments && item.attachments.length > 0) {
        for (const att of item.attachments) {
          if (att.textContent) {
            total += estimateTextTokens(att.textContent) + 18;
            if (att.pageImages && att.pageImages.length > 0) {
              total += att.pageImages.length * 1_100;
            } else if (att.documentMeta?.inlinedImagePages && att.documentMeta.inlinedImagePages.length > 0) {
              total += att.documentMeta.inlinedImagePages.length * 1_100;
            }
          } else if (att.textBlobId) {
            total += Math.max(40, att.estimatedTokens || 40);
          } else if (att.imageDataUrl || att.imageBlobId || att.kind === 'image') {
            total += Math.max(800, att.estimatedTokens || 1_100);
          } else {
            total += 40;
          }
        }
      }
      return total;
    }
    case 'assistant_message':
      return estimateTextTokens(item.text) + 6;
    case 'tool_call':
      return estimateTextTokens(item.toolName) + estimateTextTokens(item.argumentsJson) + 16;
    case 'tool_result':
      return estimateTextTokens(item.outputText) + 12 + (item.images?.length ?? 0) * 1_100;
    case 'compaction':
      return estimateTextTokens(item.summaryText) + 14;
    case 'reasoning':
      // Reasoning traces are normally not re-sent to the model except opaque tokens
      return item.providerOpaque ? 48 : 0;
  }
}

export function estimateSystemAndToolsTokens(
  systemPrompt?: string,
  tools?: readonly LocalToolDefinition[]
): number {
  let total = systemPrompt ? estimateTextTokens(systemPrompt) + 24 : 320;
  if (tools && tools.length > 0) {
    for (const tool of tools) {
      total +=
        estimateTextTokens(tool.name) +
        estimateTextTokens(tool.description) +
        estimateTextTokens(JSON.stringify(tool.parameters)) +
        18;
    }
  }
  return total;
}

/**
 * Slices persisted conversation history to the active effective context window:
 * everything starting from the latest `CompactionItem` boundary onward.
 * Older items before the latest compaction remain persisted for UI display,
 * while LLM adapters only receive `[latestCompaction, ...newerItems]`.
 */
export function sliceEffectiveContextItems(items: readonly ConversationItem[]): ConversationItem[] {
  let lastCompactionIdx = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]?.type === 'compaction') {
      lastCompactionIdx = i;
      break;
    }
  }
  return lastCompactionIdx === -1 ? [...items] : items.slice(lastCompactionIdx);
}

export function estimateEffectiveHistoryTokens(items: readonly ConversationItem[]): number {
  const effective = sliceEffectiveContextItems(items);
  let total = 0;
  for (const item of effective) {
    total += estimateItemTokens(item);
  }
  return total;
}

export interface BuildContextUsageParams {
  items: readonly ConversationItem[];
  modelContextWindow: number;
  systemPrompt?: string;
  tools?: readonly LocalToolDefinition[];
  precomputedSystemAndToolsTokens?: number;
  attachmentsTokens?: number;
  cacheHitRatio?: number;
}

export function buildContextUsageSnapshot(params: BuildContextUsageParams): ContextUsageSnapshot {
  const historyTokens = estimateEffectiveHistoryTokens(params.items);
  const systemAndToolsTokens =
    params.precomputedSystemAndToolsTokens !== undefined
      ? params.items.length === 0 && !params.systemPrompt && !params.tools?.length
        ? 0
        : params.precomputedSystemAndToolsTokens
      : params.items.length === 0 && !params.systemPrompt && !params.tools?.length
        ? 0
        : estimateSystemAndToolsTokens(params.systemPrompt, params.tools);
  return {
    modelContextWindow: Math.max(4_096, params.modelContextWindow || 128_000),
    systemAndToolsTokens,
    historyTokens,
    attachmentsTokens: Math.max(0, params.attachmentsTokens ?? 0),
    cacheHitRatio: params.cacheHitRatio ?? (historyTokens > 0 ? 0.78 : 0),
  };
}

export function shouldAutoCompact(
  usage: ContextUsageSnapshot,
  thresholdRatio = DEFAULT_AUTO_COMPACT_THRESHOLD,
  minHistoryTokens = DEFAULT_AUTO_COMPACT_MIN_HISTORY_TOKENS
): boolean {
  const used = usage.systemAndToolsTokens + usage.historyTokens + usage.attachmentsTokens;
  const ratio = used / Math.max(1, usage.modelContextWindow);
  return ratio >= thresholdRatio && usage.historyTokens >= minHistoryTokens;
}

export interface CompactionSplitPlan {
  effectiveStart: number;
  splitIndex: number;
  itemsToCompact: ConversationItem[];
  preservedRecentItems: ConversationItem[];
  compactedTurns: number;
  effectiveTokensBefore: number;
  compactSliceTokens: number;
}

export interface FindCompactionSplitOptions {
  /** Number of latest user turns to preserve verbatim when enough turns exist. Defaults to 2. */
  preserveRecentTurns?: number;
  /** Minimum tokens in the compacted slice required to proceed. */
  minTokensToCompact?: number;
  /** When true (mid-turn auto-compaction), never drop the active trailing user turn. */
  automatic?: boolean;
}

/**
 * Determines the safest turn-aligned boundary at which to insert a new `CompactionItem`.
 * Never splits mid-turn or between a `tool_call` and its matching `tool_result`.
 */
export function findCompactionSplit(
  items: readonly ConversationItem[],
  options: FindCompactionSplitOptions = {}
): CompactionSplitPlan | null {
  const preserveRecentTurns = options.preserveRecentTurns ?? 2;
  const minTokensToCompact = options.minTokensToCompact ?? DEFAULT_MANUAL_MIN_TOKENS_TO_COMPACT;

  let lastCompactionIdx = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]?.type === 'compaction') {
      lastCompactionIdx = i;
      break;
    }
  }
  const effectiveStart = lastCompactionIdx === -1 ? 0 : lastCompactionIdx;
  const effectiveItems = items.slice(effectiveStart);
  if (effectiveItems.length === 0) return null;

  // Compute per-item token estimates once to avoid repeated scans
  const effectiveItemTokens = effectiveItems.map((it) => estimateItemTokens(it));
  let effectiveTokensBefore = 0;
  for (const t of effectiveItemTokens) effectiveTokensBefore += t;

  // Locate user_message turn boundaries within the effective window
  const userOffsets: number[] = [];
  for (let i = effectiveStart; i < items.length; i++) {
    if (items[i]?.type === 'user_message') {
      userOffsets.push(i);
    }
  }

  // Nothing new since last compaction
  if (userOffsets.length === 0) return null;

  const sumTokenRange = (fromIdx: number, toIdx: number): number => {
    let total = 0;
    const startRel = fromIdx - effectiveStart;
    const endRel = toIdx - effectiveStart;
    for (let k = startRel; k < endRel; k++) {
      total += effectiveItemTokens[k] ?? 0;
    }
    return total;
  };

  let splitIndex = -1;
  let compactedTurns = 0;

  if (userOffsets.length > preserveRecentTurns) {
    splitIndex = userOffsets[userOffsets.length - preserveRecentTurns]!;
    compactedTurns = userOffsets.length - preserveRecentTurns;
  } else if (userOffsets.length >= 2) {
    // Only 2 turns (or <= preserveRecentTurns): try preserving just the most recent turn
    const candidateSplit = userOffsets[userOffsets.length - 1]!;
    const candidateSliceTokens = sumTokenRange(effectiveStart, candidateSplit);
    if (candidateSliceTokens >= minTokensToCompact) {
      splitIndex = candidateSplit;
      compactedTurns = userOffsets.length - 1;
    } else if (!options.automatic && effectiveTokensBefore >= Math.max(minTokensToCompact * 2, 800)) {
      // Latest turn itself holds heavy tool output; manual compaction compacts up to end
      splitIndex = items.length;
      compactedTurns = userOffsets.length;
    }
  } else if (!options.automatic) {
    // Single turn in effective window: only compact manually at idle end-of-turn
    if (effectiveTokensBefore >= Math.max(minTokensToCompact * 2, 700)) {
      splitIndex = items.length;
      compactedTurns = 1;
    }
  }

  if (splitIndex <= effectiveStart) return null;
  if (options.automatic && splitIndex >= items.length) return null;

  const itemsToCompact = items.slice(effectiveStart, splitIndex);
  const preservedRecentItems = items.slice(splitIndex);
  const compactSliceTokens = sumTokenRange(effectiveStart, splitIndex);

  if (compactSliceTokens < minTokensToCompact) {
    return null;
  }

  // Ensure we are actually folding at least one non-compaction item
  const hasRealContent = itemsToCompact.some((it) => it.type !== 'compaction');
  if (!hasRealContent) return null;

  return {
    effectiveStart,
    splitIndex,
    itemsToCompact,
    preservedRecentItems,
    compactedTurns,
    effectiveTokensBefore,
    compactSliceTokens,
  };
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.68);
  const tail = maxChars - head;
  return `${text.slice(0, head)}\n...[已省略 ${text.length - maxChars} 字符]...\n${text.slice(-tail)}`;
}

/**
 * Formats older conversation items into a dense transcript suitable for summarization.
 */
export function formatItemsForCompactionPrompt(
  items: readonly ConversationItem[],
  maxTotalChars = 48_000
): string {
  const lines: string[] = [];
  for (const item of items) {
    switch (item.type) {
      case 'compaction':
        lines.push(`### [既有上下文摘要]\n${clipText(item.summaryText, 4000)}`);
        break;
      case 'user_message': {
        const attNotes =
          item.attachments && item.attachments.length > 0
            ? `\n[附件: ${item.attachments
                .map((a) =>
                  a.textContent
                    ? `${a.name} (${clipText(a.textContent, 800)})`
                    : `${a.name} (${a.mimeType})`
                )
                .join('; ')}]`
            : '';
        const quoteNote = item.quotedReply?.excerpt
          ? `[引用回复: ${clipText(item.quotedReply.excerpt, 400)}]\n`
          : '';
        lines.push(`### 用户\n${quoteNote}${clipText(item.text, 3000)}${attNotes}`);
        break;
      }
      case 'assistant_message':
        if (item.text.trim()) {
          lines.push(`### 助手\n${clipText(item.text, 3500)}`);
        }
        break;
      case 'tool_call':
        lines.push(`- [调用工具] ${item.toolName}(${clipText(item.argumentsJson || '{}', 360)})`);
        break;
      case 'tool_result':
        lines.push(
          `- [工具结果 ${item.toolName}${item.isError ? ' · 失败' : ''}] ${clipText(item.outputText, 1200)}`
        );
        break;
      case 'reasoning':
        break;
    }
  }
  const joined = lines.join('\n\n');
  return clipText(joined, maxTotalChars);
}

/**
 * Offline deterministic extractive fallback summary (for fixture mode or if summarizer returns empty).
 */
export function buildExtractiveFallbackSummary(items: readonly ConversationItem[]): string {
  const priorSummaries: string[] = [];
  const userGoals: string[] = [];
  const assistantNotes: string[] = [];
  const toolsUsed = new Set<string>();

  for (const item of items) {
    if (item.type === 'compaction' && item.summaryText.trim()) {
      priorSummaries.push(clipText(item.summaryText.trim(), 500));
    } else if (item.type === 'user_message' && item.text.trim()) {
      userGoals.push(clipText(item.text.trim().replace(/\s+/g, ' '), 160));
    } else if (item.type === 'assistant_message' && item.text.trim()) {
      assistantNotes.push(clipText(item.text.trim().replace(/\s+/g, ' '), 200));
    } else if (item.type === 'tool_call') {
      toolsUsed.add(item.summaryLabel ?? item.toolName);
    }
  }

  const sections: string[] = [];
  if (priorSummaries.length > 0) {
    sections.push(`**延续摘要**：${priorSummaries[priorSummaries.length - 1]}`);
  }
  if (userGoals.length > 0) {
    sections.push(
      `**历史请求（${userGoals.length} 轮）**：\n${userGoals.slice(-4).map((g) => `- ${g}`).join('\n')}`
    );
  }
  if (toolsUsed.size > 0) {
    sections.push(`**已执行工具**：${Array.from(toolsUsed).slice(0, 8).join('、')}`);
  }
  if (assistantNotes.length > 0) {
    sections.push(
      `**关键阶段结论**：\n${assistantNotes.slice(-3).map((n) => `- ${n}`).join('\n')}`
    );
  }
  return sections.join('\n\n') || '已压缩较早的对话记录。';
}

export interface CompactConversationParams {
  conversationId: string;
  items: readonly ConversationItem[];
  provider: ProviderConfig;
  model: ModelDefinition;
  credentials: ResolvedCredentials;
  adapter: ProviderAdapter;
  systemPrompt?: string;
  /** Optional custom system prompt used when invoking the model to summarize compacted history. */
  compactionSystemPrompt?: string;
  tools?: readonly LocalToolDefinition[];
  attachmentsTokens?: number;
  preserveRecentTurns?: number;
  minTokensToCompact?: number;
  automatic?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type CompactConversationOutcome =
  | {
      status: 'ok';
      compactionItem: CompactionItem;
      nextItems: ConversationItem[];
      usage: ContextUsageSnapshot;
    }
  | {
      status: 'limit';
      message: string;
      usage: ContextUsageSnapshot;
    };

/**
 * Performs real end-to-end context compaction for ANY provider:
 * 1. Computes a safe turn-aligned compaction boundary preserving recent turns verbatim.
 * 2. Uses OpenAI Responses native `/v1/responses/compact` when available, otherwise runs
 *    universal model-powered summarization via `adapter.stream()`, or deterministic extractive
 *    summarization in offline `fixture` mode.
 * 3. Inserts the resulting `CompactionItem` at the exact split boundary so UI retains full
 *    scrollable history while all subsequent model calls only send `[CompactionItem, ...recent]`.
 */
export async function compactConversationHistory(
  params: CompactConversationParams
): Promise<CompactConversationOutcome> {
  const {
    conversationId,
    items,
    provider,
    model,
    credentials,
    adapter,
    systemPrompt,
    compactionSystemPrompt,
    tools,
    attachmentsTokens = 0,
    preserveRecentTurns = 2,
    minTokensToCompact = DEFAULT_MANUAL_MIN_TOKENS_TO_COMPACT,
    automatic = false,
    timeoutMs = 45_000,
    signal,
  } = params;

  const precomputedSystemAndToolsTokens =
    items.length === 0 && !systemPrompt && !tools?.length
      ? 0
      : estimateSystemAndToolsTokens(systemPrompt, tools);

  const usageBefore = buildContextUsageSnapshot({
    items,
    modelContextWindow: model.contextWindowTokens,
    systemPrompt,
    tools,
    precomputedSystemAndToolsTokens,
    attachmentsTokens,
  });

  const plan = findCompactionSplit(items, { preserveRecentTurns, minTokensToCompact, automatic });
  if (!plan) {
    return {
      status: 'limit',
      message: '当前上下文已处于精简状态，暂无可压缩的历史对话',
      usage: usageBefore,
    };
  }

  const linked = createLinkedAbortController(signal, timeoutMs);

  let summaryText = '';
  let encryptedContent: string | undefined;
  let strategy: CompactionItem['strategy'] = 'extractive';

  try {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const hasAuth =
      provider.protocol === 'fixture' ||
      provider.authMode === 'none' ||
      Boolean(credentials.apiKey || credentials.accessToken);

    // Path A: Native OpenAI Responses `/v1/responses/compact`
    if (provider.protocol === 'openai-responses' && adapter.compact && hasAuth) {
      try {
        const res = await adapter.compact({
          provider,
          model,
          credentials,
          items: plan.itemsToCompact,
          signal: linked.signal,
        });
        summaryText = res.summaryText.trim();
        encryptedContent = res.encryptedContent;
        strategy = 'native';
      } catch (err) {
        if (signal?.aborted || (err instanceof Error && err.name === 'AbortError' && linked.signal.aborted)) {
          throw err;
        }
        // Fall through to universal model summary (e.g. compatible relays without `/responses/compact`)
      }
    }

    // Path B: Universal model-powered summarization (DeepSeek, OpenAI Chat Compat, Anthropic, Gemini, etc.)
    if (!summaryText && provider.protocol !== 'fixture' && hasAuth) {
      const transcript = formatItemsForCompactionPrompt(plan.itemsToCompact);
      const now = new Date().toISOString();
      const summaryRequestItem: ConversationItem = {
        id: `compact_req_${Date.now()}`,
        conversationId,
        turnId: `compact_req_${Date.now()}`,
        createdAt: now,
        type: 'user_message',
        text: `请将以下较早的对话记录压缩为高密度上下文摘要：\n\n${transcript}`,
        attachmentIds: [],
      };

      let collected = '';
      for await (const ev of adapter.stream({
        runId: `compact_run_${Date.now()}`,
        conversationId,
        turnId: `compact_turn_${Date.now()}`,
        provider,
        model,
        credentials,
        systemPrompt: compactionSystemPrompt?.trim() || DEFAULT_COMPACTION_SYSTEM_PROMPT,
        items: [summaryRequestItem],
        tools: [],
        thinkingEffort: model.capabilities.reasoning ? pickMinimalThinkingEffort(model) : null,
        signal: linked.signal,
      })) {
        if (ev.type === 'text.delta') {
          collected += ev.delta;
        } else if (ev.type === 'run.error') {
          throw new Error(ev.message);
        }
      }
      summaryText = collected.trim();
      if (summaryText) {
        strategy = 'model_summary';
      }
    }

    // Path C: Offline fixture / fallback extractive summary
    if (!summaryText) {
      summaryText = buildExtractiveFallbackSummary(plan.itemsToCompact);
      strategy = 'extractive';
    }
  } finally {
    linked.cleanup();
  }

  const now = new Date().toISOString();
  const compactId = `compact_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const summaryTokens = estimateTextTokens(summaryText) + 14;
  const preservedTokens = plan.preservedRecentItems.reduce(
    (sum, it) => sum + estimateItemTokens(it),
    0
  );
  const tokensAfter = summaryTokens + preservedTokens;

  // If compaction didn't actually save meaningful tokens (and wasn't native encrypted compaction),
  // avoid cluttering history with a bigger summary than the original messages.
  if (!encryptedContent && tokensAfter >= plan.effectiveTokensBefore) {
    return {
      status: 'limit',
      message: '当前历史消息已足够精炼，压缩后无法进一步缩减 Token',
      usage: usageBefore,
    };
  }

  const compactionItem: CompactionItem = {
    id: compactId,
    conversationId,
    turnId: compactId,
    createdAt: now,
    type: 'compaction',
    summaryText,
    tokensBefore: plan.effectiveTokensBefore,
    tokensAfter,
    compactedTurns: plan.compactedTurns,
    strategy,
    automatic,
    providerOpaque: encryptedContent
      ? {
          protocol: 'openai-responses',
          kind: 'compaction_encrypted_content',
          encryptedContent,
        }
      : undefined,
  };

  const nextItems: ConversationItem[] = [
    ...items.slice(0, plan.splitIndex),
    compactionItem,
    ...items.slice(plan.splitIndex),
  ];

  const usageAfter = buildContextUsageSnapshot({
    items: nextItems,
    modelContextWindow: model.contextWindowTokens,
    systemPrompt,
    tools,
    precomputedSystemAndToolsTokens,
    attachmentsTokens,
    cacheHitRatio: 0.85,
  });

  return {
    status: 'ok',
    compactionItem,
    nextItems,
    usage: usageAfter,
  };
}
