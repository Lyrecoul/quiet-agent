import { describe, expect, it } from 'vitest';
import type { ConversationItem } from '../protocol/items.js';
import type { ModelDefinition, ProviderConfig } from '../protocol/models.js';
import type { ProviderAdapter, ProviderStreamRequest } from '../providers/adapter.js';
import { PendingApprovalRegistry, runAgentLoop } from '../runtime/agent-loop.js';
import {
  buildContextUsageSnapshot,
  compactConversationHistory,
  findCompactionSplit,
  sliceEffectiveContextItems,
} from './compaction.js';

const TEST_PROVIDER: ProviderConfig = {
  id: 'deepseek',
  name: 'DeepSeek',
  protocol: 'openai-chat-compat',
  authMode: 'api_key',
  baseUrl: 'https://api.deepseek.com/v1',
  enabled: true,
  hasStoredSecret: true,
};

const TEST_MODEL: ModelDefinition = {
  id: 'deepseek-chat',
  providerId: 'deepseek',
  protocol: 'openai-chat-compat',
  displayName: 'DeepSeek V4',
  contextWindowTokens: 16_000,
  contextLabel: '16K',
  defaultEffort: 'medium',
  supportedEfforts: ['none', 'low', 'medium', 'high'],
  capabilitiesSummary: '深度思考 · 工具调用',
  capabilities: {
    vision: false,
    tools: true,
    reasoning: true,
    promptCaching: true,
  },
  pinned: false,
  enabled: true,
};

function makeTurn(turnIdx: number, bodySize = 600): ConversationItem[] {
  const turnId = `turn_${turnIdx}`;
  const now = new Date(1700000000000 + turnIdx * 1000).toISOString();
  return [
    {
      id: `${turnId}_u`,
      conversationId: 'conv_1',
      turnId,
      createdAt: now,
      type: 'user_message',
      text: `第 ${turnIdx} 轮问题：请帮我分析模块 ${turnIdx} 的架构与实现细节。${'分析上下文背景 '.repeat(Math.ceil(bodySize / 20))}`,
      attachmentIds: [],
    },
    {
      id: `${turnId}_a`,
      conversationId: 'conv_1',
      turnId,
      createdAt: now,
      type: 'assistant_message',
      text: `第 ${turnIdx} 轮结论：模块 ${turnIdx} 已经完成检查与验证。${'详细结论与实现说明 '.repeat(Math.ceil(bodySize / 16))}`,
      status: 'completed',
      modelId: 'deepseek-chat',
    },
  ];
}

function makeSummaryAdapter(summaryOutput: string, onStreamItems?: (items: ConversationItem[]) => void): ProviderAdapter {
  return {
    protocol: 'openai-chat-compat',
    async testConnection() {
      return { ok: true, latencyMs: 1, message: 'ok' };
    },
    async *stream(req: ProviderStreamRequest) {
      onStreamItems?.(req.items);
      const isCompactionCall = req.tools.length === 0 && req.systemPrompt.includes('上下文压缩引擎');
      const text = isCompactionCall ? summaryOutput : '已根据压缩后的上下文继续回答。';
      const itemId = `${req.turnId}_msg`;
      yield {
        type: 'run.started',
        runId: req.runId,
        conversationId: req.conversationId,
        turnId: req.turnId,
        modelId: req.model.id,
        timestamp: new Date().toISOString(),
      };
      yield {
        type: 'item.added',
        runId: req.runId,
        item: {
          id: itemId,
          conversationId: req.conversationId,
          turnId: req.turnId,
          createdAt: new Date().toISOString(),
          type: 'assistant_message',
          text: '',
          status: 'streaming',
          modelId: req.model.id,
        },
      };
      yield { type: 'text.delta', runId: req.runId, itemId, delta: text };
      yield {
        type: 'run.completed',
        runId: req.runId,
        conversationId: req.conversationId,
        finishReason: 'stop',
      };
    },
  };
}

describe('context compaction engine', () => {
  it('sliceEffectiveContextItems returns only items from the latest compaction boundary onward', () => {
    const items: ConversationItem[] = [
      ...makeTurn(1, 200),
      {
        id: 'compact_1',
        conversationId: 'conv_1',
        turnId: 'compact_1',
        createdAt: new Date().toISOString(),
        type: 'compaction',
        summaryText: '旧摘要 1',
        tokensBefore: 1000,
        tokensAfter: 120,
      },
      ...makeTurn(2, 200),
      {
        id: 'compact_2',
        conversationId: 'conv_1',
        turnId: 'compact_2',
        createdAt: new Date().toISOString(),
        type: 'compaction',
        summaryText: '最新摘要 2',
        tokensBefore: 1500,
        tokensAfter: 180,
      },
      ...makeTurn(3, 200),
    ];

    const effective = sliceEffectiveContextItems(items);
    expect(effective[0]?.id).toBe('compact_2');
    expect(effective.some((i) => i.turnId === 'turn_1')).toBe(false);
    expect(effective.some((i) => i.turnId === 'turn_2')).toBe(false);
    expect(effective.some((i) => i.turnId === 'turn_3')).toBe(true);
  });

  it('findCompactionSplit preserves the latest 2 turns verbatim and refuses tiny histories', () => {
    const tiny = makeTurn(1, 20);
    expect(findCompactionSplit(tiny)).toBeNull();

    const fiveTurns = [
      ...makeTurn(1, 600),
      ...makeTurn(2, 600),
      ...makeTurn(3, 600),
      ...makeTurn(4, 600),
      ...makeTurn(5, 600),
    ];
    const plan = findCompactionSplit(fiveTurns, { preserveRecentTurns: 2 });
    expect(plan).not.toBeNull();
    expect(plan!.compactedTurns).toBe(3);
    expect(plan!.preservedRecentItems[0]?.turnId).toBe('turn_4');
    expect(plan!.preservedRecentItems.some((i) => i.turnId === 'turn_5')).toBe(true);
  });

  it('compactConversationHistory summarizes older turns via model stream and reduces effective tokens', async () => {
    const items = [
      ...makeTurn(1, 1000),
      ...makeTurn(2, 1000),
      ...makeTurn(3, 1000),
      ...makeTurn(4, 600),
      ...makeTurn(5, 600),
    ];
    const adapter = makeSummaryAdapter('### 摘要\n- 已完成模块 1~3 的架构检查与验证。');

    const beforeUsage = buildContextUsageSnapshot({
      items,
      modelContextWindow: TEST_MODEL.contextWindowTokens,
    });

    const outcome = await compactConversationHistory({
      conversationId: 'conv_1',
      items,
      provider: TEST_PROVIDER,
      model: TEST_MODEL,
      credentials: { mode: 'api_key', apiKey: 'sk-test' },
      adapter,
    });

    expect(outcome.status).toBe('ok');
    if (outcome.status !== 'ok') return;
    expect(outcome.compactionItem.strategy).toBe('model_summary');
    expect(outcome.compactionItem.compactedTurns).toBe(3);
    expect(outcome.usage.historyTokens).toBeLessThan(beforeUsage.historyTokens);

    // Persisted history keeps all original turns plus the inserted CompactionItem right before turn_4
    expect(outcome.nextItems.length).toBe(items.length + 1);
    const effectiveAfter = sliceEffectiveContextItems(outcome.nextItems);
    expect(effectiveAfter[0]?.type).toBe('compaction');
    expect(effectiveAfter.some((i) => i.turnId === 'turn_1')).toBe(false);
    expect(effectiveAfter.some((i) => i.turnId === 'turn_4')).toBe(true);
    expect(effectiveAfter.some((i) => i.turnId === 'turn_5')).toBe(true);
  });

  it('runAgentLoop automatically compacts when context crosses threshold and sends sliced history', async () => {
    const bigHistory: ConversationItem[] = [
      ...makeTurn(1, 5000),
      ...makeTurn(2, 5000),
      ...makeTurn(3, 5000),
      ...makeTurn(4, 2000),
      {
        id: 'turn_5_u',
        conversationId: 'conv_1',
        turnId: 'turn_5',
        createdAt: new Date().toISOString(),
        type: 'user_message',
        text: '基于前面的分析，给我最终建议。',
        attachmentIds: [],
      },
    ];

    let capturedMainCallItems: ConversationItem[] = [];
    let replacedHistory: ConversationItem[] | null = null;
    const adapter = makeSummaryAdapter('### 核心摘要\n- 前 3 轮已完成模块 1~3 调研。', (sentItems) => {
      if (sentItems.some((i) => i.id === 'turn_5_u')) {
        capturedMainCallItems = sentItems;
      }
    });

    const events = [];
    for await (const ev of runAgentLoop({
      runId: 'run_auto_compact',
      conversationId: 'conv_1',
      turnId: 'turn_5',
      provider: TEST_PROVIDER,
      model: { ...TEST_MODEL, contextWindowTokens: 12_000 },
      credentials: { mode: 'api_key', apiKey: 'sk-test' },
      adapter,
      systemPrompt: 'You are Quiet Agent.',
      initialHistory: bigHistory,
      thinkingEffort: null,
      permissionPreset: 'default',
      approvalGate: new PendingApprovalRegistry(),
      autoCompact: true,
      autoCompactThreshold: 0.5,
      signal: new AbortController().signal,
      onReplaceHistory: (next) => {
        replacedHistory = next;
      },
    })) {
      events.push(ev);
    }

    const compactEvent = events.find((e) => e.type === 'context.compacted');
    expect(compactEvent).toBeDefined();
    expect(replacedHistory).not.toBeNull();
    // Main model stream call should start from the new compaction item, NOT turn_1
    expect(capturedMainCallItems[0]?.type).toBe('compaction');
    expect(capturedMainCallItems.some((i) => i.turnId === 'turn_1')).toBe(false);
    expect(capturedMainCallItems.some((i) => i.id === 'turn_5_u')).toBe(true);
  });
});
