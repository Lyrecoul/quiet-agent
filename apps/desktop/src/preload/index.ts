import { contextBridge, ipcRenderer } from 'electron';
import type {
  ApprovalDecision,
  ApprovalResolution,
  BackgroundTaskSnapshot,
  Conversation,
  ConversationTitleGeneratingPayload,
  ConversationTitleSource,
  ConversationTitleUpdatedPayload,
  GenerateConversationTitleOptions,
  InstallSkillInput,
  McpServerSnapshot,
  ModelDefinition,
  ModelsDevProviderPreset,
  OpenLocalFileInput,
  ParseDocumentInput,
  ProviderConfig,
  ProviderId,
  QuietAgentBridge,
  RunEvent,
  SaveCanvasBackgroundInput,
  SaveMcpServerInput,
  SaveSearchProviderInput,
  SkillUserState,
  StartRunInput,
  UserQuestionResolution,
  UserSettings,
  WindowStateSnapshot,
  WorkspaceProject,
} from '@quiet-agent/core';

function subscribeIpc<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: Electron.IpcRendererEvent, payload: T) => listener(payload);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.off(channel, handler);
  };
}

const bridge: QuietAgentBridge = {
  platform: process.platform,
  getWindowState: () => ipcRenderer.invoke('window:getState'),
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximizeWindow: () => ipcRenderer.invoke('window:toggleMaximize'),
  closeWindow: () => ipcRenderer.invoke('window:close'),
  onWindowStateChange: (listener: (state: WindowStateSnapshot) => void) =>
    subscribeIpc('window:stateChanged', listener),

  getSettings: () => ipcRenderer.invoke('settings:get'),
  updateSettings: (patch: Partial<UserSettings>) => ipcRenderer.invoke('settings:update', patch),

  pickCanvasBackgroundImage: () => ipcRenderer.invoke('wallpaper:pick'),
  saveCanvasBackgroundImage: (input: SaveCanvasBackgroundInput) =>
    ipcRenderer.invoke('wallpaper:save', input),
  getCanvasBackgroundAsset: () => ipcRenderer.invoke('wallpaper:get'),
  clearCanvasBackgroundImage: () => ipcRenderer.invoke('wallpaper:clear'),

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

  listSkills: (projectId?: string) => ipcRenderer.invoke('skills:list', projectId),
  listSkillScanRoots: (projectId?: string) => ipcRenderer.invoke('skills:listScanRoots', projectId),
  installSkill: (input: InstallSkillInput) => ipcRenderer.invoke('skills:install', input),
  updateSkill: (skillId: string) => ipcRenderer.invoke('skills:update', skillId),
  updateAllSkills: () => ipcRenderer.invoke('skills:updateAll'),
  setSkillConfig: (skillId: string, patch: Partial<SkillUserState>, projectId?: string) =>
    ipcRenderer.invoke('skills:setConfig', skillId, patch, projectId),
  saveSkillMarkdown: (skillId: string, rawMarkdown: string) =>
    ipcRenderer.invoke('skills:saveMarkdown', skillId, rawMarkdown),
  removeSkill: (skillId: string) => ipcRenderer.invoke('skills:remove', skillId),
  pickSkillSource: (mode: 'directory' | 'file') => ipcRenderer.invoke('skills:pickSource', mode),
  openSkillPath: (targetPath: string) => ipcRenderer.invoke('skills:openPath', targetPath),

  listMcpServers: () => ipcRenderer.invoke('mcp:list'),
  saveMcpServer: (input: SaveMcpServerInput, options?: { connect?: boolean }) =>
    ipcRenderer.invoke('mcp:save', input, options),
  deleteMcpServer: (serverId: string) => ipcRenderer.invoke('mcp:delete', serverId),
  connectMcpServer: (serverId: string) => ipcRenderer.invoke('mcp:connect', serverId),
  disconnectMcpServer: (serverId: string) => ipcRenderer.invoke('mcp:disconnect', serverId),
  refreshMcpTools: (serverId: string) => ipcRenderer.invoke('mcp:refreshTools', serverId),
  setMcpToolEnabled: (serverId: string, toolName: string, enabled: boolean) =>
    ipcRenderer.invoke('mcp:setToolEnabled', serverId, toolName, enabled),
  importMcpServersJson: (rawJson: string) => ipcRenderer.invoke('mcp:importJson', rawJson),
  onMcpStatusUpdated: (listener: (snapshots: McpServerSnapshot[]) => void) =>
    subscribeIpc('mcp:statusUpdated', listener),
  onModelsCatalogUpdated: (
    listener: (payload: {
      fetchedAt?: string;
      models: ModelDefinition[];
      presets: ModelsDevProviderPreset[];
    }) => void
  ) => subscribeIpc('models:catalogUpdated', listener),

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
  readLocalFilePreview: (input: { projectId?: string; filePath: string }) =>
    ipcRenderer.invoke('workspace:readFileForPreview', input),
  openLocalFile: (input: OpenLocalFileInput) =>
    ipcRenderer.invoke('workspace:openLocalFile', input),

  listConversations: (projectId?: string) => ipcRenderer.invoke('conversations:list', projectId),
  createConversation: (input: {
    projectId: string;
    title?: string;
    titleSource?: ConversationTitleSource;
  }) => ipcRenderer.invoke('conversations:create', input),
  updateConversation: (
    conversationId: string,
    patch: Partial<
      Pick<
        Conversation,
        'title' | 'titleSource' | 'titleAutoGeneratedAtTurn' | 'pinned' | 'archived' | 'projectId'
      >
    >
  ) => ipcRenderer.invoke('conversations:update', conversationId, patch),
  generateConversationTitle: (
    conversationId: string,
    options?: GenerateConversationTitleOptions
  ) => ipcRenderer.invoke('conversations:generateTitle', conversationId, options),
  onConversationTitleUpdated: (listener: (payload: ConversationTitleUpdatedPayload) => void) =>
    subscribeIpc('conversations:titleUpdated', listener),
  onConversationTitleGenerating: (
    listener: (payload: ConversationTitleGeneratingPayload) => void
  ) => subscribeIpc('conversations:titleGenerating', listener),
  deleteConversation: (conversationId: string) =>
    ipcRenderer.invoke('conversations:delete', conversationId),
  deleteConversations: (conversationIds: string[]) =>
    ipcRenderer.invoke('conversations:deleteBatch', conversationIds),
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
  writeClipboardText: (text: string) => ipcRenderer.invoke('clipboard:writeText', text),
  performEditAction: (action: 'cut' | 'copy' | 'paste' | 'selectAll') =>
    ipcRenderer.invoke('edit:action', action),

  listBackgroundTasks: (conversationId?: string) =>
    ipcRenderer.invoke('bgTasks:list', conversationId),
  getBackgroundTaskOutput: (taskId: string, tailLines?: number) =>
    ipcRenderer.invoke('bgTasks:getOutput', taskId, tailLines),
  stopBackgroundTask: (taskId: string) => ipcRenderer.invoke('bgTasks:stop', taskId),
  removeBackgroundTask: (taskId: string) => ipcRenderer.invoke('bgTasks:remove', taskId),
  onBackgroundTasksUpdated: (listener: (tasks: BackgroundTaskSnapshot[]) => void) =>
    subscribeIpc('bgTasks:updated', listener),

  startRun: (input: StartRunInput) => ipcRenderer.invoke('run:start', input),
  cancelRun: (runId: string) => ipcRenderer.invoke('run:cancel', runId),
  resolveApproval: (
    runId: string,
    approvalId: string,
    resolution: ApprovalDecision | ApprovalResolution
  ) => ipcRenderer.invoke('run:resolveApproval', runId, approvalId, resolution),
  resolveQuestion: (runId: string, questionId: string, resolution: UserQuestionResolution) =>
    ipcRenderer.invoke('run:resolveQuestion', runId, questionId, resolution),
  onRunEvent: (listener: (event: RunEvent) => void) => subscribeIpc('run:event', listener),
};

contextBridge.exposeInMainWorld('quietAgent', bridge);
