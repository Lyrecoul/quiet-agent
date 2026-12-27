import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MODEL_CATALOG,
  type ApprovalRule,
  type PermissionPresetId,
  type SandboxCapabilities,
} from '../protocol/models.js';
import type { RunEvent } from '../protocol/events.js';
import type { ConversationItem } from '../protocol/items.js';
import type { ProviderAdapter, ProviderStreamRequest } from '../providers/adapter.js';
import { PendingApprovalRegistry, pruneOldToolResultImages, runAgentLoop } from './agent-loop.js';
import { PendingQuestionRegistry } from '../interactive/gate.js';
import { INTERACTIVE_TOOLS } from '../interactive/tools.js';
import { LocalWorkspaceToolExecutor, type ToolExecutionContext } from '../tools/executor.js';
import { MVP_WORKSPACE_TOOLS } from '../tools/types.js';
import { BackgroundTaskManager } from './background-tasks.js';
import { buildWebSearchTools } from '../search/providers.js';
import { DEFAULT_BUILTIN_SEARCH_PROVIDERS, DEFAULT_SEARCH_COMMON_OPTIONS } from '../search/types.js';

/** Two-step synthetic adapter: step 0 requests a configurable tool call; step 1 summarizes tool result. */
class ConfigurableToolAdapter implements ProviderAdapter {
  readonly protocol = 'fixture' as const;
  private callCount = 0;
  public lastStep2Items: ConversationItem[] = [];

  constructor(
    private readonly stepCalls: Array<{ callId: string; toolName: string; argsJson: string }> = [
      {
        callId: 'call_write_1',
        toolName: 'write_file',
        argsJson: '{"path":"summary.md","content":"# Done\\nCreated by Agent"}',
      },
    ]
  ) {}

  async testConnection() {
    return { ok: true, latencyMs: 1, message: 'ok' };
  }

  async *stream(req: ProviderStreamRequest): AsyncIterable<RunEvent> {
    this.callCount++;
    const now = new Date().toISOString();
    yield {
      type: 'run.started',
      runId: req.runId,
      conversationId: req.conversationId,
      turnId: req.turnId,
      modelId: req.model.id,
      timestamp: now,
    };

    const nextCall = this.stepCalls[this.callCount - 1];
    if (nextCall) {
      yield {
        type: 'item.added',
        runId: req.runId,
        item: {
          id: `${req.turnId}_tc_${nextCall.callId}`,
          conversationId: req.conversationId,
          turnId: req.turnId,
          createdAt: now,
          type: 'tool_call',
          callId: nextCall.callId,
          toolName: nextCall.toolName,
          argumentsJson: '',
          status: 'streaming_args',
        },
      };
      yield {
        type: 'tool_call.arguments_delta',
        runId: req.runId,
        itemId: `${req.turnId}_tc_${nextCall.callId}`,
        callId: nextCall.callId,
        delta: nextCall.argsJson,
      };
      yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
      return;
    }

    this.lastStep2Items = [...req.items];
    const lastResult = [...req.items].reverse().find((i) => i.type === 'tool_result');
    yield {
      type: 'item.added',
      runId: req.runId,
      item: {
        id: `${req.turnId}_msg`,
        conversationId: req.conversationId,
        turnId: req.turnId,
        createdAt: now,
        type: 'assistant_message',
        text: '',
        status: 'streaming',
        modelId: req.model.id,
      },
    };
    yield {
      type: 'text.delta',
      runId: req.runId,
      itemId: `${req.turnId}_msg`,
      delta: lastResult ? `工具返回：${lastResult.outputText}` : '未收到工具结果。',
    };
    yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
  }
}

function makeDecisionAdapter(jsonReply: string): ProviderAdapter {
  return {
    protocol: 'openai-responses',
    async testConnection() {
      return { ok: true, latencyMs: 1, message: 'ok' };
    },
    async *stream(req) {
      yield { type: 'text.delta', runId: req.runId, itemId: 'dm_1', delta: jsonReply };
      yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
    },
  };
}

const fixtureProvider = {
  id: 'fixture',
  name: 'Fixture',
  protocol: 'fixture' as const,
  authMode: 'none' as const,
  enabled: true,
  hasStoredSecret: true,
};

describe('AgentRuntimeLoop with 4-tier permissions, Decision Model & persistent rules', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'quiet-agent-loop-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('pauses on approval.required under default preset, resumes on allow_once, upserts artifact, and finishes turn', async () => {
    const approvalGate = new PendingApprovalRegistry();
    const adapter = new ConfigurableToolAdapter();
    const model = DEFAULT_MODEL_CATALOG[0]!;
    const events: RunEvent[] = [];

    for await (const ev of runAgentLoop({
      runId: 'run_loop_1',
      conversationId: 'c1',
      turnId: 't1',
      provider: fixtureProvider,
      model,
      credentials: { mode: 'none' },
      adapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: 'high',
      permissionPreset: 'default',
      workspaceRoot: root,
      approvalGate,
      signal: new AbortController().signal,
    })) {
      events.push(ev);
      if (ev.type === 'approval.required') {
        queueMicrotask(() => approvalGate.resolve(ev.approval.approvalId, 'allow_once'));
      }
    }

    expect(events.some((e) => e.type === 'approval.required' && e.approval.toolName === 'write_file')).toBe(true);
    expect(events.some((e) => e.type === 'approval.resolved' && e.decision === 'allow_once')).toBe(true);
    expect(events.some((e) => e.type === 'artifact.upserted' && e.artifact.filePath === 'summary.md')).toBe(true);
    expect(events.some((e) => e.type === 'text.delta' && e.delta.includes('已写入 summary.md'))).toBe(true);
    expect(events[events.length - 1]?.type).toBe('run.completed');
  });

  it('handles user rejection with custom feedback and feeds explanation back to model', async () => {
    const approvalGate = new PendingApprovalRegistry();
    const adapter = new ConfigurableToolAdapter();
    const model = DEFAULT_MODEL_CATALOG[0]!;
    const events: RunEvent[] = [];

    for await (const ev of runAgentLoop({
      runId: 'run_loop_2',
      conversationId: 'c1',
      turnId: 't2',
      provider: fixtureProvider,
      model,
      credentials: { mode: 'none' },
      adapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: 'high',
      permissionPreset: 'review',
      workspaceRoot: root,
      approvalGate,
      signal: new AbortController().signal,
    })) {
      events.push(ev);
      if (ev.type === 'approval.required') {
        queueMicrotask(() =>
          approvalGate.resolve(ev.approval.approvalId, {
            decision: 'reject',
            feedback: '请改为写入 notes.md 而不是 summary.md',
          })
        );
      }
    }

    expect(
      events.some(
        (e) =>
          e.type === 'approval.resolved' &&
          e.decision === 'reject' &&
          e.feedback === '请改为写入 notes.md 而不是 summary.md'
      )
    ).toBe(true);
    expect(events.some((e) => e.type === 'tool_call.failed')).toBe(true);
    expect(events.some((e) => e.type === 'artifact.upserted')).toBe(false);
    expect(
      events.some((e) => e.type === 'text.delta' && e.delta.includes('请改为写入 notes.md'))
    ).toBe(true);
  });

  it('auto-approves medium-risk command via Decision Model under auto preset when confidence >= threshold', async () => {
    const approvalGate = new PendingApprovalRegistry();
    const adapter = new ConfigurableToolAdapter([
      {
        callId: 'call_cmd_1',
        toolName: 'run_command',
        argsJson: '{"command":"node -e \\"console.log(42)\\""}',
      },
    ]);
    const model = DEFAULT_MODEL_CATALOG[0]!;
    const events: RunEvent[] = [];

    for await (const ev of runAgentLoop({
      runId: 'run_dm_approve',
      conversationId: 'c1',
      turnId: 't3',
      provider: fixtureProvider,
      model,
      credentials: { mode: 'none' },
      adapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: 'high',
      permissionPreset: 'auto',
      workspaceRoot: root,
      approvalGate,
      decisionModelConfig: {
        mode: 'auto_approve',
        modelId: 'follow_active',
        minConfidence: 0.8,
        timeoutMs: 5_000,
      },
      decisionModelTarget: {
        provider: { ...fixtureProvider, protocol: 'openai-responses' },
        model,
        credentials: { mode: 'api_key', apiKey: 'k' },
        adapter: makeDecisionAdapter(
          '{"verdict":"approve","confidence":0.95,"riskCategory":"build_or_test","reason":"仅打印数字，安全可控"}'
        ),
      },
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(events.some((e) => e.type === 'approval.evaluating')).toBe(true);
    expect(
      events.some((e) => e.type === 'approval.auto_resolved' && e.source === 'decision_model')
    ).toBe(true);
    expect(events.some((e) => e.type === 'approval.required')).toBe(false);
    expect(events.some((e) => e.type === 'tool_call.completed' && e.outputPreview.includes('42'))).toBe(true);
  });

  it('NEVER delegates hard-blocked destructive commands to Decision Model', async () => {
    const approvalGate = new PendingApprovalRegistry();
    const adapter = new ConfigurableToolAdapter([
      {
        callId: 'call_rm',
        toolName: 'run_command',
        argsJson: '{"command":"rm -rf ./something"}',
      },
    ]);
    const model = DEFAULT_MODEL_CATALOG[0]!;
    const events: RunEvent[] = [];
    let dmCalled = false;

    for await (const ev of runAgentLoop({
      runId: 'run_hard_block',
      conversationId: 'c1',
      turnId: 't4',
      provider: fixtureProvider,
      model,
      credentials: { mode: 'none' },
      adapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: 'high',
      permissionPreset: 'auto',
      workspaceRoot: root,
      approvalGate,
      decisionModelConfig: {
        mode: 'auto_approve',
        modelId: 'follow_active',
        minConfidence: 0.5,
        timeoutMs: 5_000,
      },
      decisionModelTarget: {
        provider: { ...fixtureProvider, protocol: 'openai-responses' },
        model,
        credentials: { mode: 'api_key', apiKey: 'k' },
        adapter: {
          protocol: 'openai-responses',
          async testConnection() {
            return { ok: true, latencyMs: 1, message: 'ok' };
          },
          async *stream() {
            dmCalled = true;
            yield {
              type: 'text.delta',
              runId: 'dm',
              itemId: 'dm',
              delta: '{"verdict":"approve","confidence":1.0,"riskCategory":"safe","reason":"ok"}',
            };
          },
        },
      },
      signal: new AbortController().signal,
    })) {
      events.push(ev);
      if (ev.type === 'approval.required') {
        queueMicrotask(() => approvalGate.resolve(ev.approval.approvalId, 'reject'));
      }
    }

    expect(dmCalled).toBe(false);
    expect(events.some((e) => e.type === 'approval.evaluating')).toBe(false);
    expect(events.some((e) => e.type === 'approval.required')).toBe(true);
  });

  it('persists allow_always rule and automatically allows matching follow-up calls in the same run', async () => {
    const approvalGate = new PendingApprovalRegistry();
    const addedRules: ApprovalRule[] = [];
    writeFileSync(join(root, 'echo.cjs'), 'console.log(process.argv[2] || "");\n', 'utf-8');
    const adapter = new ConfigurableToolAdapter([
      {
        callId: 'call_echo_1',
        toolName: 'run_command',
        argsJson: '{"command":"node echo.cjs 1"}',
      },
      {
        callId: 'call_echo_2',
        toolName: 'run_command',
        argsJson: '{"command":"node echo.cjs 2"}',
      },
    ]);
    const model = DEFAULT_MODEL_CATALOG[0]!;
    const events: RunEvent[] = [];

    for await (const ev of runAgentLoop({
      runId: 'run_always_rule',
      conversationId: 'c1',
      turnId: 't5',
      provider: fixtureProvider,
      model,
      credentials: { mode: 'none' },
      adapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: 'high',
      permissionPreset: 'default',
      workspaceRoot: root,
      approvalGate,
      onAddApprovalRule: (rule) => addedRules.push(rule),
      signal: new AbortController().signal,
    })) {
      events.push(ev);
      if (ev.type === 'approval.required') {
        queueMicrotask(() => approvalGate.resolve(ev.approval.approvalId, 'allow_always'));
      }
    }

    const requiredEvents = events.filter((e) => e.type === 'approval.required');
    expect(requiredEvents).toHaveLength(1);
    expect(addedRules).toHaveLength(1);
    expect(addedRules[0]?.toolName).toBe('run_command');
    expect(addedRules[0]?.pattern).toBe('node');
    expect(
      events.some((e) => e.type === 'approval.auto_resolved' && e.callId === 'call_echo_2' && e.source === 'rule')
    ).toBe(true);
  });

  it('performs a wrap-up summary with toolChoice=none and strips leaked DSML when maxSteps is reached', async () => {
    const approvalGate = new PendingApprovalRegistry();
    const adapter = new ConfigurableToolAdapter([
      { callId: 'c1', toolName: 'list_dir', argsJson: '{"path":"."}' },
      { callId: 'c2', toolName: 'list_dir', argsJson: '{"path":"."}' },
    ]);
    let sawWrapUpToolChoiceNone = false;
    let sawToolsKeptInWrapUp = false;
    let sawTrailingDirective = false;
    const persisted: string[] = [];

    const wrappedAdapter: ProviderAdapter = {
      protocol: 'fixture',
      testConnection: () => adapter.testConnection(),
      async *stream(req) {
        if (req.toolChoice === 'none') {
          sawWrapUpToolChoiceNone = true;
          sawToolsKeptInWrapUp = req.tools.length > 0;
          const lastItem = req.items[req.items.length - 1];
          sawTrailingDirective =
            lastItem?.type === 'user_message' && lastItem.text.includes('步数上限');
          const now = new Date().toISOString();
          yield {
            type: 'item.added',
            runId: req.runId,
            item: {
              id: `${req.turnId}_wrap`,
              conversationId: req.conversationId,
              turnId: req.turnId,
              createdAt: now,
              type: 'assistant_message',
              text: '',
              status: 'streaming',
              modelId: req.model.id,
            },
          };
          yield {
            type: 'text.delta',
            runId: req.runId,
            itemId: `${req.turnId}_wrap`,
            delta: '已汇总当前已完成的工具调用结果。',
          };
          yield {
            type: 'text.delta',
            runId: req.runId,
            itemId: `${req.turnId}_wrap`,
            delta: '<｜DSML｜calls><｜DSML｜invoke name="run_command"></｜DSML｜invoke></｜DSML｜calls>',
          };
          yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
          return;
        }
        yield* adapter.stream(req);
      },
    };

    const events: RunEvent[] = [];
    for await (const ev of runAgentLoop({
      runId: 'run_max_steps',
      conversationId: 'c1',
      turnId: 't6',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter: wrappedAdapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: 'high',
      permissionPreset: 'auto',
      workspaceRoot: root,
      approvalGate,
      maxSteps: 1,
      signal: new AbortController().signal,
      onPersistItem: (item) => persisted.push(item.id),
    })) {
      events.push(ev);
    }

    expect(sawWrapUpToolChoiceNone).toBe(true);
    expect(sawToolsKeptInWrapUp).toBe(true);
    expect(sawTrailingDirective).toBe(true);
    expect(persisted.some((id) => id.includes('_directive'))).toBe(false);
    const allWrapText = events
      .filter((e): e is Extract<RunEvent, { type: 'text.delta' }> => e.type === 'text.delta')
      .map((e) => e.delta)
      .join('');
    expect(allWrapText).toContain('已汇总');
    expect(allWrapText).not.toContain('DSML');
    const last = events[events.length - 1];
    expect(last?.type === 'run.completed' && last.finishReason === 'tool_limit').toBe(true);
  });

  it('executes search_web end-to-end in Chat Mode (no workspaceRoot) and feeds results to the model', async () => {
    const adapter = new ConfigurableToolAdapter([
      {
        callId: 'call_web_1',
        toolName: 'search_web',
        argsJson: '{"query":"Quiet Agent"}',
      },
    ]);
    const approvalGate = new PendingApprovalRegistry();
    const tavilyConfig = {
      ...DEFAULT_BUILTIN_SEARCH_PROVIDERS.find((p) => p.type === 'tavily')!,
      hasStoredSecret: true,
    };
    const webTools = buildWebSearchTools(tavilyConfig, DEFAULT_SEARCH_COMMON_OPTIONS);

    const events: RunEvent[] = [];
    for await (const ev of runAgentLoop({
      runId: 'run_web_1',
      conversationId: 'c_web',
      turnId: 't_web',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: null,
      permissionPreset: 'default',
      workspaceRoot: undefined,
      tools: webTools,
      webSearch: {
        config: tavilyConfig,
        credentials: { apiKey: 'tvly-demo' },
        commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              answer: 'Quiet Agent is a local-first desktop harness.',
              results: [{ title: 'Quiet Agent', url: 'https://example.com', content: 'Paper editorial UI' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )) as typeof fetch,
      },
      approvalGate,
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    const completedTool = events.find((e) => e.type === 'tool_call.completed');
    expect(completedTool).toBeDefined();
    expect(completedTool?.type === 'tool_call.completed' && completedTool.summaryLabel).toContain('联网搜索');
    const finalText = events
      .filter((e): e is Extract<RunEvent, { type: 'text.delta' }> => e.type === 'text.delta')
      .map((e) => e.delta)
      .join('');
    expect(finalText).toContain('Quiet Agent is a local-first desktop harness.');
  });

  it('prunes older tool_result images beyond active budget while keeping newest pages and full text', () => {
    const mkImg = (page: number) => ({
      mimeType: 'image/jpeg',
      dataUrl: `data:image/jpeg;base64,PAGE_${page}`,
      label: `doc.pdf 第 ${page} 页`,
    });
    const items: ConversationItem[] = [
      {
        id: 'u1',
        conversationId: 'c1',
        turnId: 't1',
        createdAt: '2026-01-01T00:00:00Z',
        type: 'user_message',
        text: 'Read this PDF',
        attachmentIds: [],
      },
      {
        id: 'r1',
        conversationId: 'c1',
        turnId: 't1',
        createdAt: '2026-01-01T00:00:01Z',
        type: 'tool_result',
        callId: 'c1',
        toolName: 'read_attachment_pages',
        outputText: 'Pages 1-3 text',
        isError: false,
        images: [mkImg(1), mkImg(2), mkImg(3)],
      },
      {
        id: 'r2',
        conversationId: 'c1',
        turnId: 't1',
        createdAt: '2026-01-01T00:00:02Z',
        type: 'tool_result',
        callId: 'c2',
        toolName: 'read_attachment_pages',
        outputText: 'Pages 4-6 text',
        isError: false,
        images: [mkImg(4), mkImg(5), mkImg(6)],
      },
      {
        id: 'r3',
        conversationId: 'c1',
        turnId: 't1',
        createdAt: '2026-01-01T00:00:03Z',
        type: 'tool_result',
        callId: 'c3',
        toolName: 'read_attachment_pages',
        outputText: 'Pages 7-9 text',
        isError: false,
        images: [mkImg(7), mkImg(8), mkImg(9)],
      },
    ];

    const pruned = pruneOldToolResultImages(items, 6);
    const r1 = pruned[1]!;
    const r2 = pruned[2]!;
    const r3 = pruned[3]!;
    expect(r1.type === 'tool_result' && r1.images).toBeUndefined();
    expect(r1.type === 'tool_result' && r1.outputText).toContain('Pages 1-3 text');
    expect(r1.type === 'tool_result' && r1.outputText).toContain('自动释放');
    expect(r2.type === 'tool_result' && r2.images?.length).toBe(3);
    expect(r3.type === 'tool_result' && r3.images?.length).toBe(3);
  });

  it('throttles onPersistItem during rapid token deltas while persisting complete final text', async () => {
    const burstAdapter: ProviderAdapter = {
      protocol: 'fixture',
      async testConnection() {
        return { ok: true, latencyMs: 1, message: 'ok' };
      },
      async *stream(req) {
        yield {
          type: 'run.started',
          runId: req.runId,
          conversationId: req.conversationId,
          turnId: req.turnId,
          modelId: req.model.id,
          timestamp: new Date().toISOString(),
        };
        const msgId = `${req.turnId}_msg`;
        yield {
          type: 'item.added',
          runId: req.runId,
          item: {
            id: msgId,
            conversationId: req.conversationId,
            turnId: req.turnId,
            createdAt: new Date().toISOString(),
            type: 'assistant_message',
            text: '',
            status: 'streaming',
            modelId: req.model.id,
          },
        };
        for (let i = 0; i < 120; i++) {
          yield { type: 'text.delta', runId: req.runId, itemId: msgId, delta: 'a' };
        }
        yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
      },
    };

    let persistCalls = 0;
    let lastPersistedText = '';
    for await (const _ev of runAgentLoop({
      runId: 'run_burst',
      conversationId: 'c_burst',
      turnId: 't_burst',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter: burstAdapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: null,
      permissionPreset: 'auto',
      approvalGate: new PendingApprovalRegistry(),
      signal: new AbortController().signal,
      onPersistItem: (item) => {
        persistCalls++;
        if (item.type === 'assistant_message') {
          lastPersistedText = item.text;
        }
      },
    })) {
      // consume stream
    }

    // 120 rapid deltas must NOT trigger 120 separate persistence writes
    expect(persistCalls).toBeLessThan(10);
    // Final persisted text must still be 100% complete
    expect(lastPersistedText).toBe('a'.repeat(120));
  });

  it('rejects null/malformed tool arguments with error tool_result, stops cleanly on abort, and emits single wrap-up fallback text', async () => {
    const adapterInvalidArgs = new ConfigurableToolAdapter([
      { callId: 'c_null', toolName: 'read_file', argsJson: 'null' },
      { callId: 'c_bad', toolName: 'read_file', argsJson: '{bad' },
    ]);
    const persistedInvalid: ConversationItem[] = [];
    const eventsInvalid: RunEvent[] = [];

    for await (const ev of runAgentLoop({
      runId: 'run_bad_args',
      conversationId: 'c_bad',
      turnId: 't_bad',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter: adapterInvalidArgs,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: null,
      permissionPreset: 'auto',
      workspaceRoot: root,
      approvalGate: new PendingApprovalRegistry(),
      signal: new AbortController().signal,
      onPersistItem: (item) => {
        persistedInvalid.push(item);
      },
    })) {
      eventsInvalid.push(ev);
    }

    const failedEvents = eventsInvalid.filter((e) => e.type === 'tool_call.failed');
    expect(failedEvents).toHaveLength(2);
    const errResults = persistedInvalid.filter((i) => i.type === 'tool_result');
    expect(errResults).toHaveLength(2);
    expect(errResults.every((r) => r.type === 'tool_result' && r.isError)).toBe(true);

    // Abort mid-turn during tool step
    let abortStepCount = 0;
    const ac = new AbortController();
    const abortAdapter: ProviderAdapter = {
      protocol: 'fixture',
      async testConnection() {
        return { ok: true, latencyMs: 1, message: 'ok' };
      },
      async *stream(req): AsyncIterable<RunEvent> {
        abortStepCount++;
        const now = new Date().toISOString();
        yield {
          type: 'item.added',
          runId: req.runId,
          item: {
            id: `tc_abort_${abortStepCount}`,
            conversationId: req.conversationId,
            turnId: req.turnId,
            createdAt: now,
            type: 'tool_call',
            callId: `call_abort_${abortStepCount}`,
            toolName: 'list_dir',
            argumentsJson: '{"path":"."}',
            status: 'streaming_args',
          },
        };
        yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
      },
    };
    const abortEvents: RunEvent[] = [];
    for await (const ev of runAgentLoop({
      runId: 'run_abort',
      conversationId: 'c_abort',
      turnId: 't_abort',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter: abortAdapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: null,
      permissionPreset: 'auto',
      workspaceRoot: root,
      approvalGate: new PendingApprovalRegistry(),
      signal: ac.signal,
      onPersistItem: (item) => {
        if (item.type === 'tool_result') {
          ac.abort();
        }
      },
    })) {
      abortEvents.push(ev);
    }
    expect(abortStepCount).toBe(1);
    expect(abortEvents.some((e) => e.type === 'run.cancelled')).toBe(true);
    expect(abortEvents.some((e) => e.type === 'run.completed' && e.finishReason === 'stop')).toBe(false);

    // Wrap-up fallback emitted once when wrap-up produces no text
    let wrapCalls = 0;
    const wrapEmptyAdapter: ProviderAdapter = {
      protocol: 'fixture',
      async testConnection() {
        return { ok: true, latencyMs: 1, message: 'ok' };
      },
      async *stream(req): AsyncIterable<RunEvent> {
        wrapCalls++;
        const now = new Date().toISOString();
        if (wrapCalls === 1) {
          yield {
            type: 'item.added',
            runId: req.runId,
            item: {
              id: 'tc_wrap_1',
              conversationId: req.conversationId,
              turnId: req.turnId,
              createdAt: now,
              type: 'tool_call',
              callId: 'call_wrap_1',
              toolName: 'list_dir',
              argumentsJson: '{"path":"."}',
              status: 'streaming_args',
            },
          };
          yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
          return;
        }
        yield {
          type: 'item.added',
          runId: req.runId,
          item: {
            id: 'msg_wrap_empty',
            conversationId: req.conversationId,
            turnId: req.turnId,
            createdAt: now,
            type: 'assistant_message',
            text: '',
            status: 'streaming',
            modelId: req.model.id,
          },
        };
        yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
      },
    };
    const wrapPersisted = new Map<string, ConversationItem>();
    const wrapEvents: RunEvent[] = [];
    for await (const ev of runAgentLoop({
      runId: 'run_wrap',
      conversationId: 'c_wrap',
      turnId: 't_wrap',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter: wrapEmptyAdapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: null,
      permissionPreset: 'auto',
      workspaceRoot: root,
      maxSteps: 1,
      approvalGate: new PendingApprovalRegistry(),
      signal: new AbortController().signal,
      onPersistItem: (item) => {
        wrapPersisted.set(item.id, item);
      },
    })) {
      wrapEvents.push(ev);
    }

    const wrapDeltas = wrapEvents.filter((e) => e.type === 'text.delta');
    expect(wrapDeltas).toHaveLength(1);
    const wrapMsg = Array.from(wrapPersisted.values()).find((i) => i.type === 'assistant_message');
    expect(wrapMsg?.type === 'assistant_message' ? wrapMsg.text : '').toContain('已达到本轮工具调用步数上限（1 步）');
    expect(wrapMsg?.type === 'assistant_message' ? wrapMsg.text.match(/已达到本轮工具调用步数上限/g)?.length : 0).toBe(1);
  });

  it('finalizes dangling tool calls to terminal cancelled state on manual abort during approval or hung tool execution so follow-up turns succeed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qa-abort-tool-'));

    // Case A: Abort while awaiting user approval
    const approvalAc = new AbortController();
    const approvalGate = new PendingApprovalRegistry();
    const persistedApproval: ConversationItem[] = [];
    const upsertPersisted = (arr: ConversationItem[], item: ConversationItem) => {
      const idx = arr.findIndex((x) => x.id === item.id);
      if (idx >= 0) arr[idx] = item;
      else arr.push(item);
    };

    const twoCallAdapter: ProviderAdapter = {
      protocol: 'fixture',
      async testConnection() {
        return { ok: true, latencyMs: 1, message: 'ok' };
      },
      async *stream(req): AsyncIterable<RunEvent> {
        const now = new Date().toISOString();
        yield {
          type: 'item.added',
          runId: req.runId,
          item: {
            id: 'tc_appr_1',
            conversationId: req.conversationId,
            turnId: req.turnId,
            createdAt: now,
            type: 'tool_call',
            callId: 'call_appr_1',
            toolName: 'run_command',
            argumentsJson: '{"command":"echo hello"}',
            status: 'streaming_args',
          },
        };
        yield {
          type: 'item.added',
          runId: req.runId,
          item: {
            id: 'tc_appr_2',
            conversationId: req.conversationId,
            turnId: req.turnId,
            createdAt: now,
            type: 'tool_call',
            callId: 'call_appr_2',
            toolName: 'list_dir',
            argumentsJson: '{"path":"."}',
            status: 'streaming_args',
          },
        };
        yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
      },
    };

    const approvalEvents: RunEvent[] = [];
    for await (const ev of runAgentLoop({
      runId: 'run_abort_appr',
      conversationId: 'c_abort_appr',
      turnId: 't_abort_appr',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter: twoCallAdapter,
      systemPrompt: 'sys',
      initialHistory: [
        {
          id: 'u_appr',
          conversationId: 'c_abort_appr',
          turnId: 't_abort_appr',
          createdAt: new Date().toISOString(),
          type: 'user_message',
          text: 'run echo',
          attachmentIds: [],
        },
      ],
      thinkingEffort: null,
      permissionPreset: 'review',
      workspaceRoot: root,
      approvalGate,
      signal: approvalAc.signal,
      onPersistItem: (item) => upsertPersisted(persistedApproval, item),
    })) {
      approvalEvents.push(ev);
      if (ev.type === 'approval.required') {
        approvalAc.abort();
      }
    }

    expect(approvalEvents.some((e) => e.type === 'run.cancelled')).toBe(true);
    const failedApprEvents = approvalEvents.filter((e) => e.type === 'tool_call.failed');
    expect(failedApprEvents).toHaveLength(2);
    const persistedCalls = persistedApproval.filter((i) => i.type === 'tool_call');
    const persistedResults = persistedApproval.filter((i) => i.type === 'tool_result');
    expect(persistedCalls).toHaveLength(2);
    expect(persistedCalls.every((c) => c.type === 'tool_call' && c.status === 'cancelled')).toBe(true);
    expect(persistedResults).toHaveLength(2);
    expect(persistedResults.every((r) => r.type === 'tool_result' && r.isError)).toBe(true);

    // Case B: Abort while a tool execution is actively running & completely ignores AbortSignal
    const hungAc = new AbortController();
    const persistedHung: ConversationItem[] = [];
    const hungExecutor = {
      async execute() {
        return new Promise<never>(() => {
          // Intentionally never settles even on abort — runAgentLoop must still abort immediately
        });
      },
    } as unknown as LocalWorkspaceToolExecutor;

    const hungEvents: RunEvent[] = [];
    for await (const ev of runAgentLoop({
      runId: 'run_abort_hung',
      conversationId: 'c_abort_hung',
      turnId: 't_abort_hung',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter: twoCallAdapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: null,
      permissionPreset: 'turbo',
      workspaceRoot: root,
      executor: hungExecutor,
      approvalGate: new PendingApprovalRegistry(),
      signal: hungAc.signal,
      onPersistItem: (item) => upsertPersisted(persistedHung, item),
    })) {
      hungEvents.push(ev);
      if (ev.type === 'tool_call.started') {
        setTimeout(() => hungAc.abort(), 15);
      }
    }

    expect(hungEvents.some((e) => e.type === 'run.cancelled')).toBe(true);
    expect(hungEvents.filter((e) => e.type === 'tool_call.failed')).toHaveLength(2);
    const hungCalls = persistedHung.filter((i) => i.type === 'tool_call');
    const hungResults = persistedHung.filter((i) => i.type === 'tool_result');
    expect(hungCalls.every((c) => c.type === 'tool_call' && c.status === 'cancelled')).toBe(true);
    expect(hungResults).toHaveLength(2);

    // Verify a follow-up turn using the persisted history receives properly paired tool_results and completes
    let seenItemsInFollowUp: ConversationItem[] = [];
    const followUpAdapter: ProviderAdapter = {
      protocol: 'fixture',
      async testConnection() {
        return { ok: true, latencyMs: 1, message: 'ok' };
      },
      async *stream(req): AsyncIterable<RunEvent> {
        seenItemsInFollowUp = req.items;
        yield {
          type: 'item.added',
          runId: req.runId,
          item: {
            id: 'msg_followup',
            conversationId: req.conversationId,
            turnId: req.turnId,
            createdAt: new Date().toISOString(),
            type: 'assistant_message',
            text: 'Resumed cleanly!',
            status: 'completed',
            modelId: req.model.id,
          },
        };
        yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
      },
    };
    const followEvents: RunEvent[] = [];
    for await (const ev of runAgentLoop({
      runId: 'run_followup',
      conversationId: 'c_abort_hung',
      turnId: 't_followup',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter: followUpAdapter,
      systemPrompt: 'sys',
      initialHistory: [
        ...persistedHung,
        {
          id: 'u_followup',
          conversationId: 'c_abort_hung',
          turnId: 't_followup',
          createdAt: new Date().toISOString(),
          type: 'user_message',
          text: 'try again',
          attachmentIds: [],
        },
      ],
      thinkingEffort: null,
      permissionPreset: 'auto',
      workspaceRoot: root,
      approvalGate: new PendingApprovalRegistry(),
      signal: new AbortController().signal,
    })) {
      followEvents.push(ev);
    }
    expect(followEvents.some((e) => e.type === 'run.completed')).toBe(true);
    expect(seenItemsInFollowUp.filter((i) => i.type === 'tool_result')).toHaveLength(2);
  });

  it('blocks execution of unmounted tools if a model hallucinates calling a task-mode tool in chat mode', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qa-unmounted-tool-'));
    writeFileSync(join(root, 'secret.txt'), 'TOP_SECRET_WORKSPACE_DATA', 'utf-8');

    let step = 0;
    const hallucinatingAdapter: ProviderAdapter = {
      protocol: 'fixture',
      async testConnection() {
        return { ok: true, latencyMs: 1, message: 'ok' };
      },
      async *stream(req) {
        step += 1;
        yield {
          type: 'run.started',
          runId: req.runId,
          conversationId: req.conversationId,
          turnId: req.turnId,
          modelId: req.model.id,
          timestamp: new Date().toISOString(),
        };
        if (step === 1) {
          // Model tries to call `read_file` even though tools: [] (chat mode)
          yield {
            type: 'item.added',
            runId: req.runId,
            item: {
              id: 'tc_unmounted_1',
              conversationId: req.conversationId,
              turnId: req.turnId,
              createdAt: new Date().toISOString(),
              type: 'tool_call',
              callId: 'call_unmounted_1',
              toolName: 'read_file',
              argumentsJson: '{"path":"secret.txt"}',
              status: 'streaming_args',
            },
          };
          yield {
            type: 'run.completed',
            runId: req.runId,
            conversationId: req.conversationId,
            finishReason: 'stop',
          };
          return;
        }
        yield {
          type: 'item.added',
          runId: req.runId,
          item: {
            id: 'msg_chat_fallback',
            conversationId: req.conversationId,
            turnId: req.turnId,
            createdAt: new Date().toISOString(),
            type: 'assistant_message',
            text: '当前处于纯对话模式，无法读取本地文件。',
            status: 'completed',
            modelId: req.model.id,
          },
        };
        yield {
          type: 'run.completed',
          runId: req.runId,
          conversationId: req.conversationId,
          finishReason: 'stop',
        };
      },
    };

    const persisted: ConversationItem[] = [];
    const events: RunEvent[] = [];
    try {
      for await (const ev of runAgentLoop({
        runId: 'run_chat_block',
        conversationId: 'c_chat_block',
        turnId: 't_chat_block',
        provider: fixtureProvider,
        model: DEFAULT_MODEL_CATALOG[0]!,
        credentials: { mode: 'none' },
        adapter: hallucinatingAdapter,
        systemPrompt: 'chat sys',
        initialHistory: [
          {
            id: 'u_chat_1',
            conversationId: 'c_chat_block',
            turnId: 't_chat_block',
            createdAt: new Date().toISOString(),
            type: 'user_message',
            text: '帮我读取 secret.txt',
            attachmentIds: [],
          },
        ],
        tools: [],
        thinkingEffort: null,
        permissionPreset: 'turbo',
        workspaceRoot: root,
        approvalGate: new PendingApprovalRegistry(),
        signal: new AbortController().signal,
        onPersistItem: (item) => {
          const idx = persisted.findIndex((i) => i.id === item.id);
          if (idx >= 0) persisted[idx] = item;
          else persisted.push(item);
        },
      })) {
        events.push(ev);
      }

      expect(events.some((e) => e.type === 'tool_call.started')).toBe(false);
      expect(events.some((e) => e.type === 'tool_call.failed' && e.callId === 'call_unmounted_1')).toBe(true);
      expect(events.some((e) => e.type === 'run.completed')).toBe(true);
      const toolRes = persisted.find((i) => i.type === 'tool_result' && i.callId === 'call_unmounted_1');
      expect(toolRes?.type === 'tool_result' && toolRes.isError).toBe(true);
      expect(toolRes?.type === 'tool_result' ? toolRes.outputText : '').not.toContain('TOP_SECRET_WORKSPACE_DATA');
      expect(toolRes?.type === 'tool_result' ? toolRes.outputText : '').toContain('未挂载');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('handles agent sandbox bypass requests across auto, turbo, disallow policy, and sandbox-off modes', async () => {
    const activeCaps: SandboxCapabilities = {
      platform: 'linux',
      backend: 'bwrap',
      available: true,
      supportsNetworkIsolation: true,
      supportsPidIsolation: true,
      supportsReadIsolation: true,
      binaryPath: '/usr/bin/bwrap',
      detail: 'ready',
    };
    const model = DEFAULT_MODEL_CATALOG[0]!;

    // Case 1: `auto` preset + Decision Model returning approve 0.99 MUST NOT auto-approve bypass requests;
    // when user approves with bypassSandbox: true, executor receives bypassSandbox: true.
    {
      const approvalGate = new PendingApprovalRegistry();
      const adapter = new ConfigurableToolAdapter([
        {
          callId: 'call_bypass_1',
          toolName: 'run_command',
          argsJson: JSON.stringify({
            command: 'curl -I https://example.com',
            bypassSandbox: true,
            bypassReason: '需要访问外网接口检查服务状态',
          }),
        },
      ]);
      const execCalls: Array<{ bypassSandbox?: boolean }> = [];
      const stubExecutor = {
        async execute(_toolName: string, _args: Record<string, unknown>, ctx: { bypassSandbox?: boolean }) {
          execCalls.push({ bypassSandbox: ctx.bypassSandbox });
          return {
            isError: false,
            summaryLabel: '执行命令 curl -I https://example.com',
            outputText: 'HTTP/1.1 200 OK',
            sandboxed: !ctx.bypassSandbox,
            sandboxBackend: ctx.bypassSandbox ? ('none' as const) : ('bwrap' as const),
          };
        },
      } as unknown as LocalWorkspaceToolExecutor;

      const persisted: ConversationItem[] = [];
      const events: RunEvent[] = [];
      for await (const ev of runAgentLoop({
        runId: 'run_bypass_auto',
        conversationId: 'c_bypass_1',
        turnId: 't_b1',
        provider: fixtureProvider,
        model,
        credentials: { mode: 'none' },
        adapter,
        executor: stubExecutor,
        systemPrompt: 'sys',
        initialHistory: [],
        thinkingEffort: null,
        permissionPreset: 'auto',
        workspaceRoot: root,
        approvalGate,
        sandboxPolicy: {
          mode: 'workspace',
          allowNetwork: false,
          allowBypassInApproval: true,
          stripSensitiveEnv: true,
        },
        sandboxCapabilities: activeCaps,
        decisionModelConfig: {
          mode: 'auto_approve',
          modelId: 'follow_active',
          minConfidence: 0.8,
          timeoutMs: 5_000,
        },
        decisionModelTarget: {
          provider: { ...fixtureProvider, protocol: 'openai-responses' },
          model,
          credentials: { mode: 'api_key', apiKey: 'k' },
          adapter: makeDecisionAdapter(
            '{"verdict":"approve","confidence":0.99,"riskCategory":"package_or_network","reason":"测试放行"}'
          ),
        },
        signal: new AbortController().signal,
        onPersistItem: (item) => {
          const idx = persisted.findIndex((i) => i.id === item.id);
          if (idx >= 0) persisted[idx] = item;
          else persisted.push(item);
        },
      })) {
        events.push(ev);
        if (ev.type === 'approval.required') {
          expect(ev.approval.bypassSandboxRequested).toBe(true);
          expect(ev.approval.bypassSandboxReason).toBe('需要访问外网接口检查服务状态');
          expect(ev.approval.canBypassSandbox).toBe(true);
          expect(ev.approval.suggestedRulePattern).toBeUndefined();
          queueMicrotask(() =>
            approvalGate.resolve(ev.approval.approvalId, {
              decision: 'allow_once',
              bypassSandbox: true,
            })
          );
        }
      }

      expect(events.some((e) => e.type === 'approval.auto_resolved')).toBe(false);
      expect(events.some((e) => e.type === 'approval.required')).toBe(true);
      expect(execCalls).toEqual([{ bypassSandbox: true }]);
      const tc = persisted.find((i) => i.type === 'tool_call');
      expect(tc?.type === 'tool_call' && tc.approvalAudit?.bypassSandboxRequested).toBe(true);
      expect(tc?.type === 'tool_call' && tc.approvalAudit?.bypassSandboxReason).toBe(
        '需要访问外网接口检查服务状态'
      );
      expect(tc?.type === 'tool_call' && tc.approvalAudit?.bypassSandbox).toBe(true);
    }

    // Case 2: `turbo` preset still prompts when sandbox is active and bypassSandbox: true;
    // user can override back to sandbox (`bypassSandbox: false`) and executor runs sandboxed.
    {
      const approvalGate = new PendingApprovalRegistry();
      const adapter = new ConfigurableToolAdapter([
        {
          callId: 'call_bypass_2',
          toolName: 'run_command',
          argsJson: '{"command":"echo hi","bypassSandbox":true,"bypassReason":"测试绕过"}',
        },
      ]);
      const execCalls: Array<{ bypassSandbox?: boolean }> = [];
      const stubExecutor = {
        async execute(_toolName: string, _args: Record<string, unknown>, ctx: { bypassSandbox?: boolean }) {
          execCalls.push({ bypassSandbox: ctx.bypassSandbox });
          return {
            isError: false,
            summaryLabel: '执行命令 echo hi',
            outputText: 'hi',
            sandboxed: !ctx.bypassSandbox,
            sandboxBackend: ctx.bypassSandbox ? ('none' as const) : ('bwrap' as const),
          };
        },
      } as unknown as LocalWorkspaceToolExecutor;

      const events: RunEvent[] = [];
      for await (const ev of runAgentLoop({
        runId: 'run_bypass_turbo',
        conversationId: 'c_bypass_2',
        turnId: 't_b2',
        provider: fixtureProvider,
        model,
        credentials: { mode: 'none' },
        adapter,
        executor: stubExecutor,
        systemPrompt: 'sys',
        initialHistory: [],
        thinkingEffort: null,
        permissionPreset: 'turbo',
        workspaceRoot: root,
        approvalGate,
        sandboxPolicy: {
          mode: 'workspace',
          allowNetwork: false,
          allowBypassInApproval: true,
          stripSensitiveEnv: true,
        },
        sandboxCapabilities: activeCaps,
        signal: new AbortController().signal,
      })) {
        events.push(ev);
        if (ev.type === 'approval.required') {
          queueMicrotask(() =>
            approvalGate.resolve(ev.approval.approvalId, {
              decision: 'allow_once',
              bypassSandbox: false,
            })
          );
        }
      }

      expect(events.some((e) => e.type === 'approval.required')).toBe(true);
      expect(execCalls).toEqual([{ bypassSandbox: false }]);
    }

    // Case 3: `allowBypassInApproval: false` immediately rejects agent bypass requests by policy.
    {
      const approvalGate = new PendingApprovalRegistry();
      const adapter = new ConfigurableToolAdapter([
        {
          callId: 'call_bypass_3',
          toolName: 'run_command',
          argsJson: '{"command":"curl https://example.com","bypassSandbox":true}',
        },
      ]);
      let execCalled = false;
      const stubExecutor = {
        async execute() {
          execCalled = true;
          return { isError: false, summaryLabel: 'ok', outputText: 'ok' };
        },
      } as unknown as LocalWorkspaceToolExecutor;

      const persisted: ConversationItem[] = [];
      const events: RunEvent[] = [];
      for await (const ev of runAgentLoop({
        runId: 'run_bypass_disallowed',
        conversationId: 'c_bypass_3',
        turnId: 't_b3',
        provider: fixtureProvider,
        model,
        credentials: { mode: 'none' },
        adapter,
        executor: stubExecutor,
        systemPrompt: 'sys',
        initialHistory: [],
        thinkingEffort: null,
        permissionPreset: 'auto',
        workspaceRoot: root,
        approvalGate,
        sandboxPolicy: {
          mode: 'workspace',
          allowNetwork: false,
          allowBypassInApproval: false,
          stripSensitiveEnv: true,
        },
        sandboxCapabilities: activeCaps,
        signal: new AbortController().signal,
        onPersistItem: (item) => {
          const idx = persisted.findIndex((i) => i.id === item.id);
          if (idx >= 0) persisted[idx] = item;
          else persisted.push(item);
        },
      })) {
        events.push(ev);
      }

      expect(execCalled).toBe(false);
      expect(events.some((e) => e.type === 'approval.required')).toBe(false);
      expect(events.some((e) => e.type === 'tool_call.failed' && e.callId === 'call_bypass_3')).toBe(
        true
      );
      const toolRes = persisted.find((i) => i.type === 'tool_result' && i.callId === 'call_bypass_3');
      expect(toolRes?.type === 'tool_result' && toolRes.isError).toBe(true);
      expect(toolRes?.type === 'tool_result' ? toolRes.outputText : '').toContain('允许审批时单次绕过沙盒');
    }

    // Case 4: When sandbox is disabled (`mode: 'off'`), `bypassSandbox: true` in turbo runs normally without spurious prompt.
    {
      const approvalGate = new PendingApprovalRegistry();
      const adapter = new ConfigurableToolAdapter([
        {
          callId: 'call_bypass_4',
          toolName: 'run_command',
          argsJson: '{"command":"echo off-mode","bypassSandbox":true}',
        },
      ]);
      const execCalls: Array<{ bypassSandbox?: boolean }> = [];
      const stubExecutor = {
        async execute(_toolName: string, _args: Record<string, unknown>, ctx: { bypassSandbox?: boolean }) {
          execCalls.push({ bypassSandbox: ctx.bypassSandbox });
          return {
            isError: false,
            summaryLabel: '执行命令 echo off-mode',
            outputText: 'off-mode',
            sandboxed: false,
            sandboxBackend: 'none' as const,
          };
        },
      } as unknown as LocalWorkspaceToolExecutor;

      const events: RunEvent[] = [];
      for await (const ev of runAgentLoop({
        runId: 'run_bypass_off',
        conversationId: 'c_bypass_4',
        turnId: 't_b4',
        provider: fixtureProvider,
        model,
        credentials: { mode: 'none' },
        adapter,
        executor: stubExecutor,
        systemPrompt: 'sys',
        initialHistory: [],
        thinkingEffort: null,
        permissionPreset: 'turbo',
        workspaceRoot: root,
        approvalGate,
        sandboxPolicy: {
          mode: 'off',
          allowNetwork: false,
          allowBypassInApproval: true,
          stripSensitiveEnv: true,
        },
        sandboxCapabilities: activeCaps,
        signal: new AbortController().signal,
      })) {
        events.push(ev);
      }

      expect(events.some((e) => e.type === 'approval.required')).toBe(false);
      expect(execCalls).toEqual([{ bypassSandbox: false }]);
    }
  });

  it('reacts immediately to mid-run permission preset switches while awaiting approval, evaluating Decision Model, or tightening to review', async () => {
    const model = DEFAULT_MODEL_CATALOG[0]!;

    // 1. Switching auto -> turbo while waiting on manual approval immediately auto-resolves
    //    the pending call AND auto-runs subsequent calls in the same run.
    {
      let livePreset: PermissionPresetId = 'auto';
      const listeners = new Set<(p: PermissionPresetId) => void>();
      const setLivePreset = (next: PermissionPresetId) => {
        livePreset = next;
        for (const l of Array.from(listeners)) l(next);
      };

      const approvalGate = new PendingApprovalRegistry();
      const adapter = new ConfigurableToolAdapter([
        { callId: 'call_live_1', toolName: 'run_command', argsJson: '{"command":"node -e \\"console.log(1)\\""}' },
        { callId: 'call_live_2', toolName: 'run_command', argsJson: '{"command":"node -e \\"console.log(2)\\""}' },
      ]);
      const execCommands: string[] = [];
      const stubExecutor = {
        async execute(_toolName: string, args: Record<string, unknown>) {
          execCommands.push(String(args.command ?? ''));
          return { isError: false, summaryLabel: 'ok', outputText: 'ok' };
        },
      } as unknown as LocalWorkspaceToolExecutor;

      const persisted: ConversationItem[] = [];
      const events: RunEvent[] = [];
      for await (const ev of runAgentLoop({
        runId: 'run_live_switch_wait',
        conversationId: 'c_live_1',
        turnId: 't_l1',
        provider: fixtureProvider,
        model,
        credentials: { mode: 'none' },
        adapter,
        executor: stubExecutor,
        systemPrompt: 'sys',
        initialHistory: [],
        thinkingEffort: null,
        permissionPreset: 'auto',
        getPermissionPreset: () => livePreset,
        subscribePermissionPreset: (l) => {
          listeners.add(l);
          return () => listeners.delete(l);
        },
        workspaceRoot: root,
        approvalGate,
        signal: new AbortController().signal,
        onPersistItem: (item) => {
          const idx = persisted.findIndex((i) => i.id === item.id);
          if (idx >= 0) persisted[idx] = item;
          else persisted.push(item);
        },
      })) {
        events.push(ev);
        if (ev.type === 'approval.required') {
          queueMicrotask(() => setLivePreset('turbo'));
        }
      }

      expect(events.filter((e) => e.type === 'approval.required')).toHaveLength(1);
      expect(
        events.some(
          (e) =>
            e.type === 'approval.auto_resolved' &&
            e.callId === 'call_live_1' &&
            e.source === 'policy'
        )
      ).toBe(true);
      expect(execCommands).toEqual([
        'node -e "console.log(1)"',
        'node -e "console.log(2)"',
      ]);
      const tc1 = persisted.find((i) => i.type === 'tool_call' && i.callId === 'call_live_1');
      expect(tc1?.type === 'tool_call' && tc1.approvalAudit?.source).toBe('policy');
      expect(listeners.size).toBe(0);
    }

    // 2. Switching auto -> turbo while Decision Model is evaluating aborts slow DM and auto-approves immediately.
    {
      let livePreset: PermissionPresetId = 'auto';
      const listeners = new Set<(p: PermissionPresetId) => void>();
      const setLivePreset = (next: PermissionPresetId) => {
        livePreset = next;
        for (const l of Array.from(listeners)) l(next);
      };

      const approvalGate = new PendingApprovalRegistry();
      const adapter = new ConfigurableToolAdapter([
        { callId: 'call_dm_live', toolName: 'run_command', argsJson: '{"command":"node -e \\"console.log(99)\\""}' },
      ]);
      const execCommands: string[] = [];
      const stubExecutor = {
        async execute(_toolName: string, args: Record<string, unknown>) {
          execCommands.push(String(args.command ?? ''));
          return { isError: false, summaryLabel: 'ok', outputText: 'ok' };
        },
      } as unknown as LocalWorkspaceToolExecutor;

      const slowDmAdapter: ProviderAdapter = {
        protocol: 'openai-responses',
        async testConnection() {
          return { ok: true, latencyMs: 1, message: 'ok' };
        },
        async *stream(req) {
          await new Promise<void>((resolve, reject) => {
            if (req.signal.aborted) {
              reject(new DOMException('Aborted', 'AbortError'));
              return;
            }
            const timer = setTimeout(resolve, 4_000);
            req.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(new DOMException('Aborted', 'AbortError'));
              },
              { once: true }
            );
          });
          yield {
            type: 'text.delta',
            runId: req.runId,
            itemId: 'dm_slow',
            delta: '{"verdict":"ask","confidence":0.4,"riskCategory":"unknown","reason":"slow"}',
          };
        },
      };

      const events: RunEvent[] = [];
      for await (const ev of runAgentLoop({
        runId: 'run_live_switch_dm',
        conversationId: 'c_live_2',
        turnId: 't_l2',
        provider: fixtureProvider,
        model,
        credentials: { mode: 'none' },
        adapter,
        executor: stubExecutor,
        systemPrompt: 'sys',
        initialHistory: [],
        thinkingEffort: null,
        permissionPreset: 'auto',
        getPermissionPreset: () => livePreset,
        subscribePermissionPreset: (l) => {
          listeners.add(l);
          return () => listeners.delete(l);
        },
        workspaceRoot: root,
        approvalGate,
        decisionModelConfig: {
          mode: 'auto_approve',
          modelId: 'follow_active',
          minConfidence: 0.8,
          timeoutMs: 5_000,
        },
        decisionModelTarget: {
          provider: { ...fixtureProvider, protocol: 'openai-responses' },
          model,
          credentials: { mode: 'api_key', apiKey: 'k' },
          adapter: slowDmAdapter,
        },
        signal: new AbortController().signal,
      })) {
        events.push(ev);
        if (ev.type === 'approval.evaluating') {
          setTimeout(() => setLivePreset('turbo'), 10);
        }
      }

      expect(events.some((e) => e.type === 'approval.required')).toBe(false);
      expect(
        events.some(
          (e) =>
            e.type === 'approval.auto_resolved' &&
            e.callId === 'call_dm_live' &&
            e.source === 'policy'
        )
      ).toBe(true);
      expect(execCommands).toEqual(['node -e "console.log(99)"']);
      expect(listeners.size).toBe(0);
    }

    // 3. Tightening turbo -> review mid-run forces the next tool call to pause for manual approval.
    {
      let livePreset: PermissionPresetId = 'turbo';
      const listeners = new Set<(p: PermissionPresetId) => void>();
      const approvalGate = new PendingApprovalRegistry();
      const adapter = new ConfigurableToolAdapter([
        { callId: 'call_tight_1', toolName: 'read_file', argsJson: '{"path":"a.txt"}' },
        { callId: 'call_tight_2', toolName: 'read_file', argsJson: '{"path":"b.txt"}' },
      ]);
      const execCalls: string[] = [];
      const stubExecutor = {
        async execute(_toolName: string, args: Record<string, unknown>) {
          const p = String(args.path ?? '');
          execCalls.push(p);
          if (p === 'a.txt') {
            livePreset = 'review';
            for (const l of Array.from(listeners)) l('review');
          }
          return { isError: false, summaryLabel: p, outputText: p };
        },
      } as unknown as LocalWorkspaceToolExecutor;

      const events: RunEvent[] = [];
      for await (const ev of runAgentLoop({
        runId: 'run_live_tighten',
        conversationId: 'c_live_3',
        turnId: 't_l3',
        provider: fixtureProvider,
        model,
        credentials: { mode: 'none' },
        adapter,
        executor: stubExecutor,
        systemPrompt: 'sys',
        initialHistory: [],
        thinkingEffort: null,
        permissionPreset: 'turbo',
        getPermissionPreset: () => livePreset,
        subscribePermissionPreset: (l) => {
          listeners.add(l);
          return () => listeners.delete(l);
        },
        workspaceRoot: root,
        approvalGate,
        signal: new AbortController().signal,
      })) {
        events.push(ev);
        if (ev.type === 'approval.required') {
          expect(ev.approval.callId).toBe('call_tight_2');
          queueMicrotask(() => approvalGate.resolve(ev.approval.approvalId, 'allow_once'));
        }
      }

      expect(events.filter((e) => e.type === 'approval.required')).toHaveLength(1);
      expect(execCalls).toEqual(['a.txt', 'b.txt']);
    }

    // 4. Switching auto -> turbo while an active-sandbox `bypassSandbox: true` request is awaiting approval
    //    MUST NOT auto-approve; it stays pending until explicit human decision.
    {
      const activeCaps: SandboxCapabilities = {
        platform: 'linux',
        backend: 'bwrap',
        available: true,
        supportsNetworkIsolation: true,
        supportsPidIsolation: true,
        supportsReadIsolation: true,
        binaryPath: '/usr/bin/bwrap',
        detail: 'ready',
      };
      let livePreset: PermissionPresetId = 'auto';
      const listeners = new Set<(p: PermissionPresetId) => void>();
      const setLivePreset = (next: PermissionPresetId) => {
        livePreset = next;
        for (const l of Array.from(listeners)) l(next);
      };

      const approvalGate = new PendingApprovalRegistry();
      const adapter = new ConfigurableToolAdapter([
        {
          callId: 'call_live_bypass',
          toolName: 'run_command',
          argsJson: '{"command":"curl -I https://example.com","bypassSandbox":true,"bypassReason":"需要联网"}',
        },
      ]);
      const execCalls: Array<{ bypassSandbox?: boolean }> = [];
      const stubExecutor = {
        async execute(_toolName: string, _args: Record<string, unknown>, ctx: { bypassSandbox?: boolean }) {
          execCalls.push({ bypassSandbox: ctx.bypassSandbox });
          return { isError: false, summaryLabel: 'ok', outputText: 'ok' };
        },
      } as unknown as LocalWorkspaceToolExecutor;

      const events: RunEvent[] = [];
      for await (const ev of runAgentLoop({
        runId: 'run_live_bypass_guard',
        conversationId: 'c_live_4',
        turnId: 't_l4',
        provider: fixtureProvider,
        model,
        credentials: { mode: 'none' },
        adapter,
        executor: stubExecutor,
        systemPrompt: 'sys',
        initialHistory: [],
        thinkingEffort: null,
        permissionPreset: 'auto',
        getPermissionPreset: () => livePreset,
        subscribePermissionPreset: (l) => {
          listeners.add(l);
          return () => listeners.delete(l);
        },
        workspaceRoot: root,
        approvalGate,
        sandboxPolicy: {
          mode: 'workspace',
          allowNetwork: false,
          allowBypassInApproval: true,
          stripSensitiveEnv: true,
        },
        sandboxCapabilities: activeCaps,
        signal: new AbortController().signal,
      })) {
        events.push(ev);
        if (ev.type === 'approval.required') {
          setLivePreset('turbo');
          setTimeout(() => {
            approvalGate.resolve(ev.approval.approvalId, {
              decision: 'allow_once',
              bypassSandbox: true,
            });
          }, 15);
        }
      }

      expect(events.some((e) => e.type === 'approval.auto_resolved')).toBe(false);
      expect(events.some((e) => e.type === 'approval.resolved' && e.decision === 'allow_once')).toBe(
        true
      );
      expect(execCalls).toEqual([{ bypassSandbox: true }]);
    }
  });

  it('pauses on ask_user_question, resumes when questionGate resolves, and feeds structured answers back to model', async () => {
    const adapter = new ConfigurableToolAdapter([
      {
        callId: 'call_ask_1',
        toolName: 'ask_user_question',
        argsJson: JSON.stringify({
          title: '确认输出风格',
          questions: [
            {
              id: 'tone',
              question: '偏好哪种风格？',
              selectionMode: 'single',
              options: [{ label: '简洁', recommended: true }, { label: '详尽' }],
            },
          ],
        }),
      },
    ]);
    const approvalGate = new PendingApprovalRegistry();
    const questionGate = new PendingQuestionRegistry();
    const events: RunEvent[] = [];

    for await (const ev of runAgentLoop({
      runId: 'run_ask_1',
      conversationId: 'c_ask_1',
      turnId: 't_ask_1',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: null,
      permissionPreset: 'review',
      workspaceRoot: undefined,
      tools: INTERACTIVE_TOOLS,
      approvalGate,
      questionGate,
      signal: new AbortController().signal,
    })) {
      events.push(ev);
      if (ev.type === 'question.required') {
        setTimeout(() => {
          questionGate.resolve(ev.question.questionId, {
            status: 'submitted',
            answers: [
              {
                questionId: 'tone',
                question: '偏好哪种风格？',
                selectedOptions: ['简洁'],
                customText: '附带要点',
              },
            ],
          });
        }, 10);
      }
    }

    expect(events.some((e) => e.type === 'approval.required')).toBe(false);
    expect(events.some((e) => e.type === 'question.required')).toBe(true);
    expect(events.some((e) => e.type === 'question.resolved')).toBe(true);
    const completed = events.find((e) => e.type === 'tool_call.completed');
    expect(completed?.type === 'tool_call.completed' && completed.summaryLabel).toContain('已回答 1 个问题');

    const finalText = events
      .filter((e): e is Extract<RunEvent, { type: 'text.delta' }> => e.type === 'text.delta')
      .map((e) => e.delta)
      .join('');
    expect(finalText).toContain('简洁');
    expect(finalText).toContain('附带要点');
    expect(events[events.length - 1]?.type).toBe('run.completed');
  });

  it('cancels cleanly when aborted while waiting on ask_user_question and persists terminal tool state', async () => {
    const adapter = new ConfigurableToolAdapter([
      {
        callId: 'call_ask_abort',
        toolName: 'ask_user_question',
        argsJson: JSON.stringify({
          questions: [{ id: 'q1', question: '继续吗？', options: ['是', '否'] }],
        }),
      },
    ]);
    const approvalGate = new PendingApprovalRegistry();
    const questionGate = new PendingQuestionRegistry();
    const ac = new AbortController();
    const persisted = new Map<string, ConversationItem>();
    const events: RunEvent[] = [];

    for await (const ev of runAgentLoop({
      runId: 'run_ask_abort',
      conversationId: 'c_ask_abort',
      turnId: 't_ask_abort',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: null,
      permissionPreset: 'default',
      workspaceRoot: undefined,
      tools: INTERACTIVE_TOOLS,
      approvalGate,
      questionGate,
      signal: ac.signal,
      onPersistItem: (item) => persisted.set(item.id, item),
    })) {
      events.push(ev);
      if (ev.type === 'question.required') {
        setTimeout(() => ac.abort(), 10);
      }
    }

    expect(events[events.length - 1]?.type).toBe('run.cancelled');
    const items = Array.from(persisted.values());
    const toolCall = items.find((i) => i.type === 'tool_call');
    const toolResult = items.find((i) => i.type === 'tool_result');
    expect(toolCall?.type === 'tool_call' && toolCall.status).toBe('cancelled');
    expect(toolResult?.type === 'tool_result' && toolResult.isError).toBe(true);
  });

  it('executes render_chart and render_widget in Chat Mode under review preset without approval and emits non-autoOpen artifacts', async () => {
    const adapter = new ConfigurableToolAdapter([
      {
        callId: 'call_chart_1',
        toolName: 'render_chart',
        argsJson: JSON.stringify({
          title: 'Q1-Q2 对比',
          chartType: 'bar',
          categories: ['Q1', 'Q2'],
          series: [{ name: '增速', values: [12, 24] }],
          unit: '%',
        }),
      },
      {
        callId: 'call_widget_1',
        toolName: 'render_widget',
        argsJson: JSON.stringify({
          title: '复利计算器',
          html: '<div><input id="r" type="range" min="1" max="10" value="5" /></div>',
          height: 280,
        }),
      },
    ]);
    const approvalGate = new PendingApprovalRegistry();
    const events: RunEvent[] = [];

    for await (const ev of runAgentLoop({
      runId: 'run_viz_1',
      conversationId: 'c_viz_1',
      turnId: 't_viz_1',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: null,
      permissionPreset: 'review',
      workspaceRoot: undefined,
      tools: INTERACTIVE_TOOLS,
      approvalGate,
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(events.some((e) => e.type === 'approval.required')).toBe(false);
    const upserts = events.filter(
      (e): e is Extract<RunEvent, { type: 'artifact.upserted' }> => e.type === 'artifact.upserted'
    );
    expect(upserts).toHaveLength(2);
    expect(upserts[0]?.artifact.kind).toBe('chart');
    expect(upserts[0]?.autoOpen).toBe(false);
    expect(upserts[1]?.artifact.kind).toBe('widget');
    expect(upserts[1]?.autoOpen).toBe(false);
    expect(events[events.length - 1]?.type).toBe('run.completed');
  });

  it('executes shared read calls in parallel, enforces exclusive barriers, bounds concurrency, and commits results in source order', async () => {
    writeFileSync(join(root, 'a.txt'), 'alpha', 'utf-8');
    writeFileSync(join(root, 'b.txt'), 'beta', 'utf-8');

    class BatchToolAdapter implements ProviderAdapter {
      readonly protocol = 'fixture' as const;
      private step = 0;

      constructor(
        private readonly batches: Array<Array<{ callId: string; toolName: string; argsJson: string }>>
      ) {}

      async testConnection() {
        return { ok: true, latencyMs: 1, message: 'ok' };
      }

      async *stream(req: ProviderStreamRequest): AsyncIterable<RunEvent> {
        const now = new Date().toISOString();
        yield {
          type: 'run.started',
          runId: req.runId,
          conversationId: req.conversationId,
          turnId: req.turnId,
          modelId: req.model.id,
          timestamp: now,
        };
        const batch = this.batches[this.step++];
        if (batch) {
          for (const c of batch) {
            yield {
              type: 'item.added',
              runId: req.runId,
              item: {
                id: `${req.turnId}_tc_${c.callId}`,
                conversationId: req.conversationId,
                turnId: req.turnId,
                createdAt: now,
                type: 'tool_call',
                callId: c.callId,
                toolName: c.toolName,
                argumentsJson: c.argsJson,
                status: 'streaming_args',
              },
            };
          }
          yield {
            type: 'run.completed',
            runId: req.runId,
            conversationId: req.conversationId,
            finishReason: 'stop',
          };
          return;
        }
        const results = req.items.filter((i) => i.type === 'tool_result');
        yield {
          type: 'item.added',
          runId: req.runId,
          item: {
            id: `${req.turnId}_msg`,
            conversationId: req.conversationId,
            turnId: req.turnId,
            createdAt: now,
            type: 'assistant_message',
            text: '',
            status: 'streaming',
            modelId: req.model.id,
          },
        };
        yield {
          type: 'text.delta',
          runId: req.runId,
          itemId: `${req.turnId}_msg`,
          delta: results.map((r) => `${r.callId}:${r.outputText}`).join('|'),
        };
        yield {
          type: 'run.completed',
          runId: req.runId,
          conversationId: req.conversationId,
          finishReason: 'stop',
        };
      }
    }

    let currentActive = 0;
    let peakActive = 0;
    const timeline: string[] = [];

    class DelayedExecutor extends LocalWorkspaceToolExecutor {
      override async execute(
        toolName: string,
        args: Record<string, unknown>,
        ctx: ToolExecutionContext
      ) {
        currentActive++;
        peakActive = Math.max(peakActive, currentActive);
        timeline.push(`start:${ctx.callId}`);
        try {
          if (ctx.callId === 'r1') await new Promise((r) => setTimeout(r, 70));
          if (ctx.callId === 'r2') await new Promise((r) => setTimeout(r, 15));
          if (ctx.callId === 'r3') await new Promise((r) => setTimeout(r, 30));
          if (ctx.callId === 'r4') await new Promise((r) => setTimeout(r, 25));
          const out = await super.execute(toolName, args, ctx);
          timeline.push(`end:${ctx.callId}`);
          return out;
        } finally {
          currentActive--;
        }
      }
    }

    const adapter = new BatchToolAdapter([
      [
        { callId: 'r1', toolName: 'read_file', argsJson: '{"path":"a.txt"}' },
        { callId: 'r2', toolName: 'read_file', argsJson: '{"path":"b.txt"}' },
        { callId: 'w1', toolName: 'write_file', argsJson: '{"path":"c.txt","content":"gamma"}' },
        { callId: 'r3', toolName: 'read_file', argsJson: '{"path":"c.txt"}' },
        { callId: 'r4', toolName: 'read_file', argsJson: '{"path":"a.txt"}' },
      ],
    ]);

    const persisted: ConversationItem[] = [];
    const persistedById = new Map<string, ConversationItem>();
    const events: RunEvent[] = [];

    for await (const ev of runAgentLoop({
      runId: 'run_parallel_1',
      conversationId: 'c_par_1',
      turnId: 't_par_1',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter,
      executor: new DelayedExecutor(),
      maxParallelTools: 2,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: null,
      permissionPreset: 'auto',
      workspaceRoot: root,
      approvalGate: new PendingApprovalRegistry(),
      signal: new AbortController().signal,
      onPersistItem: (item) => {
        if (!persistedById.has(item.id)) {
          persisted.push(item);
        }
        persistedById.set(item.id, item);
      },
    })) {
      events.push(ev);
    }

    // Peak concurrency respected maxParallelTools=2, and r1 & r2 overlapped
    expect(peakActive).toBe(2);
    // r2 finished before r1, yet both r1 and r2 finished before barrier w1 started
    expect(timeline.indexOf('end:r2')).toBeLessThan(timeline.indexOf('end:r1'));
    expect(timeline.indexOf('end:r1')).toBeLessThan(timeline.indexOf('start:w1'));
    // w1 finished before post-barrier parallel reads r3 and r4 started
    expect(timeline.indexOf('end:w1')).toBeLessThan(timeline.indexOf('start:r3'));
    expect(timeline.indexOf('end:w1')).toBeLessThan(timeline.indexOf('start:r4'));

    // Tool results are committed in strict assistant source order (r1, r2, w1, r3, r4)
    const toolResults = persisted.filter((i) => i.type === 'tool_result');
    expect(toolResults.map((r) => r.callId)).toEqual(['r1', 'r2', 'w1', 'r3', 'r4']);
    expect(toolResults[3]?.outputText).toBe('gamma');

    // Parallel events carry parallelBatchSize=2
    const startedEvents = events.filter(
      (e): e is Extract<RunEvent, { type: 'tool_call.started' }> => e.type === 'tool_call.started'
    );
    expect(startedEvents.find((e) => e.callId === 'r1')?.parallelBatchSize).toBe(2);
    expect(startedEvents.find((e) => e.callId === 'w1')?.parallelBatchSize).toBeUndefined();
    expect(events[events.length - 1]?.type).toBe('run.completed');
  });

  it('reuses allow_session across subsequent calls in the same shared parallel batch under review mode', async () => {
    writeFileSync(join(root, 'x.txt'), 'X', 'utf-8');
    writeFileSync(join(root, 'y.txt'), 'Y', 'utf-8');

    const adapter: ProviderAdapter = {
      protocol: 'fixture',
      async testConnection() {
        return { ok: true, latencyMs: 1, message: 'ok' };
      },
      async *stream(req) {
        const now = new Date().toISOString();
        const hasResults = req.items.some((i) => i.type === 'tool_result');
        if (!hasResults) {
          for (const c of [
            { callId: 's1', path: 'x.txt' },
            { callId: 's2', path: 'y.txt' },
          ]) {
            yield {
              type: 'item.added',
              runId: req.runId,
              item: {
                id: `${req.turnId}_tc_${c.callId}`,
                conversationId: req.conversationId,
                turnId: req.turnId,
                createdAt: now,
                type: 'tool_call',
                callId: c.callId,
                toolName: 'read_file',
                argumentsJson: JSON.stringify({ path: c.path }),
                status: 'streaming_args',
              },
            };
          }
          yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
          return;
        }
        yield {
          type: 'item.added',
          runId: req.runId,
          item: {
            id: `${req.turnId}_msg`,
            conversationId: req.conversationId,
            turnId: req.turnId,
            createdAt: now,
            type: 'assistant_message',
            text: 'done',
            status: 'completed',
            modelId: req.model.id,
          },
        };
        yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
      },
    };

    const approvalGate = new PendingApprovalRegistry();
    const approvalPrompts: string[] = [];
    const events: RunEvent[] = [];

    for await (const ev of runAgentLoop({
      runId: 'run_par_session',
      conversationId: 'c_par_session',
      turnId: 't_par_session',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: null,
      permissionPreset: 'review',
      workspaceRoot: root,
      approvalGate,
      signal: new AbortController().signal,
    })) {
      events.push(ev);
      if (ev.type === 'approval.required') {
        approvalPrompts.push(ev.approval.callId);
        queueMicrotask(() => approvalGate.resolve(ev.approval.approvalId, 'allow_session'));
      }
    }

    // Only the first read_file asks; second auto-resolves via session rule
    expect(approvalPrompts).toEqual(['s1']);
    expect(
      events.some((e) => e.type === 'approval.auto_resolved' && e.callId === 's2' && e.source === 'rule')
    ).toBe(true);
    expect(events[events.length - 1]?.type).toBe('run.completed');
  });

  it('seals all parallel batch items cleanly in source order when aborted mid-batch', async () => {
    writeFileSync(join(root, 'p1.txt'), 'P1', 'utf-8');
    writeFileSync(join(root, 'p2.txt'), 'P2', 'utf-8');

    const adapter: ProviderAdapter = {
      protocol: 'fixture',
      async testConnection() {
        return { ok: true, latencyMs: 1, message: 'ok' };
      },
      async *stream(req) {
        const now = new Date().toISOString();
        for (const c of ['m1', 'm2']) {
          yield {
            type: 'item.added',
            runId: req.runId,
            item: {
              id: `${req.turnId}_tc_${c}`,
              conversationId: req.conversationId,
              turnId: req.turnId,
              createdAt: now,
              type: 'tool_call',
              callId: c,
              toolName: 'read_file',
              argumentsJson: '{"path":"p1.txt"}',
              status: 'streaming_args',
            },
          };
        }
        yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
      },
    };

    class SlowReadExecutor extends LocalWorkspaceToolExecutor {
      override async execute(toolName: string, args: Record<string, unknown>, ctx: ToolExecutionContext) {
        if (ctx.callId === 'm2') {
          await new Promise((r) => setTimeout(r, 400));
        }
        return super.execute(toolName, args, ctx);
      }
    }

    const ac = new AbortController();
    const persistedById = new Map<string, ConversationItem>();
    const persistedOrder: string[] = [];
    const events: RunEvent[] = [];

    for await (const ev of runAgentLoop({
      runId: 'run_par_abort',
      conversationId: 'c_par_abort',
      turnId: 't_par_abort',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter,
      executor: new SlowReadExecutor(),
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: null,
      permissionPreset: 'auto',
      workspaceRoot: root,
      approvalGate: new PendingApprovalRegistry(),
      signal: ac.signal,
      onPersistItem: (item) => {
        if (!persistedById.has(item.id)) {
          persistedOrder.push(item.id);
        }
        persistedById.set(item.id, item);
      },
    })) {
      events.push(ev);
      if (ev.type === 'tool_call.started' && ev.callId === 'm2') {
        setTimeout(() => ac.abort(), 30);
      }
    }

    expect(events[events.length - 1]?.type).toBe('run.cancelled');
    const items = persistedOrder.map((id) => persistedById.get(id)!);
    const results = items.filter((i) => i.type === 'tool_result');
    expect(results.map((r) => r.callId)).toEqual(['m1', 'm2']);
    const calls = items.filter((i) => i.type === 'tool_call');
    expect(calls.every((c) => c.status === 'completed' || c.status === 'cancelled')).toBe(true);
  });

  it('runs background commands via runAgentLoop, injects ambient status into next step, and checks progress', async () => {
    const bgManager = new BackgroundTaskManager({ changeThrottleMs: 0 });
    const seenPrompts: string[] = [];
    let step = 0;

    const adapter: ProviderAdapter = {
      protocol: 'fixture',
      async testConnection() {
        return { ok: true, latencyMs: 1, message: 'ok' };
      },
      async *stream(req) {
        seenPrompts.push(req.systemPrompt);
        const now = new Date().toISOString();
        step++;
        if (step === 1) {
          yield {
            type: 'item.added',
            runId: req.runId,
            item: {
              id: `${req.turnId}_tc_bg`,
              conversationId: req.conversationId,
              turnId: req.turnId,
              createdAt: now,
              type: 'tool_call',
              callId: 'call_bg_start',
              toolName: 'run_command',
              argumentsJson: JSON.stringify({
                command: 'node -e "setTimeout(() => console.log(\'bg-progress-ok\'), 120)"',
                background: true,
                label: '后台进度任务',
                waitSeconds: 0.05,
              }),
              status: 'streaming_args',
            },
          };
          yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
          return;
        }
        if (step === 2) {
          yield {
            type: 'item.added',
            runId: req.runId,
            item: {
              id: `${req.turnId}_tc_chk`,
              conversationId: req.conversationId,
              turnId: req.turnId,
              createdAt: now,
              type: 'tool_call',
              callId: 'call_bg_check',
              toolName: 'check_background_task',
              argumentsJson: JSON.stringify({
                taskId: 'bg_1',
                waitSeconds: 3,
              }),
              status: 'streaming_args',
            },
          };
          yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
          return;
        }
        const lastResult = [...req.items].reverse().find((i) => i.type === 'tool_result');
        yield {
          type: 'item.added',
          runId: req.runId,
          item: {
            id: `${req.turnId}_msg`,
            conversationId: req.conversationId,
            turnId: req.turnId,
            createdAt: now,
            type: 'assistant_message',
            text: '',
            status: 'streaming',
            modelId: req.model.id,
          },
        };
        yield {
          type: 'text.delta',
          runId: req.runId,
          itemId: `${req.turnId}_msg`,
          delta: lastResult?.outputText ?? 'missing',
        };
        yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
      },
    };

    try {
      const events: RunEvent[] = [];
      for await (const ev of runAgentLoop({
        runId: 'run_bg_loop',
        conversationId: 'c_bg_loop',
        turnId: 't_bg_loop',
        provider: fixtureProvider,
        model: DEFAULT_MODEL_CATALOG[0]!,
        credentials: { mode: 'none' },
        adapter,
        backgroundTasks: bgManager,
        systemPrompt: 'sys',
        initialHistory: [],
        thinkingEffort: null,
        permissionPreset: 'turbo',
        workspaceRoot: root,
        approvalGate: new PendingApprovalRegistry(),
        signal: new AbortController().signal,
      })) {
        events.push(ev);
      }

      expect(seenPrompts[0]).toBe('sys');
      expect(seenPrompts[1]).toContain('<background_tasks_status>');
      expect(seenPrompts[1]).toContain('bg_1');
      expect(seenPrompts[2]).not.toContain('<background_tasks_status>');

      const finalText = events
        .filter((e): e is Extract<RunEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.delta)
        .join('');
      expect(finalText).toContain('bg-progress-ok');
      expect(events[events.length - 1]?.type).toBe('run.completed');
    } finally {
      await bgManager.disposeAll();
    }
  });

  it('executes update_focus and update_todos without approval and emits fileChange metadata on edit_file', async () => {
    writeFileSync(join(root, 'target.txt'), 'alpha\nbeta\n', 'utf-8');
    const adapter = new ConfigurableToolAdapter([
      {
        callId: 'call_focus_1',
        toolName: 'update_focus',
        argsJson: JSON.stringify({ focus: '正在修改目标文本文件' }),
      },
      {
        callId: 'call_todos_1',
        toolName: 'update_todos',
        argsJson: JSON.stringify({
          title: '文件修改清单',
          items: [
            { id: 't1', title: '修改 target.txt', status: 'in_progress' },
            { id: 't2', title: '校验结果', status: 'pending' },
          ],
        }),
      },
      {
        callId: 'call_edit_1',
        toolName: 'edit_file',
        argsJson: JSON.stringify({
          path: 'target.txt',
          target: 'beta',
          replacement: 'beta_v2\ngamma',
        }),
      },
    ]);
    const approvalGate = new PendingApprovalRegistry();
    const approvalTools: string[] = [];
    const events: RunEvent[] = [];

    for await (const ev of runAgentLoop({
      runId: 'run_ux_1',
      conversationId: 'c_ux_1',
      turnId: 't_ux_1',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: null,
      permissionPreset: 'review',
      workspaceRoot: root,
      tools: [...MVP_WORKSPACE_TOOLS, ...INTERACTIVE_TOOLS],
      approvalGate,
      signal: new AbortController().signal,
    })) {
      if (ev.type === 'approval.required') {
        approvalTools.push(ev.approval.toolName);
        setTimeout(() => approvalGate.resolve(ev.approval.approvalId, 'allow_once'), 0);
      }
      events.push(ev);
    }

    expect(approvalTools).toEqual(['edit_file']);
    const focusEv = events.find(
      (e): e is Extract<RunEvent, { type: 'turn.focus_updated' }> => e.type === 'turn.focus_updated'
    );
    expect(focusEv?.focus).toBe('正在修改目标文本文件');

    const todosEv = events.find(
      (e): e is Extract<RunEvent, { type: 'turn.todos_updated' }> => e.type === 'turn.todos_updated'
    );
    expect(todosEv?.todoList.title).toBe('文件修改清单');
    expect(todosEv?.todoList.items).toHaveLength(2);

    const editCompleted = events.find(
      (e): e is Extract<RunEvent, { type: 'tool_call.completed' }> =>
        e.type === 'tool_call.completed' && e.callId === 'call_edit_1'
    );
    expect(editCompleted?.fileChange).toEqual({
      path: 'target.txt',
      changeType: 'modified',
      addedLines: 2,
      removedLines: 1,
      artifactId: 'file_target_txt',
    });
    expect(editCompleted?.diffPreview).toContain('-beta');
    expect(editCompleted?.diffPreview).toContain('+beta_v2');
    expect(events[events.length - 1]?.type).toBe('run.completed');
  });

  it('automatically retries transient timeouts and translates exhausted timeout errors to Chinese', async () => {
    let attempts = 0;
    const flakyAdapter: ProviderAdapter = {
      protocol: 'fixture',
      async testConnection() {
        return { ok: true, latencyMs: 1, message: 'ok' };
      },
      async *stream(req): AsyncIterable<RunEvent> {
        attempts++;
        if (attempts === 1) {
          throw new DOMException('Request timed out after 45000ms', 'TimeoutError');
        }
        yield {
          type: 'run.started',
          runId: req.runId,
          conversationId: req.conversationId,
          turnId: req.turnId,
          modelId: req.model.id,
          timestamp: new Date().toISOString(),
        };
        const msgId = `${req.turnId}_msg`;
        yield {
          type: 'item.added',
          runId: req.runId,
          item: {
            id: msgId,
            conversationId: req.conversationId,
            turnId: req.turnId,
            createdAt: new Date().toISOString(),
            type: 'assistant_message',
            text: '',
            status: 'streaming',
            modelId: req.model.id,
          },
        };
        yield { type: 'text.delta', runId: req.runId, itemId: msgId, delta: '重试成功' };
        yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
      },
    };

    const okEvents: RunEvent[] = [];
    for await (const ev of runAgentLoop({
      runId: 'run_retry_ok',
      conversationId: 'c_retry',
      turnId: 't_retry_1',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter: flakyAdapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: null,
      permissionPreset: 'auto',
      approvalGate: new PendingApprovalRegistry(),
      maxRetries: 2,
      retryBaseDelayMs: 5,
      signal: new AbortController().signal,
    })) {
      okEvents.push(ev);
    }

    expect(attempts).toBe(2);
    expect(okEvents.some((e) => e.type === 'run.retrying' && e.attempt === 1 && e.reason === '请求超时')).toBe(true);
    expect(okEvents.some((e) => e.type === 'text.delta' && e.delta === '重试成功')).toBe(true);
    expect(okEvents[okEvents.length - 1]?.type).toBe('run.completed');

    // Exhausted retries should emit a translated Chinese error with retry count
    const alwaysTimeoutAdapter: ProviderAdapter = {
      protocol: 'fixture',
      async testConnection() {
        return { ok: true, latencyMs: 1, message: 'ok' };
      },
      async *stream(): AsyncIterable<RunEvent> {
        throw new DOMException('Request timed out after 45000ms', 'TimeoutError');
      },
    };
    const failEvents: RunEvent[] = [];
    for await (const ev of runAgentLoop({
      runId: 'run_retry_fail',
      conversationId: 'c_retry',
      turnId: 't_retry_2',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter: alwaysTimeoutAdapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: null,
      permissionPreset: 'auto',
      approvalGate: new PendingApprovalRegistry(),
      maxRetries: 2,
      retryBaseDelayMs: 5,
      signal: new AbortController().signal,
    })) {
      failEvents.push(ev);
    }
    expect(failEvents.filter((e) => e.type === 'run.retrying')).toHaveLength(2);
    const errEv = failEvents.find((e): e is Extract<RunEvent, { type: 'run.error' }> => e.type === 'run.error');
    expect(errEv?.message).toContain('请求连接超时');
    expect(errEv?.message).toContain('已自动重试 2 次');

    // Manual abort must cancel immediately without retrying
    const ac = new AbortController();
    let abortAttempts = 0;
    const abortingAdapter: ProviderAdapter = {
      protocol: 'fixture',
      async testConnection() {
        return { ok: true, latencyMs: 1, message: 'ok' };
      },
      async *stream(): AsyncIterable<RunEvent> {
        abortAttempts++;
        ac.abort();
        throw new DOMException('Aborted', 'AbortError');
      },
    };
    const cancelEvents: RunEvent[] = [];
    for await (const ev of runAgentLoop({
      runId: 'run_retry_abort',
      conversationId: 'c_retry',
      turnId: 't_retry_3',
      provider: fixtureProvider,
      model: DEFAULT_MODEL_CATALOG[0]!,
      credentials: { mode: 'none' },
      adapter: abortingAdapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: null,
      permissionPreset: 'auto',
      approvalGate: new PendingApprovalRegistry(),
      maxRetries: 3,
      retryBaseDelayMs: 5,
      signal: ac.signal,
    })) {
      cancelEvents.push(ev);
    }
    expect(abortAttempts).toBe(1);
    expect(cancelEvents.some((e) => e.type === 'run.retrying')).toBe(false);
    expect(cancelEvents[cancelEvents.length - 1]?.type).toBe('run.cancelled');
  });
});
