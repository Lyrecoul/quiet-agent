import type {
  ArtifactDoc,
  AttachmentItem,
  ContextUsageSnapshot,
  Conversation,
  UserSettings,
  WorkspaceProject,
} from './domain.js';
import type { ApprovalDecision, ApprovalResolution, RunEvent } from './events.js';
import type { CompactionItem, ConversationItem } from './items.js';
import type {
  AgentMode,
  ModelDefinition,
  PermissionPresetId,
  ProviderConfig,
  ProviderId,
  SandboxCapabilities,
  ThinkingEffort,
} from './models.js';
import type { ProviderConnectionTestResult } from '../providers/adapter.js';
import type { ModelsDevProviderPreset } from '../providers/models-dev.js';
import type { SearchProviderConfig, SearchTestResult } from '../search/types.js';

export type SaveSearchProviderInput = Omit<
  SearchProviderConfig,
  'hasStoredSecret' | 'hasStoredPassword'
> & {
  apiKey?: string;
  password?: string;
};

export interface StartRunInput {
  conversationId: string;
  prompt: string;
  attachmentIds: string[];
  attachments?: AttachmentItem[];
  modelId: string;
  thinkingEffort: ThinkingEffort | null;
  permissionPreset: PermissionPresetId;
  agentMode: AgentMode;
  webSearchEnabled?: boolean;
}

export interface StartRunResult {
  runId: string;
  turnId: string;
}

export interface CompactContextResult {
  status: 'ok' | 'limit' | 'error';
  message?: string;
  usage: ContextUsageSnapshot;
  compactionItem?: CompactionItem;
  items?: ConversationItem[];
}

export interface ProviderModelSyncResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  models: ModelDefinition[];
}

export interface ParseDocumentInput {
  fileName: string;
  mimeType?: string;
  /** Raw file bytes transferred over Electron IPC. */
  bytes: Uint8Array;
  /** Whether the active model supports vision (controls upfront page rendering for small complex docs). */
  preferVision?: boolean;
}

export interface ParseDocumentResult {
  ok: boolean;
  attachment?: AttachmentItem;
  error?: string;
  warning?: string;
}

export interface ModelsDevRefreshResult {
  ok: boolean;
  fetchedAt?: string;
  providerCount: number;
  message: string;
  models: ModelDefinition[];
  presets: ModelsDevProviderPreset[];
}

/**
 * Strongly-typed IPC contract exposed via Electron contextBridge (`window.quietAgent`).
 * Renderer NEVER accesses Node fs, secrets, or provider SDKs directly.
 */
export interface QuietAgentBridge {
  // Settings & preferences
  getSettings(): Promise<UserSettings>;
  updateSettings(patch: Partial<UserSettings>): Promise<UserSettings>;

  // Providers & BYOK credentials (encrypted via OS keychain in Electron main)
  listProviders(): Promise<ProviderConfig[]>;
  saveProviderConfig(config: Omit<ProviderConfig, 'hasStoredSecret'> & { apiKey?: string }): Promise<ProviderConfig>;
  deleteProvider(providerId: ProviderId): Promise<void>;
  deleteProviderSecret(providerId: ProviderId): Promise<void>;
  testProviderConnection(providerId: ProviderId): Promise<ProviderConnectionTestResult>;
  syncProviderModels(providerId: ProviderId): Promise<ProviderModelSyncResult>;
  listModels(): Promise<ModelDefinition[]>;
  setModelEnabled(providerId: ProviderId, modelId: string, enabled: boolean): Promise<ModelDefinition[]>;
  addManualModel(model: ModelDefinition): Promise<ModelDefinition[]>;
  removeModel(providerId: ProviderId, modelId: string): Promise<ModelDefinition[]>;
  listModelsDevPresets(): Promise<{ fetchedAt?: string; presets: ModelsDevProviderPreset[] }>;
  refreshModelsDevCatalog(): Promise<ModelsDevRefreshResult>;
  onModelsCatalogUpdated(
    listener: (payload: {
      fetchedAt?: string;
      models: ModelDefinition[];
      presets: ModelsDevProviderPreset[];
    }) => void
  ): () => void;

  // Web Search API providers (keys encrypted via OS keychain in Electron main)
  listSearchProviders(): Promise<SearchProviderConfig[]>;
  saveSearchProvider(input: SaveSearchProviderInput): Promise<SearchProviderConfig>;
  deleteSearchProviderSecret(providerId: string): Promise<SearchProviderConfig | null>;
  testSearchProvider(providerId: string, query?: string): Promise<SearchTestResult>;

  // Workspaces & Conversations
  listProjects(): Promise<WorkspaceProject[]>;
  createProject(input: { name: string; rootPath?: string }): Promise<WorkspaceProject>;
  updateProject(
    projectId: string,
    patch: Partial<Pick<WorkspaceProject, 'name' | 'rootPath'>>
  ): Promise<WorkspaceProject>;
  deleteProject(projectId: string): Promise<void>;
  pickLocalDirectory(): Promise<string | null>;
  listWorkspaceFiles(projectId: string, query?: string): Promise<string[]>;
  listConversations(projectId?: string): Promise<Conversation[]>;
  createConversation(input: { projectId: string; title?: string }): Promise<Conversation>;
  updateConversation(
    conversationId: string,
    patch: Partial<Pick<Conversation, 'title' | 'pinned' | 'archived' | 'projectId'>>
  ): Promise<Conversation>;
  deleteConversation(conversationId: string): Promise<void>;
  getConversationItems(conversationId: string): Promise<ConversationItem[]>;
  truncateConversationBeforeTurn(conversationId: string, turnId: string): Promise<void>;
  listArtifacts(conversationId: string): Promise<ArtifactDoc[]>;

  // Attachments & Context Compaction
  pickAttachments(): Promise<AttachmentItem[]>;
  parseDocumentAttachment(input: ParseDocumentInput): Promise<ParseDocumentResult>;
  getContextUsage(conversationId: string, modelId?: string): Promise<ContextUsageSnapshot>;
  compactContext(conversationId: string): Promise<CompactContextResult>;

  // Sandbox & Approval Governance
  getSandboxCapabilities(): Promise<SandboxCapabilities>;
  listSessionAllowRules(conversationId: string): Promise<string[]>;
  clearSessionAllowRules(conversationId: string): Promise<void>;
  openExternalUrl(url: string): Promise<{ ok: boolean; error?: string }>;

  // Agent Run Lifecycle & Streaming
  startRun(input: StartRunInput): Promise<StartRunResult>;
  cancelRun(runId: string): Promise<void>;
  resolveApproval(
    runId: string,
    approvalId: string,
    resolution: ApprovalDecision | ApprovalResolution
  ): Promise<void>;
  onRunEvent(listener: (event: RunEvent) => void): () => void;
}
