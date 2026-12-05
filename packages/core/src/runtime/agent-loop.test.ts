import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_MODEL_CATALOG } from '../protocol/models.js';
import type { RunEvent } from '../protocol/events.js';
import type { ProviderAdapter, ProviderStreamRequest } from '../providers/adapter.js';
import { PendingApprovalRegistry, runAgentLoop } from './agent-loop.js';

/** Two-step synthetic adapter: step 0 requests write_file; step 1 summarizes tool result. */
class TwoStepToolAdapter implements ProviderAdapter {
  readonly protocol = 'fixture' as const;
  private callCount = 0;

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

    if (this.callCount === 1) {
      yield {
        type: 'item.added',
        runId: req.runId,
        item: {
          id: `${req.turnId}_tc`,
          conversationId: req.conversationId,
          turnId: req.turnId,
          createdAt: now,
          type: 'tool_call',
          callId: 'call_write_1',
          toolName: 'write_file',
          argumentsJson: '',
          status: 'streaming_args',
        },
      };
      yield {
        type: 'tool_call.arguments_delta',
        runId: req.runId,
        itemId: `${req.turnId}_tc`,
        callId: 'call_write_1',
        delta: '{"path":"summary.md","content":"# Done\\nCreated by Agent"}',
      };
      yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
      return;
    }

    const sawToolResult = req.items.some((i) => i.type === 'tool_result' && i.callId === 'call_write_1');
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
      delta: sawToolResult ? '已写入 summary.md 并完成验证。' : '未收到工具结果。',
    };
    yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
  }
}

describe('AgentRuntimeLoop with 4-tier permissions & inline approval pause/resume', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'quiet-agent-loop-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('pauses on approval.required under default preset, resumes on allow_once, upserts artifact, and finishes turn', async () => {
    const approvalGate = new PendingApprovalRegistry();
    const adapter = new TwoStepToolAdapter();
    const model = DEFAULT_MODEL_CATALOG[0]!;
    const events: RunEvent[] = [];

    for await (const ev of runAgentLoop({
      runId: 'run_loop_1',
      conversationId: 'c1',
      turnId: 't1',
      provider: {
        id: 'fixture',
        name: 'Fixture',
        protocol: 'fixture',
        authMode: 'none',
        enabled: true,
        hasStoredSecret: true,
      },
      model,
      credentials: { mode: 'none' },
      adapter,
      systemPrompt: 'sys',
      initialHistory: [],
      thinkingEffort: 'high',
      permissionPreset: 'default', // write_file requires approval under default preset!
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

  it('handles user rejection gracefully without executing the tool', async () => {
    const approvalGate = new PendingApprovalRegistry();
    const adapter = new TwoStepToolAdapter();
    const model = DEFAULT_MODEL_CATALOG[0]!;
    const events: RunEvent[] = [];

    for await (const ev of runAgentLoop({
      runId: 'run_loop_2',
      conversationId: 'c1',
      turnId: 't2',
      provider: {
        id: 'fixture',
        name: 'Fixture',
        protocol: 'fixture',
        authMode: 'none',
        enabled: true,
        hasStoredSecret: true,
      },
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
        queueMicrotask(() => approvalGate.resolve(ev.approval.approvalId, 'reject'));
      }
    }

    expect(events.some((e) => e.type === 'approval.resolved' && e.decision === 'reject')).toBe(true);
    expect(events.some((e) => e.type === 'tool_call.failed')).toBe(true);
    expect(events.some((e) => e.type === 'artifact.upserted')).toBe(false);
    expect(events[events.length - 1]?.type).toBe('run.completed');
  });
});
