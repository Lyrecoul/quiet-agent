import { contextBridge, ipcRenderer } from 'electron';
import type {
  ApprovalDecision,
  ApprovalResolution,
  Conversation,
  ModelDefinition,
  ModelsDevProviderPreset,
  ParseDocumentInput,
  ProviderConfig,
  ProviderId,
  QuietAgentBridge,
  RunEvent,
  SaveSearchProviderInput,
  StartRunInput,
  UserSettings,
  WorkspaceProject,
} from '@quiet-agent/core';

const bridge: Partial<QuietAgentBridge> = {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  updateSettings: (patch: Partial<UserSettings>) => ipcRenderer.invoke('settings:update', patch),

  listProviders: () => ipcRenderer.invoke('providers:list'),
  saveProviderConfig: (config: Omit<ProviderConfig, 'hasStoredSecret'> & { apiKey?: string }) =>
    ipcRenderer.invoke('providers:save', config),
  deleteProvider: (providerId: ProviderId) => ipcRenderer.invoke('providers:delete', providerId),
  deleteProviderSecret: (providerId: ProviderId) =>
    ipcRenderer.invoke('providers:deleteSecret', providerId),
  testProviderConnection: (providerId: ProviderId) =>
    ipcRenderer.invoke('providers:test', providerId),
  syncProviderModels: (providerId: ProviderId) =>
    ipcRenderer.invoke('providers:syncModels', providerId),
  listModels: () => ipcRenderer.invoke('models:list'),
  setModelEnabled: (providerId: ProviderId, modelId: string, enabled: boolean) =>
    ipcRenderer.invoke('models:setEnabled', providerId, modelId, enabled),
  addManualModel: (model: ModelDefinition) => ipcRenderer.invoke('models:addManual', model),
  removeModel: (providerId: ProviderId, modelId: string) =>
    ipcRenderer.invoke('models:remove', providerId, modelId),
  listModelsDevPresets: () => ipcRenderer.invoke('modelsDev:presets'),
  refreshModelsDevCatalog: () => ipcRenderer.invoke('modelsDev:refresh'),

  listSearchProviders: () => ipcRenderer.invoke('searchProviders:list'),
  saveSearchProvider: (input: SaveSearchProviderInput) =>
    ipcRenderer.invoke('searchProviders:save', input),
  deleteSearchProviderSecret: (providerId: string) =>
    ipcRenderer.invoke('searchProviders:deleteSecret', providerId),
  testSearchProvider: (providerId: string, query?: string) =>
    ipcRenderer.invoke('searchProviders:test', providerId, query),
  onModelsCatalogUpdated: (
    listener: (payload: {
      fetchedAt?: string;
      models: ModelDefinition[];
      presets: ModelsDevProviderPreset[];
    }) => void
  ) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      payload: { fetchedAt?: string; models: ModelDefinition[]; presets: ModelsDevProviderPreset[] }
    ) => listener(payload);
    ipcRenderer.on('models:catalogUpdated', handler);
    return () => {
      ipcRenderer.off('models:catalogUpdated', handler);
    };
  },

  listProjects: () => ipcRenderer.invoke('projects:list'),
  createProject: (input: { name: string; rootPath?: string }) =>
    ipcRenderer.invoke('projects:create', input),
  updateProject: (
    projectId: string,
    patch: Partial<Pick<WorkspaceProject, 'name' | 'rootPath'>>
  ) => ipcRenderer.invoke('projects:update', projectId, patch),
  deleteProject: (projectId: string) => ipcRenderer.invoke('projects:delete', projectId),
  pickLocalDirectory: () => ipcRenderer.invoke('dialog:pickDirectory'),
  listWorkspaceFiles: (projectId: string, query?: string) =>
    ipcRenderer.invoke('workspace:listFiles', projectId, query),

  listConversations: (projectId?: string) => ipcRenderer.invoke('conversations:list', projectId),
  createConversation: (input: { projectId: string; title?: string }) =>
    ipcRenderer.invoke('conversations:create', input),
  updateConversation: (
    conversationId: string,
    patch: Partial<Pick<Conversation, 'title' | 'pinned' | 'archived' | 'projectId'>>
  ) => ipcRenderer.invoke('conversations:update', conversationId, patch),
  deleteConversation: (conversationId: string) =>
    ipcRenderer.invoke('conversations:delete', conversationId),
  getConversationItems: (conversationId: string) =>
    ipcRenderer.invoke('conversations:items', conversationId),
  truncateConversationBeforeTurn: (conversationId: string, turnId: string) =>
    ipcRenderer.invoke('conversations:truncateBeforeTurn', conversationId, turnId),
  listArtifacts: (conversationId: string) => ipcRenderer.invoke('artifacts:list', conversationId),

  getContextUsage: (conversationId: string, modelId?: string) =>
    ipcRenderer.invoke('context:usage', conversationId, modelId),
  parseDocumentAttachment: (input: ParseDocumentInput) =>
    ipcRenderer.invoke('documents:parse', input),
  compactContext: (conversationId: string) => ipcRenderer.invoke('context:compact', conversationId),

  getSandboxCapabilities: () => ipcRenderer.invoke('sandbox:capabilities'),
  listSessionAllowRules: (conversationId: string) =>
    ipcRenderer.invoke('approval:listSessionRules', conversationId),
  clearSessionAllowRules: (conversationId: string) =>
    ipcRenderer.invoke('approval:clearSessionRules', conversationId),
  openExternalUrl: (url: string) => ipcRenderer.invoke('shell:openExternal', url),

  startRun: (input: StartRunInput) => ipcRenderer.invoke('run:start', input),
  cancelRun: (runId: string) => ipcRenderer.invoke('run:cancel', runId),
  resolveApproval: (
    runId: string,
    approvalId: string,
    resolution: ApprovalDecision | ApprovalResolution
  ) => ipcRenderer.invoke('run:resolveApproval', runId, approvalId, resolution),
  onRunEvent: (listener: (event: RunEvent) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: RunEvent) => listener(payload);
    ipcRenderer.on('run:event', handler);
    return () => {
      ipcRenderer.off('run:event', handler);
    };
  },
};

contextBridge.exposeInMainWorld('quietAgent', bridge);
