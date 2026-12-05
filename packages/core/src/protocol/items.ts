import type { ProviderProtocol } from './models.js';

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
      reasoningContent: string;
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
  | 'running'
  | 'completed'
  | 'rejected'
  | 'failed';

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
}

export interface ToolResultItem extends BaseConversationItem {
  type: 'tool_result';
  callId: string;
  toolName: string;
  outputText: string;
  isError: boolean;
  artifactId?: string;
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
}

export type ConversationItem =
  | UserMessageItem
  | ReasoningItem
  | ToolCallItem
  | ToolResultItem
  | AssistantMessageItem
  | CompactionItem;
