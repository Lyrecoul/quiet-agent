import type { ArtifactDoc, ContextUsageSnapshot } from './domain.js';
import type { ConversationItem } from './items.js';
import type { ToolRiskLevel } from '../tools/types.js';

export type ApprovalDecision = 'reject' | 'allow_once' | 'allow_session';

export interface ApprovalRequestPayload {
  approvalId: string;
  runId: string;
  callId: string;
  toolName: string;
  riskLevel: ToolRiskLevel;
  /** Human-readable preview shown in the inline paper approval strip. */
  commandOrTarget: string;
  reason: string;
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
      type: 'approval.required';
      runId: string;
      approval: ApprovalRequestPayload;
    }
  | {
      type: 'approval.resolved';
      runId: string;
      approvalId: string;
      decision: ApprovalDecision;
    }
  | {
      type: 'tool_call.started';
      runId: string;
      itemId: string;
      callId: string;
      toolName: string;
      summaryLabel: string;
    }
  | {
      type: 'tool_call.completed';
      runId: string;
      itemId: string;
      callId: string;
      durationMs: number;
      outputPreview: string;
      artifactId?: string;
    }
  | {
      type: 'tool_call.failed';
      runId: string;
      itemId: string;
      callId: string;
      errorMessage: string;
    }
  | {
      type: 'artifact.upserted';
      runId: string;
      artifact: ArtifactDoc;
    }
  | {
      type: 'usage.updated';
      runId: string;
      usage: ContextUsageSnapshot;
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
      type: 'run.error';
      runId: string;
      conversationId: string;
      code: 'auth_failed' | 'rate_limited' | 'network' | 'provider_error' | 'internal';
      message: string;
      retryable: boolean;
    };
