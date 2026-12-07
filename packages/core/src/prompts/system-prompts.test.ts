import { describe, expect, it } from 'vitest';
import {
  composeAgentSystemPrompt,
  countCustomizedSystemPrompts,
  DEFAULT_AGENT_CHAT_SYSTEM_PROMPT,
  DEFAULT_AGENT_TASK_SYSTEM_PROMPT,
  DEFAULT_COMPACTION_SYSTEM_PROMPT,
  DEFAULT_DECISION_SYSTEM_PROMPT,
  DEFAULT_TITLE_SYSTEM_PROMPT,
  isSystemPromptCustomized,
  normalizeSystemPromptSettings,
  resolveSystemPrompt,
  SYSTEM_PROMPT_SLOTS,
} from './system-prompts.js';
import { generateConversationTitle } from '../context/title-generation.js';
import { compactConversationHistory } from '../context/compaction.js';
import { evaluateWithDecisionModel } from '../policy/decision-model.js';
import type { ProviderAdapter, ProviderStreamRequest } from '../providers/adapter.js';
import type { ModelDefinition, ProviderConfig } from '../protocol/models.js';

const MOCK_PROVIDER: ProviderConfig = {
  id: 'openai',
  name: 'OpenAI',
  protocol: 'openai-responses',
  authMode: 'api_key',
  enabled: true,
  hasStoredSecret: true,
};

const MOCK_MODEL: ModelDefinition = {
  id: 'gpt-test',
  providerId: 'openai',
  protocol: 'openai-responses',
  displayName: 'GPT Test',
  contextWindowTokens: 128_000,
  contextLabel: '128K',
  capabilities: { vision: false, reasoning: false, tools: true, promptCaching: false, nativeCompaction: false },
  supportedEfforts: [],
  defaultEffort: null,
  capabilitiesSummary: '工具',
};

function makeCapturingAdapter(replyText: string): {
  adapter: ProviderAdapter;
  captured: ProviderStreamRequest[];
} {
  const captured: ProviderStreamRequest[] = [];
  const adapter: ProviderAdapter = {
    protocol: 'openai-responses',
    async testConnection() {
      return { ok: true, latencyMs: 5, message: 'ok' };
    },
    async *stream(req) {
      captured.push(req);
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
          id: `${req.turnId}_a`,
          conversationId: req.conversationId,
          turnId: req.turnId,
          createdAt: new Date().toISOString(),
          type: 'assistant_message',
          text: '',
          status: 'streaming',
          modelId: req.model.id,
        },
      };
      yield { type: 'text.delta', runId: req.runId, itemId: `${req.turnId}_a`, delta: replyText };
      yield {
        type: 'run.completed',
        runId: req.runId,
        conversationId: req.conversationId,
        finishReason: 'stop',
      };
    },
  };
  return { adapter, captured };
}

describe('System prompts management', () => {
  it('resolves built-in defaults when overrides are absent or whitespace-only', () => {
    expect(SYSTEM_PROMPT_SLOTS).toHaveLength(5);
    expect(resolveSystemPrompt(undefined, 'agentTask')).toBe(DEFAULT_AGENT_TASK_SYSTEM_PROMPT);
    expect(resolveSystemPrompt(undefined, 'agentChat')).toBe(DEFAULT_AGENT_CHAT_SYSTEM_PROMPT);
    expect(resolveSystemPrompt(undefined, 'titleGeneration')).toBe(DEFAULT_TITLE_SYSTEM_PROMPT);
    expect(resolveSystemPrompt(undefined, 'contextCompaction')).toBe(DEFAULT_COMPACTION_SYSTEM_PROMPT);
    expect(resolveSystemPrompt(undefined, 'decisionModel')).toBe(DEFAULT_DECISION_SYSTEM_PROMPT);

    const blankOverrides = normalizeSystemPromptSettings({
      overrides: { titleGeneration: '   \n  ' },
      globalAppend: '',
      presets: [],
    });
    expect(resolveSystemPrompt(blankOverrides, 'titleGeneration')).toBe(DEFAULT_TITLE_SYSTEM_PROMPT);
    expect(isSystemPromptCustomized(blankOverrides, 'titleGeneration')).toBe(false);
    expect(countCustomizedSystemPrompts(blankOverrides)).toBe(0);
  });

  it('composes agent system prompts with overrides, global append, and dynamic runtime sections', () => {
    const settings = normalizeSystemPromptSettings({
      overrides: {
        agentTask: 'Custom task prompt.',
      },
      globalAppend: 'Always reply in concise Chinese.',
      presets: [],
    });

    expect(isSystemPromptCustomized(settings, 'agentTask')).toBe(true);
    expect(countCustomizedSystemPrompts(settings)).toBe(2);

    const composedTask = composeAgentSystemPrompt({
      mode: 'task',
      settings,
      dynamicSections: ['Web search enabled.', undefined, '  '],
    });
    expect(composedTask).toBe(
      'Custom task prompt.\n\n[User Global Instructions]\nAlways reply in concise Chinese.\n\nWeb search enabled.'
    );

    const composedChat = composeAgentSystemPrompt({
      mode: 'chat',
      settings,
    });
    expect(composedChat).toContain(DEFAULT_AGENT_CHAT_SYSTEM_PROMPT);
    expect(composedChat).toContain('Always reply in concise Chinese.');
  });

  it('passes custom title generation prompt through to ProviderAdapter', async () => {
    const { adapter, captured } = makeCapturingAdapter('系统提示词管理设计');
    const res = await generateConversationTitle({
      conversationId: 'conv_1',
      items: [
        {
          id: 'u1',
          conversationId: 'conv_1',
          turnId: 't1',
          createdAt: new Date().toISOString(),
          type: 'user_message',
          text: '请帮我设计一个系统提示词管理界面',
          attachmentIds: [],
        },
        {
          id: 'a1',
          conversationId: 'conv_1',
          turnId: 't1',
          createdAt: new Date().toISOString(),
          type: 'assistant_message',
          text: '好的，我们可以拆分为主从视图……',
          status: 'completed',
          modelId: MOCK_MODEL.id,
        },
      ],
      provider: MOCK_PROVIDER,
      model: MOCK_MODEL,
      credentials: { mode: 'api_key', apiKey: 'sk-test' },
      adapter,
      systemPrompt: 'CUSTOM TITLE PROMPT',
    });

    expect(res.status).toBe('ok');
    expect(captured).toHaveLength(1);
    expect(captured[0]!.systemPrompt).toBe('CUSTOM TITLE PROMPT');
  });

  it('passes custom compaction prompt through to ProviderAdapter', async () => {
    const { adapter, captured } = makeCapturingAdapter('## 紧凑摘要\n- 已完成核心模块改造');
    const longText = '这是一个足够长的历史消息片段，用于触发上下文压缩测试。'.repeat(25);
    const outcome = await compactConversationHistory({
      conversationId: 'conv_2',
      items: [
        {
          id: 'u1',
          conversationId: 'conv_2',
          turnId: 't1',
          createdAt: new Date().toISOString(),
          type: 'user_message',
          text: longText,
          attachmentIds: [],
        },
        {
          id: 'a1',
          conversationId: 'conv_2',
          turnId: 't1',
          createdAt: new Date().toISOString(),
          type: 'assistant_message',
          text: longText,
          status: 'completed',
          modelId: MOCK_MODEL.id,
        },
        {
          id: 'u2',
          conversationId: 'conv_2',
          turnId: 't2',
          createdAt: new Date().toISOString(),
          type: 'user_message',
          text: '继续下一步',
          attachmentIds: [],
        },
      ],
      provider: MOCK_PROVIDER,
      model: MOCK_MODEL,
      credentials: { mode: 'api_key', apiKey: 'sk-test' },
      adapter,
      compactionSystemPrompt: 'CUSTOM COMPACTION PROMPT',
      preserveRecentTurns: 1,
      minTokensToCompact: 100,
    });

    expect(outcome.status).toBe('ok');
    expect(captured).toHaveLength(1);
    expect(captured[0]!.systemPrompt).toBe('CUSTOM COMPACTION PROMPT');
  });

  it('passes custom decision model prompt through to ProviderAdapter', async () => {
    const { adapter, captured } = makeCapturingAdapter(
      '{"verdict":"approve","confidence":0.95,"riskCategory":"safe_readonly","reason":"安全只读"}'
    );
    const assessment = await evaluateWithDecisionModel({
      runId: 'run_1',
      conversationId: 'conv_3',
      callId: 'call_1',
      toolName: 'run_command',
      args: { command: 'pnpm test' },
      riskLevel: 'command_safe',
      riskFlags: [],
      sandboxPlanned: true,
      sandboxBackend: 'bwrap',
      sandboxNetworkAllowed: false,
      config: { mode: 'auto_approve', modelId: 'gpt-test', minConfidence: 0.8, timeoutMs: 5000 },
      target: {
        provider: MOCK_PROVIDER,
        model: MOCK_MODEL,
        credentials: { mode: 'api_key', apiKey: 'sk-test' },
        adapter,
      },
      systemPrompt: 'CUSTOM DECISION GATEKEEPER PROMPT',
      signal: new AbortController().signal,
    });

    expect(assessment.verdict).toBe('approve');
    expect(captured).toHaveLength(1);
    expect(captured[0]!.systemPrompt).toBe('CUSTOM DECISION GATEKEEPER PROMPT');
  });
});
