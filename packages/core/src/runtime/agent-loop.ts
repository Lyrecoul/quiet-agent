import {
  analyzeCommandRisk,
  evaluateToolPermission,
  formatSessionRuleKey,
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
import type { ProviderAdapter, ResolvedCredentials } from '../providers/adapter.js';
import { detectSandboxCapabilities } from '../sandbox/sandbox.js';
import { LocalWorkspaceToolExecutor } from '../tools/executor.js';
import { MVP_WORKSPACE_TOOLS, type LocalToolDefinition, type ToolRiskLevel } from '../tools/types.js';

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
  initialHistory: ConversationItem[];
  thinkingEffort: ThinkingEffort | null;
  permissionPreset: PermissionPresetId;
  workspaceRoot?: string;
  tools?: LocalToolDefinition[];
  executor?: LocalWorkspaceToolExecutor;
  approvalGate: ApprovalGate;
  sessionAllowedTools?: Set<string>;
  persistentRules?: ApprovalRule[];
  sandboxPolicy?: SandboxPolicyConfig;
  sandboxCapabilities?: SandboxCapabilities;
  decisionModelConfig?: DecisionModelConfig;
  decisionModelTarget?: DecisionModelTarget;
  onAddApprovalRule?: (rule: ApprovalRule) => void;
  maxSteps?: number;
  signal: AbortSignal;
  onPersistItem?: (item: ConversationItem) => void;
}

function formatApprovalTarget(toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'run_command') return String(args.command ?? '');
  if (typeof args.path === 'string') return `${toolName} · ${args.path}`;
  return `${toolName}(${JSON.stringify(args).slice(0, 80)})`;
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

/**
 * Multi-turn Agent Runtime Loop:
 * Streams model output -> enforces 4-tier permission policy & persistent/session rules ->
 * optionally consults Decision Model (auto-approve in `auto` preset / risk-assist in `default`) ->
 * pauses for inline approval when needed (supporting reject feedback, sandbox bypass, and rule creation) ->
 * executes local workspace tools (sandboxed via bwrap / Seatbelt when available) ->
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
    thinkingEffort,
    permissionPreset,
    workspaceRoot,
    approvalGate,
    sandboxPolicy,
    decisionModelConfig,
    decisionModelTarget,
    onAddApprovalRule,
    signal,
    onPersistItem,
  } = params;

  const tools = params.tools ?? MVP_WORKSPACE_TOOLS;
  const executor = params.executor ?? new LocalWorkspaceToolExecutor();
  const sessionAllowedTools = params.sessionAllowedTools ?? new Set<string>();
  const persistentRules: ApprovalRule[] = [...(params.persistentRules ?? [])];
  const sandboxCaps = params.sandboxCapabilities ?? detectSandboxCapabilities();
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

    const latestUserIntent = getLatestUserIntent(history);

    // Execute each requested tool call with 4-tier permission, Decision Model, and Sandbox governance
    for (const tc of pendingCalls) {
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = tc.argumentsJson ? (JSON.parse(tc.argumentsJson) as Record<string, unknown>) : {};
      } catch {
        parsedArgs = {};
      }

      const commandAnalysis =
        tc.toolName === 'run_command'
          ? analyzeCommandRisk(String(parsedArgs.command ?? ''))
          : undefined;
      const riskLevel: ToolRiskLevel =
        commandAnalysis?.riskLevel ??
        tools.find((t) => t.name === tc.toolName)?.defaultRisk ??
        'command_sensitive';

      const policy = evaluateToolPermission({
        preset: permissionPreset,
        toolName: tc.toolName,
        riskLevel,
        args: parsedArgs,
        commandAnalysis,
        sessionAllowedTools,
        persistentRules,
      });

      const targetLabel = formatApprovalTarget(tc.toolName, parsedArgs);
      const isCommandTool = tc.toolName === 'run_command';
      const sandboxPlanned = Boolean(
        isCommandTool && sandboxPolicy?.mode === 'workspace' && sandboxCaps.available
      );
      const sandboxNetworkAllowed = Boolean(sandboxPolicy?.allowNetwork);
      const canBypassSandbox = Boolean(
        sandboxPlanned && (sandboxPolicy?.allowBypassInApproval ?? true)
      );

      let bypassSandbox = false;
      let approvalAudit: ToolApprovalAudit | undefined;

      // Case 1: Blocked by explicit user denylist rule
      if (policy.action === 'deny') {
        approvalAudit = {
          decision: 'reject',
          source: 'rule',
          reason: policy.reason,
        };
        persist({ ...tc, status: 'rejected', riskLevel, approvalAudit });
        yield {
          type: 'tool_call.failed',
          runId,
          itemId: tc.id,
          callId: tc.callId,
          errorMessage: policy.reason,
        };
        const deniedResult: ToolResultItem = {
          id: `${stepTurnId}_res_${tc.callId}`,
          conversationId,
          turnId: stepTurnId,
          createdAt: new Date().toISOString(),
          type: 'tool_result',
          callId: tc.callId,
          toolName: tc.toolName,
          outputText: `工具调用被本地安全规则拒绝：${policy.reason}`,
          isError: true,
        };
        persist(deniedResult);
        continue;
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
          riskLevel,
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
        let autoApprovedByDecisionModel = false;

        const shouldInvokeDecisionModel = Boolean(
          decisionModelConfig &&
            decisionModelConfig.mode !== 'off' &&
            policy.eligibleForDecisionModel &&
            decisionModelTarget &&
            (permissionPreset === 'auto' || permissionPreset === 'default')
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

          dmAssessment = await evaluateWithDecisionModel({
            runId,
            conversationId,
            callId: tc.callId,
            toolName: tc.toolName,
            args: parsedArgs,
            riskLevel,
            riskFlags: policy.riskFlags ?? [],
            workspaceRoot,
            latestUserIntent,
            sandboxPlanned,
            sandboxBackend: sandboxPlanned ? sandboxCaps.backend : 'none',
            sandboxNetworkAllowed,
            config: decisionModelConfig,
            target: decisionModelTarget,
            signal,
          });

          const canAutoApprove =
            permissionPreset === 'auto' &&
            decisionModelConfig.mode === 'auto_approve' &&
            !commandAnalysis?.hardBlockedFromAutoApprove &&
            dmAssessment.verdict === 'approve' &&
            dmAssessment.confidence >= decisionModelConfig.minConfidence;

          if (canAutoApprove) {
            autoApprovedByDecisionModel = true;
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
              riskLevel,
              commandOrTarget: targetLabel,
              source: 'decision_model',
              reason: dmAssessment.reason,
              sandboxPlanned,
              sandboxBackend: sandboxPlanned ? sandboxCaps.backend : 'none',
              decisionModel: dmAssessment,
            };
          }
        }

        if (!autoApprovedByDecisionModel) {
          const approvalId = `appr_${runId}_${tc.callId}`;
          persist({ ...tc, status: 'awaiting_approval', riskLevel });
          yield {
            type: 'approval.required',
            runId,
            approval: {
              approvalId,
              runId,
              callId: tc.callId,
              toolName: tc.toolName,
              riskLevel,
              commandOrTarget: targetLabel,
              reason: policy.reason,
              args: parsedArgs,
              workspaceRoot,
              suggestedRulePattern: policy.suggestedRulePattern,
              riskFlags: policy.riskFlags,
              sandboxPlanned,
              sandboxBackend: sandboxPlanned ? sandboxCaps.backend : 'none',
              sandboxNetworkAllowed,
              canBypassSandbox,
              decisionModel: dmAssessment,
            },
          };

          const resolution = await approvalGate.waitForDecision(approvalId, signal);
          const decision = resolution.decision;
          bypassSandbox = Boolean(resolution.bypassSandbox && canBypassSandbox);

          let ruleAdded: ApprovalRule | undefined;
          if (decision === 'allow_session') {
            const pattern = resolution.rulePattern ?? policy.suggestedRulePattern;
            sessionAllowedTools.add(formatSessionRuleKey(tc.toolName, pattern));
          } else if (decision === 'allow_always') {
            const pattern = resolution.rulePattern ?? policy.suggestedRulePattern;
            // Persist rule & also allow for current session immediately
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
            persist({ ...tc, status: 'rejected', riskLevel, approvalAudit });
            const errMsg = approvalAudit.feedback
              ? `用户已拒绝执行该工具调用。用户说明：${approvalAudit.feedback}`
              : '用户已拒绝执行该工具调用。';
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
        }
      }

      const willRunSandboxed = Boolean(sandboxPlanned && !bypassSandbox);
      const startedAt = Date.now();
      persist({
        ...tc,
        status: 'running',
        riskLevel,
        sandboxed: isCommandTool ? willRunSandboxed : undefined,
        sandboxBackend: isCommandTool ? (willRunSandboxed ? sandboxCaps.backend : 'none') : undefined,
        approvalAudit,
      });
      const compactTarget = targetLabel.length > 56 ? `${targetLabel.slice(0, 56)}…` : targetLabel;
      yield {
        type: 'tool_call.started',
        runId,
        itemId: tc.id,
        callId: tc.callId,
        toolName: tc.toolName,
        summaryLabel: `正在执行 ${compactTarget}`,
        fullCommand: isCommandTool ? String(parsedArgs.command ?? '') : undefined,
        sandboxed: isCommandTool ? willRunSandboxed : undefined,
        sandboxBackend: isCommandTool ? (willRunSandboxed ? sandboxCaps.backend : 'none') : undefined,
      };

      const res = await executor.execute(tc.toolName, parsedArgs, {
        workspaceRoot,
        conversationId,
        signal,
        sandboxPolicy,
        sandboxCapabilities: sandboxCaps,
        bypassSandbox,
      });
      const durationMs = Date.now() - startedAt;

      if (res.artifact) {
        yield { type: 'artifact.upserted', runId, artifact: res.artifact };
      }

      if (res.isError) {
        persist({
          ...tc,
          status: 'failed',
          durationMs,
          summaryLabel: res.summaryLabel,
          riskLevel,
          sandboxed: res.sandboxed,
          sandboxBackend: res.sandboxBackend,
          approvalAudit,
        });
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
          riskLevel,
          sandboxed: res.sandboxed,
          sandboxBackend: res.sandboxBackend,
          approvalAudit,
        });
        yield {
          type: 'tool_call.completed',
          runId,
          itemId: tc.id,
          callId: tc.callId,
          durationMs,
          outputPreview: res.outputText.slice(0, 180),
          summaryLabel: res.summaryLabel,
          artifactId: res.artifact?.id,
          sandboxed: res.sandboxed,
          sandboxBackend: res.sandboxBackend,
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
