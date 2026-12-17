import type { ArtifactDoc, ContextUsageSnapshot } from './domain.js';
import type {
  TodoListSpec,
  UserQuestionRequestPayload,
  UserQuestionResolution,
} from '../interactive/types.js';
import type { CompactionItem, ConversationItem, FileChangeMeta } from './items.js';
import type { ApprovalRule, SandboxBackend } from './models.js';
import type { ToolRiskLevel } from '../tools/types.js';

export type ApprovalDecision = 'reject' | 'allow_once' | 'allow_session' | 'allow_always';

export interface ApprovalResolution {
  decision: ApprovalDecision;
  /** Optional explanation supplied by the user when rejecting, fed back into the agent loop. */
  feedback?: string;
  /** When true, executes this run_command outside the OS sandbox (if permitted). */
  bypassSandbox?: boolean;
  /** Optional rule pattern remembered when `allow_session` or `allow_always` is chosen. */
  rulePattern?: string;
}

export type DecisionModelVerdict = 'approve' | 'ask' | 'deny';

export interface DecisionModelAssessment {
  verdict: DecisionModelVerdict;
  confidence: number;
  riskCategory: string;
  reason: string;
  modelId: string;
  modelName: string;
  latencyMs: number;
  fallback?: boolean;
}

export interface ApprovalRequestPayload {
  approvalId: string;
  runId: string;
  callId: string;
  toolName: string;
  riskLevel: ToolRiskLevel;
  /** Human-readable preview shown in the inline paper approval strip. */
  commandOrTarget: string;
  reason: string;
  /** Parsed tool arguments for structured diff/file/command preview. */
  args?: Record<string, unknown>;
  /** Bound workspace directory where the tool will operate. */
  workspaceRoot?: string;
  /** Suggested command or path prefix for session / persistent allow rules. */
  suggestedRulePattern?: string;
  /** Detected static risk flags (e.g. `shell_chain`, `network`, `destructive`). */
  riskFlags?: string[];
  /** Whether execution is planned inside the OS sandbox if approved. */
  sandboxPlanned?: boolean;
  sandboxBackend?: SandboxBackend;
  sandboxNetworkAllowed?: boolean;
  canBypassSandbox?: boolean;
  /** True when the model explicitly requested running this command outside the OS sandbox. */
  bypassSandboxRequested?: boolean;
  /** Optional concise reason supplied by the model for requesting sandbox bypass. */
  bypassSandboxReason?: string;
  /** Optional AI risk evaluation from the Decision Model. */
  decisionModel?: DecisionModelAssessment;
}

/**
 * Provider-agnostic semantic streaming events emitted by Harness Core to Renderer.
 * Mirrors the OpenAI Responses / Open Responses lifecycle (`added` -> `delta` -> `completed`).
 */
export type RunEvent =
  | {
      type: 'run.started';
      runId: string;
      conversationId: string;
      turnId: string;
      modelId: string;
      timestamp: string;
    }
  | {
      type: 'item.added';
      runId: string;
      item: ConversationItem;
    }
  | {
      type: 'reasoning.delta';
      runId: string;
      itemId: string;
      delta: string;
    }
  | {
      type: 'reasoning.completed';
      runId: string;
      itemId: string;
      durationMs: number;
    }
  | {
      type: 'text.delta';
      runId: string;
      itemId: string;
      delta: string;
    }
  | {
      type: 'tool_call.arguments_delta';
      runId: string;
      itemId: string;
      callId: string;
      delta: string;
    }
  | {
      type: 'approval.evaluating';
      runId: string;
      callId: string;
      toolName: string;
      commandOrTarget: string;
      modelName: string;
    }
  | {
      type: 'approval.required';
      runId: string;
      approval: ApprovalRequestPayload;
    }
  | {
      type: 'approval.resolved';
      runId: string;
      approvalId: string;
      decision: ApprovalDecision;
      feedback?: string;
      bypassSandbox?: boolean;
      ruleAdded?: ApprovalRule;
    }
  | {
      type: 'approval.auto_resolved';
      runId: string;
      callId: string;
      toolName: string;
      riskLevel: ToolRiskLevel;
      commandOrTarget: string;
      source: 'decision_model' | 'rule' | 'policy';
      reason: string;
      sandboxPlanned?: boolean;
      sandboxBackend?: SandboxBackend;
      decisionModel?: DecisionModelAssessment;
    }
  | {
      type: 'tool_call.started';
      runId: string;
      itemId: string;
      callId: string;
      toolName: string;
      summaryLabel: string;
      fullCommand?: string;
      sandboxed?: boolean;
      sandboxBackend?: SandboxBackend;
      parallelGroupId?: string;
      parallelBatchSize?: number;
      backgroundTaskId?: string;
    }
  | {
      type: 'tool_call.completed';
      runId: string;
      itemId: string;
      callId: string;
      durationMs: number;
      outputPreview: string;
      summaryLabel?: string;
      artifactId?: string;
      fileChange?: FileChangeMeta;
      diffPreview?: string;
      sandboxed?: boolean;
      sandboxBackend?: SandboxBackend;
      parallelGroupId?: string;
      parallelBatchSize?: number;
      backgroundTaskId?: string;
    }
  | {
      type: 'turn.focus_updated';
      runId: string;
      turnId: string;
      callId: string;
      focus: string;
    }
  | {
      type: 'turn.todos_updated';
      runId: string;
      turnId: string;
      callId: string;
      todoList: TodoListSpec;
    }
  | {
      type: 'tool_call.failed';
      runId: string;
      itemId: string;
      callId: string;
      errorMessage: string;
      summaryLabel?: string;
      durationMs?: number;
    }
  | {
      type: 'question.required';
      runId: string;
      question: UserQuestionRequestPayload;
    }
  | {
      type: 'question.resolved';
      runId: string;
      questionId: string;
      resolution: UserQuestionResolution;
    }
  | {
      type: 'artifact.upserted';
      runId: string;
      artifact: ArtifactDoc;
      callId?: string;
      autoOpen?: boolean;
    }
  | {
      type: 'usage.updated';
      runId: string;
      usage: ContextUsageSnapshot;
    }
  | {
      type: 'context.compacted';
      runId: string;
      conversationId: string;
      item: CompactionItem;
      usage: ContextUsageSnapshot;
      automatic: boolean;
      items?: ConversationItem[];
    }
  | {
      type: 'run.completed';
      runId: string;
      conversationId: string;
      finishReason: 'stop' | 'max_tokens' | 'tool_limit';
    }
  | {
      type: 'run.cancelled';
      runId: string;
      conversationId: string;
    }
  | {
      type: 'run.retrying';
      runId: string;
      conversationId: string;
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      reason: string;
    }
  | {
      type: 'run.error';
      runId: string;
      conversationId: string;
      code: 'auth_failed' | 'rate_limited' | 'network' | 'provider_error' | 'internal';
      message: string;
      retryable: boolean;
    };
