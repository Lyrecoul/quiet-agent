import type { AttachmentItem, QuotedReplyRef } from './domain.js';
import type { ProviderProtocol, SandboxBackend } from './models.js';
import type { ToolRiskLevel } from '../tools/types.js';

/**
 * Opaque provider-specific state that MUST be echoed verbatim during multi-turn tool loops
 * when continuing with the same protocol, and stripped gracefully if the user switches providers.
 */
export type ProviderOpaquePayload =
  | {
      protocol: 'openai-responses';
      kind: 'reasoning_encrypted_content' | 'compaction_encrypted_content';
      itemId?: string;
      encryptedContent: string;
    }
  | {
      protocol: 'anthropic-messages';
      kind: 'thinking_signature';
      signature: string;
      redactedData?: string;
    }
  | {
      protocol: 'google-gemini';
      kind: 'thought_signature';
      signature: string;
    }
  | {
      protocol: 'openai-chat-compat';
      kind: 'deepseek_reasoning_content';
      /** Optional legacy override; when omitted, `item.text` is echoed to avoid 2x storage duplication. */
      reasoningContent?: string;
    };

export interface BaseConversationItem {
  id: string;
  conversationId: string;
  turnId: string;
  createdAt: string;
  providerOpaque?: ProviderOpaquePayload;
}

export interface UserMessageItem extends BaseConversationItem {
  type: 'user_message';
  text: string;
  attachmentIds: string[];
  /** Full attachment payloads persisted alongside the user message. */
  attachments?: AttachmentItem[];
  /** Optional Telegram-style quoted reply reference to a prior message/selection. */
  quotedReply?: QuotedReplyRef;
}

export interface ReasoningItem extends BaseConversationItem {
  type: 'reasoning';
  /** Human-readable thinking summary or raw thought text. */
  text: string;
  status: 'streaming' | 'completed';
  durationMs?: number;
}

export type ToolExecutionStatus =
  | 'streaming_args'
  | 'awaiting_approval'
  | 'awaiting_input'
  | 'running'
  | 'completed'
  | 'rejected'
  | 'cancelled'
  | 'failed';

export interface ToolApprovalAudit {
  decision: 'reject' | 'allow_once' | 'allow_session' | 'allow_always' | 'auto_approved';
  source: 'user' | 'decision_model' | 'rule' | 'policy';
  reason?: string;
  feedback?: string;
  bypassSandbox?: boolean;
  bypassSandboxRequested?: boolean;
  bypassSandboxReason?: string;
  modelName?: string;
  confidence?: number;
}

export interface FileChangeMeta {
  path: string;
  changeType: 'created' | 'modified';
  addedLines: number;
  removedLines: number;
  artifactId?: string;
}

export interface ToolCallItem extends BaseConversationItem {
  type: 'tool_call';
  callId: string;
  toolName: string;
  /** Raw JSON string while streaming; parsed object once complete. */
  argumentsJson: string;
  status: ToolExecutionStatus;
  summaryLabel?: string;
  durationMs?: number;
  artifactId?: string;
  fileChange?: FileChangeMeta;
  riskLevel?: ToolRiskLevel;
  sandboxed?: boolean;
  sandboxBackend?: SandboxBackend;
  approvalAudit?: ToolApprovalAudit;
  backgroundTaskId?: string;
  parallelGroupId?: string;
  parallelBatchSize?: number;
}

export interface ToolResultImage {
  mimeType: string;
  dataUrl: string;
  label?: string;
}

export interface ToolResultItem extends BaseConversationItem {
  type: 'tool_result';
  callId: string;
  toolName: string;
  outputText: string;
  isError: boolean;
  artifactId?: string;
  /** Optional multimodal images returned by tools (e.g. rendered document pages). */
  images?: ToolResultImage[];
}

export interface AssistantMessageItem extends BaseConversationItem {
  type: 'assistant_message';
  text: string;
  status: 'streaming' | 'completed' | 'aborted' | 'error';
  modelId: string;
  errorMessage?: string;
}

export interface CompactionItem extends BaseConversationItem {
  type: 'compaction';
  summaryText: string;
  tokensBefore: number;
  tokensAfter: number;
  /** Number of older user turns folded into this compaction boundary. */
  compactedTurns?: number;
  /** Strategy used to produce this compaction summary. */
  strategy?: 'native' | 'model_summary' | 'extractive';
  /** True when triggered automatically by context-window threshold during an agent run. */
  automatic?: boolean;
}

export type ConversationItem =
  | UserMessageItem
  | ReasoningItem
  | ToolCallItem
  | ToolResultItem
  | AssistantMessageItem
  | CompactionItem;
