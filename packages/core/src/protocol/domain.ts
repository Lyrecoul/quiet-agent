import {
  DEFAULT_DECISION_MODEL_CONFIG,
  DEFAULT_SANDBOX_POLICY,
  type AgentMode,
  type ApprovalRule,
  type DecisionModelConfig,
  type PermissionPresetId,
  type SandboxPolicyConfig,
  type ThinkingEffort,
} from './models.js';
import { DEFAULT_WEB_SEARCH_SETTINGS, type WebSearchSettings } from '../search/types.js';

export type ThemeId = 'default' | 'warm' | 'xuan' | 'bamboo' | 'mist' | 'ink';
export type ProseFontId = 'serif' | 'sans' | 'mono';
export type ReadingMeasureId = 'narrow' | 'standard' | 'wide';
export type OutputMode = 'stream' | 'waterfall';
export type QueueBehavior = 'queue' | 'interrupt';
export type PlanReviewPolicy = 'always_ask' | 'auto_proceed';
export type LinkOpenPolicy = 'ask' | 'direct';

export interface WorkspaceProject {
  id: string;
  name: string;
  shortName: string;
  /** Local filesystem root bound to this workspace project (optional for pure writing projects). */
  rootPath?: string;
  gitBranch?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Conversation {
  id: string;
  projectId: string;
  title: string;
  pinned: boolean;
  archived: boolean;
  modelId: string;
  thinkingEffort: ThinkingEffort | null;
  createdAt: string;
  updatedAt: string;
}

export type ArtifactKind = 'markdown' | 'code' | 'diff' | 'mermaid' | 'html';

export interface ArtifactDoc {
  id: string;
  conversationId: string;
  title: string;
  kind: ArtifactKind;
  language?: string;
  filePath?: string;
  content: string;
  updatedAt: string;
}

export type AttachmentKind = 'text' | 'image' | 'binary';

export interface AttachmentItem {
  id: string;
  name: string;
  mimeType: string;
  extLabel: string;
  sizeBytes: number;
  kind?: AttachmentKind;
  localPath?: string;
  /** UTF-8 decoded content for text/code/markdown/json/csv/log attachments. */
  textContent?: string;
  /** Base64 Data URL (`data:image/...;base64,...`) for multimodal image attachments. */
  imageDataUrl?: string;
  /** True when `textContent` was capped due to size limits. */
  truncated?: boolean;
  estimatedTokens: number;
}

export interface ContextUsageSnapshot {
  modelContextWindow: number;
  systemAndToolsTokens: number;
  historyTokens: number;
  attachmentsTokens: number;
  cacheHitRatio?: number;
}

export interface UserSettings {
  theme: ThemeId;
  proseFont: ProseFontId;
  readingMeasure: ReadingMeasureId;
  stickyPromptMode: boolean;
  outputMode: OutputMode;
  permissionPreset: PermissionPresetId;
  planReviewPolicy: PlanReviewPolicy;
  queueBehavior: QueueBehavior;
  showEnvBar: boolean;
  activeModelId: string;
  activeThinkingEffort: ThinkingEffort | null;
  modelEfforts?: Record<string, ThinkingEffort | null>;
  activeAgentMode: AgentMode;
  pinnedModelIds: string[];
  artifactPaneWidthPx?: number;
  sandbox: SandboxPolicyConfig;
  decisionModel: DecisionModelConfig;
  approvalRules: ApprovalRule[];
  linkOpenPolicy: LinkOpenPolicy;
  trustedLinkDomains: string[];
  webSearch: WebSearchSettings;
}

export const DEFAULT_USER_SETTINGS: UserSettings = {
  theme: 'default',
  proseFont: 'serif',
  readingMeasure: 'standard',
  stickyPromptMode: false,
  outputMode: 'stream',
  permissionPreset: 'auto',
  planReviewPolicy: 'always_ask',
  queueBehavior: 'queue',
  showEnvBar: true,
  activeModelId: 'gemini-4-neon',
  activeThinkingEffort: 'high',
  activeAgentMode: 'chat',
  pinnedModelIds: ['gemini-4-neon', 'claude-opus-5-5', 'deepseek-v4-pro'],
  sandbox: DEFAULT_SANDBOX_POLICY,
  decisionModel: DEFAULT_DECISION_MODEL_CONFIG,
  approvalRules: [],
  linkOpenPolicy: 'ask',
  trustedLinkDomains: [],
  webSearch: DEFAULT_WEB_SEARCH_SETTINGS,
};
