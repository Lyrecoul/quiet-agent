import { classifyCommandRisk, evaluateToolPermission } from '../policy/permissions.js';
import type { ApprovalDecision, RunEvent } from '../protocol/events.js';
import type { ConversationItem, ToolCallItem, ToolResultItem } from '../protocol/items.js';
import type { ModelDefinition, PermissionPresetId, ProviderConfig, ThinkingEffort } from '../protocol/models.js';
import type { ProviderAdapter, ResolvedCredentials } from '../providers/adapter.js';
import { LocalWorkspaceToolExecutor } from '../tools/executor.js';
import { MVP_WORKSPACE_TOOLS, type LocalToolDefinition, type ToolRiskLevel } from '../tools/types.js';

export interface ApprovalGate {
  waitForDecision(approvalId: string, signal: AbortSignal): Promise<ApprovalDecision>;
}

/**
 * Simple in-memory approval gate used by Electron Main IPC (`run:resolveApproval`) and tests.
 */
export class PendingApprovalRegistry implements ApprovalGate {
  private readonly waiters = new Map<string, (decision: ApprovalDecision) => void>();

  waitForDecision(approvalId: string, signal: AbortSignal): Promise<ApprovalDecision> {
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

      this.waiters.set(approvalId, (decision) => {
        signal.removeEventListener('abort', onAbort);
        this.waiters.delete(approvalId);
        resolve(decision);
      });
    });
  }

  resolve(approvalId: string, decision: ApprovalDecision): boolean {
    const fn = this.waiters.get(approvalId);
    if (!fn) return false;
    fn(decision);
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
  initialHistory: ConversationItem[];
  thinkingEffort: ThinkingEffort | null;
  permissionPreset: PermissionPresetId;
  workspaceRoot?: string;
  tools?: LocalToolDefinition[];
  executor?: LocalWorkspaceToolExecutor;
  approvalGate: ApprovalGate;
  sessionAllowedTools?: Set<string>;
  maxSteps?: number;
  signal: AbortSignal;
  onPersistItem?: (item: ConversationItem) => void;
}

function formatApprovalTarget(toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'run_command') return String(args.command ?? '');
  if (typeof args.path === 'string') return `${toolName} · ${args.path}`;
  return `${toolName}(${JSON.stringify(args).slice(0, 80)})`;
}

function getToolRisk(toolName: string, args: Record<string, unknown>, tools: LocalToolDefinition[]): ToolRiskLevel {
  if (toolName === 'run_command') {
    return classifyCommandRisk(String(args.command ?? ''));
  }
  return tools.find((t) => t.name === toolName)?.defaultRisk ?? 'command_sensitive';
}

/**
 * Multi-turn Agent Runtime Loop:
 * Streams model output -> enforces 4-tier permission policy -> pauses for inline approval
 * when needed -> executes local workspace tools -> upserts artifacts -> feeds results back
 * to the model (preserving providerOpaque reasoning/signatures) until final response.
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
    thinkingEffort,
    permissionPreset,
    workspaceRoot,
    approvalGate,
    signal,
    onPersistItem,
  } = params;

  const tools = params.tools ?? MVP_WORKSPACE_TOOLS;
  const executor = params.executor ?? new LocalWorkspaceToolExecutor();
  const sessionAllowedTools = params.sessionAllowedTools ?? new Set<string>();
  const maxSteps = params.maxSteps ?? 8;
  const history: ConversationItem[] = [...params.initialHistory];

  const persist = (item: ConversationItem) => {
    const idx = history.findIndex((i) => i.id === item.id);
    if (idx >= 0) history[idx] = item;
    else history.push(item);
    onPersistItem?.(item);
  };

  for (let step = 0; step < maxSteps; step++) {
    const stepTurnId = step === 0 ? turnId : `${turnId}_s${step}`;
    const stepToolCalls = new Map<string, ToolCallItem>();
    const stepItemsById = new Map<string, ConversationItem>();
    let emittedCompleted = false;

    for await (const ev of adapter.stream({
      runId,
      conversationId,
      turnId: stepTurnId,
      provider,
      model,
      credentials,
      systemPrompt,
      items: history,
      tools,
      thinkingEffort,
      signal,
    })) {
      if (ev.type === 'run.started') {
        if (step === 0) yield ev;
        continue;
      }

      if (ev.type === 'item.added') {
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
          persist(updated);
        }
        yield ev;
        continue;
      }

      if (ev.type === 'text.delta') {
        const cur = stepItemsById.get(ev.itemId);
        if (cur?.type === 'assistant_message') {
          const updated = { ...cur, text: cur.text + ev.delta };
          stepItemsById.set(ev.itemId, updated);
          persist(updated);
        }
        yield ev;
        continue;
      }

      if (ev.type === 'tool_call.arguments_delta') {
        const tc = stepToolCalls.get(ev.callId);
        if (tc) {
          const updated: ToolCallItem = { ...tc, argumentsJson: tc.argumentsJson + ev.delta };
          stepToolCalls.set(ev.callId, updated);
          persist(updated);
        }
        yield ev;
        continue;
      }

      if (ev.type === 'run.completed') {
        emittedCompleted = true;
        // Delay emitting final run.completed until we know whether tool calls need another turn
        continue;
      }

      if (ev.type === 'run.error' || ev.type === 'run.cancelled') {
        yield ev;
        return;
      }

      yield ev;
    }

    // If the model didn't emit any tool calls (or fixture already ran synthetic tools), we are done!
    const pendingCalls = Array.from(stepToolCalls.values()).filter((tc) => tc.status === 'streaming_args');
    if (pendingCalls.length === 0) {
      yield {
        type: 'run.completed',
        runId,
        conversationId,
        finishReason: emittedCompleted ? 'stop' : 'stop',
      };
      return;
    }

    // Execute each requested tool call with 4-tier permission governance
    for (const tc of pendingCalls) {
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = tc.argumentsJson ? (JSON.parse(tc.argumentsJson) as Record<string, unknown>) : {};
      } catch {
        parsedArgs = {};
      }

      const riskLevel = getToolRisk(tc.toolName, parsedArgs, tools);
      const policy = evaluateToolPermission({
        preset: permissionPreset,
        toolName: tc.toolName,
        riskLevel,
        sessionAllowedTools,
      });

      if (policy.action === 'ask') {
        const approvalId = `appr_${runId}_${tc.callId}`;
        persist({ ...tc, status: 'awaiting_approval' });
        yield {
          type: 'approval.required',
          runId,
          approval: {
            approvalId,
            runId,
            callId: tc.callId,
            toolName: tc.toolName,
            riskLevel,
            commandOrTarget: formatApprovalTarget(tc.toolName, parsedArgs),
            reason: policy.reason,
          },
        };

        const decision = await approvalGate.waitForDecision(approvalId, signal);
        yield { type: 'approval.resolved', runId, approvalId, decision };

        if (decision === 'reject') {
          persist({ ...tc, status: 'rejected' });
          const errMsg = '用户已拒绝执行该工具调用。';
          yield {
            type: 'tool_call.failed',
            runId,
            itemId: tc.id,
            callId: tc.callId,
            errorMessage: errMsg,
          };
          const rejectedResult: ToolResultItem = {
            id: `${stepTurnId}_res_${tc.callId}`,
            conversationId,
            turnId: stepTurnId,
            createdAt: new Date().toISOString(),
            type: 'tool_result',
            callId: tc.callId,
            toolName: tc.toolName,
            outputText: errMsg,
            isError: true,
          };
          persist(rejectedResult);
          continue;
        }

        if (decision === 'allow_session') {
          sessionAllowedTools.add(tc.toolName);
        }
      }

      const startedAt = Date.now();
      persist({ ...tc, status: 'running' });
      yield {
        type: 'tool_call.started',
        runId,
        itemId: tc.id,
        callId: tc.callId,
        toolName: tc.toolName,
        summaryLabel: `正在执行 ${formatApprovalTarget(tc.toolName, parsedArgs)}…`,
      };

      const res = await executor.execute(tc.toolName, parsedArgs, {
        workspaceRoot,
        conversationId,
        signal,
      });
      const durationMs = Date.now() - startedAt;

      if (res.artifact) {
        yield { type: 'artifact.upserted', runId, artifact: res.artifact };
      }

      if (res.isError) {
        persist({ ...tc, status: 'failed', durationMs, summaryLabel: res.summaryLabel });
        yield {
          type: 'tool_call.failed',
          runId,
          itemId: tc.id,
          callId: tc.callId,
          errorMessage: res.outputText,
        };
      } else {
        persist({
          ...tc,
          status: 'completed',
          durationMs,
          summaryLabel: res.summaryLabel,
          artifactId: res.artifact?.id,
        });
        yield {
          type: 'tool_call.completed',
          runId,
          itemId: tc.id,
          callId: tc.callId,
          durationMs,
          outputPreview: res.outputText.slice(0, 180),
          artifactId: res.artifact?.id,
        };
      }

      const toolResultItem: ToolResultItem = {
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
      };
      persist(toolResultItem);
    }
  }

  yield { type: 'run.completed', runId, conversationId, finishReason: 'tool_limit' };
}
