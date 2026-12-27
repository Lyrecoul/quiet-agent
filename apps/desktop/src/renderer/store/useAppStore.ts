import { create } from 'zustand';
import {
  buildFallbackConversationTitle,
  CURATED_PROVIDER_PRESETS,
  DEFAULT_BUILTIN_SEARCH_PROVIDERS,
  DEFAULT_CANVAS_BACKGROUND_SETTINGS,
  DEFAULT_DECISION_MODEL_CONFIG,
  DEFAULT_MODEL_CATALOG,
  DEFAULT_SANDBOX_POLICY,
  DEFAULT_SEARCH_COMMON_OPTIONS,
  DEFAULT_SYSTEM_PROMPT_SETTINGS,
  DEFAULT_TITLE_GENERATION_CONFIG,
  DEFAULT_USER_SETTINGS,
  DEFAULT_WEB_SEARCH_SETTINGS,
  FixtureProviderAdapter,
  INTERACTIVE_TOOLS,
  isSearchProviderReady,
  MVP_WORKSPACE_TOOLS,
  normalizeCanvasBackgroundSettings,
  normalizeSkillsSettings,
  normalizeSystemPromptSettings,
  shouldAutoGenerateTitle,
  type AgentMode,
  type ApprovalDecision,
  type ApprovalResolution,
  type ApprovalRule,
  type ArtifactDoc,
  type AttachmentItem,
  type BackgroundTaskSnapshot,
  type CanvasBackgroundAsset,
  type CanvasBackgroundSettings,
  type ChartSpec,
  type ContextUsageSnapshot,
  type Conversation,
  type ConversationItem,
  type ConversationTitleGeneratingPayload,
  type ConversationTitleUpdatedPayload,
  type DecisionModelConfig,
  type GenerateConversationTitleResult,
  type InstallSkillInput,
  type LinkOpenPolicy,
  type McpActionResult,
  type McpImportResult,
  type McpServerSnapshot,
  type ModelDefinition,
  type ModelsDevProviderPreset,
  type OutputMode,
  type PermissionPresetId,
  type PlanReviewPolicy,
  type PromptPreset,
  type ProseFontId,
  type ProviderConfig,
  type ProviderId,
  type QueueBehavior,
  type QuotedReplyRef,
  type ReadingMeasureId,
  type RunEvent,
  type SandboxCapabilities,
  type SandboxPolicyConfig,
  type SaveMcpServerInput,
  type SearchCommonOptions,
  type SearchProviderConfig,
  type SearchProviderOptions,
  type SearchTestResult,
  type SkillInstallResult,
  type SkillRecord,
  type SkillRemoveResult,
  type SkillScanRootInfo,
  type SkillsSettings,
  type SkillUpdateAllResult,
  type SkillUpdateResult,
  type SkillUserState,
  type SystemPromptSettings,
  type SystemPromptSlotId,
  type ThemeId,
  type ThinkingEffort,
  type TitleGenerationConfig,
  type ToolRiskLevel,
  type UserQuestionResolution,
  type UserSettings,
  type WidgetSpec,
  type WorkspaceProject,
} from '@quiet-agent/core';
import {
  appendProseToBlocks,
  AUTO_COLLAPSE_TRACE_STEP_LIMIT,
  conversationItemsToTurns,
  countRealTraceSteps,
  deriveSmartWorkDirection,
  ensureOpenTraceGroup,
  ensureTodoBlock,
  finalizeRunningTraceGroups,
  findTraceStepInBlocks,
  formatCompactDuration,
  formatToolInputPreview,
  INITIAL_PROJECTS,
  INITIAL_PROVIDERS,
  summarizeTraceSteps,
  updateTraceStepInBlocks,
  upsertApprovalBlock,
  upsertQuestionBlock,
  upsertSurfaceBlock,
  upsertTurnFileChange,
  type ApprovalItemState,
  type ChatTurn,
  type InteractiveSurfaceState,
  type QuestionItemState,
  type TraceGroupBlock,
  type TraceStepItem,
  type TurnBlock,
} from '../data/seedData';
import { analyzeExternalLink } from '../components/ExternalLinkModal';
import { DocumentAttachmentError, readFileAsAttachment } from '../utils/attachments';
import { parseLocalFileHref } from '../utils/localLinks';
import { clearCapturedContextTarget } from '../utils/contextMenuTarget';

export type ActivePopover =
  | null
  | 'project'
  | 'model'
  | 'permission'
  | 'search'
  | 'context'
  | 'bgTasks'
  | 'sidebarFilter'
  | 'more';

export type SettingsTab = 'appearance' | 'general' | 'providers' | 'search' | 'prompts' | 'skills' | 'mcp';

export type SidebarFilter = 'all' | 'pinned' | 'working' | 'archived';

export type ContextMenuKind = 'sidebar' | 'editable' | 'assistant' | 'user_message' | 'selection';

export interface ContextMenuState {
  open: boolean;
  kind: ContextMenuKind;
  x: number;
  y: number;
  convId: string | null;
  projectId: string | null;
  label: string;
  selectedText?: string;
  turnId?: string | null;
  codeText?: string;
  linkHref?: string;
  linkLabel?: string;
  canCut?: boolean;
  canCopy?: boolean;
  canPaste?: boolean;
  canSelectAll?: boolean;
}

export interface SidebarRenameTarget {
  kind: 'project' | 'conv';
  id: string;
  initialValue: string;
}

function reconcileModelSelection(
  models: ModelDefinition[],
  providers: ProviderConfig[],
  settings: UserSettings,
  preferredProviderId?: ProviderId
): {
  nextModels: ModelDefinition[];
  nextSettings: UserSettings;
  activeContextWindow: number | null;
  changedActiveModel: boolean;
} {
  const pinnedIds = settings.pinnedModelIds;
  const effortMap = settings.modelEfforts ?? {};
  const nextModels = models.map((m) => {
    const supportedEfforts =
      m.supportedEfforts.length > 0 && !m.supportedEfforts.includes('auto')
        ? (['auto', ...m.supportedEfforts] as ThinkingEffort[])
        : m.supportedEfforts;
    return {
      ...m,
      supportedEfforts,
      enabled: m.enabled !== false,
      pinned: pinnedIds.includes(m.id),
      defaultEffort: effortMap[m.id] !== undefined ? effortMap[m.id]! : m.defaultEffort,
    };
  });

  const enabledProviderIds = new Set(providers.filter((p) => p.enabled).map((p) => p.id));
  const usable = nextModels.filter((m) => m.enabled !== false && enabledProviderIds.has(m.providerId));

  const currentStillUsable = usable.find((m) => m.id === settings.activeModelId);
  if (currentStillUsable) {
    return {
      nextModels,
      nextSettings: settings,
      activeContextWindow: currentStillUsable.contextWindowTokens,
      changedActiveModel: false,
    };
  }

  const fallback =
    (preferredProviderId ? usable.find((m) => m.providerId === preferredProviderId) : undefined) ??
    usable[0] ??
    null;

  if (!fallback) {
    return {
      nextModels,
      nextSettings: settings,
      activeContextWindow: null,
      changedActiveModel: false,
    };
  }

  return {
    nextModels,
    nextSettings: {
      ...settings,
      activeModelId: fallback.id,
      activeThinkingEffort:
        effortMap[fallback.id] !== undefined ? effortMap[fallback.id]! : fallback.defaultEffort,
    },
    activeContextWindow: fallback.contextWindowTokens,
    changedActiveModel: fallback.id !== settings.activeModelId,
  };
}

const browserFixture = new FixtureProviderAdapter();
let activeBrowserAbort: AbortController | null = null;
const activeRunMeta = new Map<string, { convId: string; turnId: string }>();
const terminatedRunIds = new Set<string>();
const pendingToolArgsByCallId = new Map<string, { runId: string; argsJson: string }>();
let pendingStartRun: { convId: string; tempTurnId: string } | null = null;
let isStartingRun = false;
let hydrateInFlight: Promise<void> | null = null;
let wallpaperEpoch = 0;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let canvasBgSaveTimer: ReturnType<typeof setTimeout> | null = null;
let cancelWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
let selectConvSecondaryTimer: ReturnType<typeof setTimeout> | null = null;

function cancelPendingSelectConvSecondary(): void {
  if (selectConvSecondaryTimer !== null) {
    clearTimeout(selectConvSecondaryTimer);
    selectConvSecondaryTimer = null;
  }
}

const MAX_CACHED_CONVERSATIONS_IN_RENDERER = 12;
const recentConvOrder: string[] = [];

function touchRecentConv(convId: string): void {
  const idx = recentConvOrder.indexOf(convId);
  if (idx !== -1) {
    recentConvOrder.splice(idx, 1);
  }
  recentConvOrder.push(convId);
}

function removeRecentConvs(convIds: readonly string[]): void {
  if (convIds.length === 0) return;
  const set = new Set(convIds);
  for (let i = recentConvOrder.length - 1; i >= 0; i--) {
    if (set.has(recentConvOrder[i]!)) {
      recentConvOrder.splice(i, 1);
    }
  }
}

export interface QueuedMessage {
  id: string;
  text: string;
  attachments: AttachmentItem[];
  quotedReply?: QuotedReplyRef | null;
  createdAt: number;
}

export interface ConversationDraftSnapshot {
  text: string;
  attachments: AttachmentItem[];
  quotedReply?: QuotedReplyRef | null;
}

function getDraftKey(convId: string | null, projectId: string): string {
  return convId ?? `__new__:${projectId}`;
}

function swapDraftState(
  s: Pick<AppState, 'activeConvId' | 'activeProjectId' | 'draft' | 'attachments' | 'quotedReply' | 'draftsByConv' | 'contextUsage'>,
  nextConvId: string | null,
  nextProjectId: string,
  dropKeys?: string[]
): {
  draftsByConv: Record<string, ConversationDraftSnapshot>;
  draft: string;
  attachments: AttachmentItem[];
  quotedReply: QuotedReplyRef | null;
  contextUsage: ContextUsageSnapshot;
} {
  const prevKey = getDraftKey(s.activeConvId, s.activeProjectId);
  const nextKey = getDraftKey(nextConvId, nextProjectId);
  const nextDrafts: Record<string, ConversationDraftSnapshot> = { ...s.draftsByConv };

  if (s.draft.length > 0 || s.attachments.length > 0 || s.quotedReply !== null) {
    nextDrafts[prevKey] = {
      text: s.draft,
      attachments: s.attachments,
      quotedReply: s.quotedReply,
    };
  } else {
    delete nextDrafts[prevKey];
  }

  let prevWasDropped = false;
  if (dropKeys && dropKeys.length > 0) {
    for (const k of dropKeys) {
      delete nextDrafts[k];
      if (k === prevKey) prevWasDropped = true;
    }
  }

  if (prevKey === nextKey && !prevWasDropped) {
    return {
      draftsByConv: nextDrafts,
      draft: s.draft,
      attachments: s.attachments,
      quotedReply: s.quotedReply,
      contextUsage: s.contextUsage,
    };
  }

  const restored = nextDrafts[nextKey] ?? { text: '', attachments: [], quotedReply: null };
  const attachmentsTokens = restored.attachments.reduce((sum, a) => sum + a.estimatedTokens, 0);
  return {
    draftsByConv: nextDrafts,
    draft: restored.text,
    attachments: restored.attachments,
    quotedReply: restored.quotedReply ?? null,
    contextUsage: {
      ...s.contextUsage,
      attachmentsTokens,
    },
  };
}

function isEphemeralArtifact(artifactId: string, doc: ArtifactDoc | undefined): boolean {
  if (!doc) return false;
  return Boolean(
    doc.ephemeral ||
      doc.conversationId === 'scratch' ||
      /^(?:code|mmd|local)_/.test(artifactId)
  );
}

function scopeOpenArtifactsForConversation(
  state: Pick<
    AppState,
    'artifacts' | 'openArtifactIds' | 'activeArtifactId' | 'artifactPaneOpen' | 'artifactViewModeById'
  >,
  targetConvId: string | null
): Pick<
  AppState,
  'artifacts' | 'openArtifactIds' | 'activeArtifactId' | 'artifactPaneOpen' | 'artifactViewModeById'
> {
  const nextOpenIds = targetConvId
    ? state.openArtifactIds.filter((id) => state.artifacts[id]?.conversationId === targetConvId)
    : [];
  const keptOpenSet = new Set(nextOpenIds);
  let artifactsChanged = false;
  let viewModesChanged = false;
  let nextArtifacts = state.artifacts;
  let nextViewModes = state.artifactViewModeById;

  for (const id of state.openArtifactIds) {
    if (keptOpenSet.has(id)) continue;
    const doc = state.artifacts[id];
    if (isEphemeralArtifact(id, doc)) {
      if (!artifactsChanged) {
        nextArtifacts = { ...state.artifacts };
        artifactsChanged = true;
      }
      delete nextArtifacts[id];
      if (id in nextViewModes) {
        if (!viewModesChanged) {
          nextViewModes = { ...state.artifactViewModeById };
          viewModesChanged = true;
        }
        delete nextViewModes[id];
      }
    }
  }

  const nextActiveId =
    state.activeArtifactId && keptOpenSet.has(state.activeArtifactId)
      ? state.activeArtifactId
      : (nextOpenIds[0] ?? null);

  return {
    artifacts: nextArtifacts,
    artifactViewModeById: nextViewModes,
    openArtifactIds: nextOpenIds,
    activeArtifactId: nextActiveId,
    artifactPaneOpen: nextOpenIds.length > 0 ? state.artifactPaneOpen : false,
  };
}

function pruneRendererConversationCache(
  state: Pick<
    AppState,
    | 'turnsByConv'
    | 'artifacts'
    | 'artifactViewModeById'
    | 'sessionAllowRulesByConv'
    | 'openArtifactIds'
    | 'activeConvId'
    | 'runningConvId'
    | 'pendingApprovalConvId'
    | 'pendingQuestionConvId'
  >
): {
  turnsByConv: Record<string, ChatTurn[]>;
  artifacts: Record<string, ArtifactDoc>;
  artifactViewModeById: Record<string, 'preview' | 'source' | 'diff'>;
  sessionAllowRulesByConv: Record<string, string[]>;
} {
  // In browser preview mode (`dev:web`), Zustand is the sole persistence layer — never evict turns.
  if (!window.quietAgent?.getConversationItems) {
    return {
      turnsByConv: state.turnsByConv,
      artifacts: state.artifacts,
      artifactViewModeById: state.artifactViewModeById,
      sessionAllowRulesByConv: state.sessionAllowRulesByConv,
    };
  }

  const cachedIds = Object.keys(state.turnsByConv);
  if (cachedIds.length <= MAX_CACHED_CONVERSATIONS_IN_RENDERER) {
    return {
      turnsByConv: state.turnsByConv,
      artifacts: state.artifacts,
      artifactViewModeById: state.artifactViewModeById,
      sessionAllowRulesByConv: state.sessionAllowRulesByConv,
    };
  }

  const protectedConvs = new Set<string>();
  if (state.activeConvId) protectedConvs.add(state.activeConvId);
  if (state.runningConvId) protectedConvs.add(state.runningConvId);
  if (state.pendingApprovalConvId) protectedConvs.add(state.pendingApprovalConvId);
  if (state.pendingQuestionConvId) protectedConvs.add(state.pendingQuestionConvId);
  if (pendingStartRun?.convId) protectedConvs.add(pendingStartRun.convId);

  const nextTurnsByConv = { ...state.turnsByConv };
  const evictedConvIds = new Set<string>();

  // First pass: evict oldest entries tracked in recentConvOrder
  for (let i = 0; i < recentConvOrder.length && Object.keys(nextTurnsByConv).length > MAX_CACHED_CONVERSATIONS_IN_RENDERER; i++) {
    const id = recentConvOrder[i]!;
    if (protectedConvs.has(id)) continue;
    if (nextTurnsByConv[id] !== undefined) {
      delete nextTurnsByConv[id];
      evictedConvIds.add(id);
    }
  }

  // Fallback pass: evict any remaining keys not in recentConvOrder
  if (Object.keys(nextTurnsByConv).length > MAX_CACHED_CONVERSATIONS_IN_RENDERER) {
    for (const id of Object.keys(nextTurnsByConv)) {
      if (Object.keys(nextTurnsByConv).length <= MAX_CACHED_CONVERSATIONS_IN_RENDERER) break;
      if (protectedConvs.has(id)) continue;
      delete nextTurnsByConv[id];
      evictedConvIds.add(id);
    }
  }

  if (evictedConvIds.size === 0) {
    return {
      turnsByConv: state.turnsByConv,
      artifacts: state.artifacts,
      artifactViewModeById: state.artifactViewModeById,
      sessionAllowRulesByConv: state.sessionAllowRulesByConv,
    };
  }

  removeRecentConvs(Array.from(evictedConvIds));

  const openArtSet = new Set(state.openArtifactIds);
  let artifactsChanged = false;
  const removedArtIds = new Set<string>();
  const nextArtifacts: Record<string, ArtifactDoc> = {};
  for (const [artId, art] of Object.entries(state.artifacts)) {
    const isEvictedConv = Boolean(art.conversationId && evictedConvIds.has(art.conversationId));
    const isClosedEphemeral = isEphemeralArtifact(artId, art) && !openArtSet.has(artId);
    if ((isEvictedConv || isClosedEphemeral) && !openArtSet.has(artId)) {
      artifactsChanged = true;
      removedArtIds.add(artId);
      continue;
    }
    nextArtifacts[artId] = art;
  }

  let viewModesChanged = false;
  const nextViewModes = { ...state.artifactViewModeById };
  for (const artId of removedArtIds) {
    if (artId in nextViewModes) {
      delete nextViewModes[artId];
      viewModesChanged = true;
    }
  }

  let rulesChanged = false;
  const nextSessionRules = { ...state.sessionAllowRulesByConv };
  for (const cId of evictedConvIds) {
    if (cId in nextSessionRules) {
      delete nextSessionRules[cId];
      rulesChanged = true;
    }
  }

  return {
    turnsByConv: nextTurnsByConv,
    artifacts: artifactsChanged ? nextArtifacts : state.artifacts,
    artifactViewModeById: viewModesChanged ? nextViewModes : state.artifactViewModeById,
    sessionAllowRulesByConv: rulesChanged ? nextSessionRules : state.sessionAllowRulesByConv,
  };
}

function clearCancelWatchdog(): void {
  if (cancelWatchdogTimer) {
    clearTimeout(cancelWatchdogTimer);
    cancelWatchdogTimer = null;
  }
}

function finalizeInterruptedTurn(
  turn: ChatTurn,
  nextStatus: 'cancelled' | 'error',
  errorMessage?: string
): ChatTurn {
  const isCancel = nextStatus === 'cancelled';
  const fallbackDetail = isCancel
    ? '工具调用已被手动中断，未完成执行。'
    : (errorMessage ?? '工具调用因执行异常中止，未完成执行。');

  const finalizedSteps = (turn.traceSteps ?? []).map((st) => {
    if (st.status !== 'running') return st;
    if (st.kind === 'reasoning') {
      return { ...st, status: 'done' as const };
    }
    const nextLabel = st.label
      .replace(/^正在执行\s*/, isCancel ? '已中断 ' : '执行失败 ')
      .replace(/^正在/, isCancel ? '已中断' : '执行失败');
    return {
      ...st,
      label: nextLabel,
      status: 'error' as const,
      detail: st.detail || fallbackDetail,
    };
  });

  const finalizedApprovals = (turn.approvals ?? [])
    .filter((a) => a.phase !== 'evaluating')
    .map((a) =>
      a.phase === 'pending'
        ? {
            ...a,
            phase: 'resolved' as const,
            decision: 'reject' as const,
            resolutionSource: 'user' as const,
            feedback: isCancel ? '已随本次会话中断取消' : '因执行异常中止',
          }
        : a
    );

  const finalizedQuestions = (turn.questions ?? []).map((q) =>
    q.phase === 'pending'
      ? {
          ...q,
          phase: 'resolved' as const,
          resolution: {
            status: 'cancelled' as const,
            answers: [],
          },
        }
      : q
  );

  const nextSummary =
    finalizedSteps.length > 0
      ? summarizeTraceSteps(finalizedSteps)
      : isCancel
        ? '已中断'
        : '执行失败';

  const finalizedBlocks: TurnBlock[] | undefined = turn.blocks
    ? turn.blocks
        .filter((b) => !(b.kind === 'trace' && b.steps.length === 0))
        .map((b) => {
          if (b.kind !== 'trace') return b;
          const nextSteps = b.steps.map((st) => {
            if (st.status !== 'running') return st;
            if (st.kind === 'reasoning') {
              return { ...st, status: 'done' as const };
            }
            const nextLabel = st.label
              .replace(/^正在执行\s*/, isCancel ? '已中断 ' : '执行失败 ')
              .replace(/^正在/, isCancel ? '已中断' : '执行失败');
            return {
              ...st,
              label: nextLabel,
              status: 'error' as const,
              detail: st.detail || fallbackDetail,
            };
          });
          return {
            ...b,
            running: false,
            open: false,
            userToggled: false,
            steps: nextSteps,
            summary: nextSteps.length > 0 ? summarizeTraceSteps(nextSteps) : b.summary,
          };
        })
    : undefined;

  const finalizedTodoList = turn.todoList?.items.some((it) => it.status === 'in_progress')
    ? {
        ...turn.todoList,
        items: turn.todoList.items.map((it) =>
          it.status === 'in_progress'
            ? { ...it, status: isCancel ? ('skipped' as const) : ('failed' as const) }
            : it
        ),
      }
    : undefined;

  return {
    ...turn,
    status: nextStatus,
    traceRunning: false,
    traceOpen: false,
    traceSummary: nextSummary,
    traceSteps: finalizedSteps,
    ...(finalizedBlocks ? { blocks: finalizedBlocks } : {}),
    ...(finalizedTodoList ? { todoList: finalizedTodoList } : {}),
    activeTraceStepId: undefined,
    approvals: finalizedApprovals,
    questions: finalizedQuestions,
    ...(nextStatus === 'error' ? { errorMessage } : {}),
  };
}

function clearPendingToolArgsForRun(runId: string): void {
  for (const [callId, entry] of pendingToolArgsByCallId.entries()) {
    if (entry.runId === runId) {
      pendingToolArgsByCallId.delete(callId);
    }
  }
}

function parsePendingArgsSafe(raw: string): Record<string, unknown> {
  try {
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function markRunTerminated(runId: string): void {
  clearCancelWatchdog();
  clearPendingToolArgsForRun(runId);
  activeRunMeta.delete(runId);
  terminatedRunIds.add(runId);
  if (terminatedRunIds.size > 64) {
    const oldest = terminatedRunIds.values().next().value;
    if (oldest !== undefined) terminatedRunIds.delete(oldest);
  }
}

function createCanvasBackgroundBlobUrl(asset: CanvasBackgroundAsset | null | undefined): string | null {
  if (!asset || !asset.bytes || asset.bytes.byteLength === 0) return null;
  const raw = asset.bytes instanceof Uint8Array ? asset.bytes : new Uint8Array(asset.bytes);
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  const blob = new Blob([copy], { type: asset.mimeType || 'image/png' });
  return URL.createObjectURL(blob);
}

function revokeObjectUrlSafe(url: string | null | undefined): void {
  if (url && url.startsWith('blob:')) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore already-revoked object URLs
    }
  }
}

interface AppState {
  // Preferences & visual settings
  settings: UserSettings;
  canvasBackgroundObjectUrl: string | null;
  sidebarCollapsed: boolean;
  sidebarFilter: SidebarFilter;
  zenMode: boolean;
  collapsedProjects: Record<string, boolean>;

  // Domain entities
  projects: WorkspaceProject[];
  conversations: Conversation[];
  activeProjectId: string;
  activeConvId: string | null; // null => Empty State ("+ 新对话")
  loadingConvId: string | null;
  turnsByConv: Record<string, ChatTurn[]>;
  models: ModelDefinition[];
  providers: ProviderConfig[];
  searchProviders: SearchProviderConfig[];
  skills: SkillRecord[];
  skillScanRoots: SkillScanRootInfo[];
  mcpServers: McpServerSnapshot[];
  modelsDevPresets: ModelsDevProviderPreset[];
  modelsDevFetchedAt: string | null;
  attachments: AttachmentItem[];
  contextUsage: ContextUsageSnapshot;

  // Artifacts & Split Pane
  artifacts: Record<string, ArtifactDoc>;
  openArtifactIds: string[];
  activeArtifactId: string | null;
  artifactPaneOpen: boolean;
  artifactPaneWidthPx: number | null;
  artifactViewModeById: Record<string, 'preview' | 'source' | 'diff'>;

  // Overlays & modals
  activePopover: ActivePopover;
  modelSideDrilledId: string | null;
  settingsOpen: boolean;
  settingsTab: SettingsTab;
  commandPaletteOpen: boolean;
  attachmentPreviewOpenCount: number;
  adjustAttachmentPreviewOpenCount: (delta: number) => void;
  conversationFindOpen: boolean;
  conversationFindFocusTick: number;
  contextMenu: ContextMenuState;
  sidebarRenameTarget: SidebarRenameTarget | null;
  pendingExternalLink: { url: string; label?: string } | null;
  toastMessage: string | null;
  toastId: number;

  // Composer & Running state
  draft: string;
  quotedReply: QuotedReplyRef | null;
  composerFocusNonce: number;
  pendingEditTurnId: string | null;
  activeEditingTurn: { convId: string; turnId: string } | null;
  editingAttachments: AttachmentItem[];
  editingQuotedReply: QuotedReplyRef | null;
  editingFocusNonce: number;
  draftsByConv: Record<string, ConversationDraftSnapshot>;
  queuedMessagesByConv: Record<string, QueuedMessage[]>;
  runningId: string | null;
  runningConvId: string | null;
  pendingApprovalConvId: string | null;
  pendingQuestionConvId: string | null;
  generatingTitleConvIds: Record<string, boolean>;
  sandboxCapabilities: SandboxCapabilities | null;
  sessionAllowRulesByConv: Record<string, string[]>;
  backgroundTasks: BackgroundTaskSnapshot[];

  // Actions
  hydrateFromDesktop: () => Promise<void>;
  setTheme: (theme: ThemeId) => void;
  setProseFont: (font: ProseFontId) => void;
  setReadingMeasure: (measure: ReadingMeasureId) => void;
  setStickyPromptMode: (enabled: boolean) => void;
  setAutoPanguSpacing: (enabled: boolean) => void;
  setCjkTextAutospace: (enabled: boolean) => void;
  updateCanvasBackground: (patch: Partial<CanvasBackgroundSettings>) => void;
  pickCanvasBackgroundImage: () => Promise<{ ok: boolean; canceled?: boolean; error?: string }>;
  uploadCanvasBackgroundFile: (file: File) => Promise<{ ok: boolean; error?: string }>;
  clearCanvasBackgroundImage: () => Promise<void>;
  setOutputMode: (mode: OutputMode) => void;
  setPermissionPreset: (preset: PermissionPresetId) => void;
  updateSandboxPolicy: (patch: Partial<SandboxPolicyConfig>) => void;
  updateDecisionModelConfig: (patch: Partial<DecisionModelConfig>) => void;
  updateTitleGenerationConfig: (patch: Partial<TitleGenerationConfig>) => void;
  setSystemPromptOverride: (slotId: SystemPromptSlotId, content: string | null) => void;
  resetSystemPrompt: (slotId: SystemPromptSlotId) => void;
  resetAllSystemPrompts: () => void;
  setGlobalPromptAppend: (content: string) => void;
  savePromptPreset: (input: {
    id?: string;
    name: string;
    description?: string;
    content: string;
  }) => PromptPreset;
  deletePromptPreset: (presetId: string) => void;
  addApprovalRule: (input: {
    action: 'allow' | 'deny';
    toolName: string;
    pattern?: string;
    note?: string;
  }) => void;
  removeApprovalRule: (ruleId: string) => void;
  refreshSessionAllowRules: (convId: string) => Promise<void>;
  clearSessionAllowRules: (convId: string) => Promise<void>;
  setLinkOpenPolicy: (policy: LinkOpenPolicy) => void;
  removeTrustedLinkDomain: (domain: string) => void;
  requestOpenExternalLink: (url: string, label?: string) => void;
  dismissExternalLink: () => void;
  confirmOpenExternalLink: (trustDomain?: boolean) => Promise<void>;
  setPlanReviewPolicy: (policy: PlanReviewPolicy) => void;
  setQueueBehavior: (behavior: QueueBehavior) => void;
  setShowEnvBar: (show: boolean) => void;
  setAutoOpenArtifactPane: (enabled: boolean) => void;
  setAgentMode: (mode: AgentMode) => void;

  toggleSidebar: () => void;
  setSidebarFilter: (filter: SidebarFilter) => void;
  toggleZenMode: () => void;
  toggleProjectCollapse: (projectId: string) => void;

  selectProject: (projectId: string) => void;
  createProject: (name: string, rootPath?: string) => void;
  updateProject: (projectId: string, patch: Partial<Pick<WorkspaceProject, 'name' | 'rootPath'>>) => void;
  deleteProject: (projectId: string) => void;
  selectConversation: (convId: string) => void;
  startNewConversation: () => void;
  startNewConversationInProject: (projectId: string) => void;
  renameConversation: (convId: string, newTitle: string) => void;
  generateConversationTitle: (
    convId: string,
    options?: { force?: boolean; silent?: boolean }
  ) => Promise<GenerateConversationTitleResult>;
  applyConversationTitleUpdated: (payload: ConversationTitleUpdatedPayload) => void;
  setConversationTitleGenerating: (payload: ConversationTitleGeneratingPayload) => void;
  moveConversationToProject: (convId: string, projectId: string) => void;
  togglePinConversation: (convId: string) => void;
  archiveConversation: (convId: string) => void;
  unarchiveConversation: (convId: string) => void;
  unarchiveConversations: (convIds: string[]) => void;
  deleteConversation: (convId: string) => void;
  deleteConversations: (convIds: string[]) => void;
  setSidebarRenameTarget: (target: SidebarRenameTarget | null) => void;

  selectModel: (modelId: string, effort?: ThinkingEffort | null) => void;
  togglePinModel: (modelId: string) => void;
  setModelSideDrilledId: (id: string | null) => void;
  updateProviderDraft: (providerId: ProviderId, patch: Partial<ProviderConfig> & { apiKey?: string }) => void;
  saveProviderToDesktop: (providerId: ProviderId, apiKey?: string) => Promise<void>;
  addCustomProvider: (input: {
    name: string;
    protocol: ProviderConfig['protocol'];
    baseUrl: string;
    apiKey?: string;
  }) => Promise<ProviderConfig>;
  deleteProvider: (providerId: ProviderId) => Promise<void>;
  deleteProviderSecret: (providerId: ProviderId) => Promise<void>;
  testProviderConnection: (providerId: ProviderId) => Promise<{ ok: boolean; latencyMs: number; message: string }>;
  syncProviderModels: (providerId: ProviderId) => Promise<{ ok: boolean; latencyMs: number; message: string }>;
  setModelEnabled: (providerId: ProviderId, modelId: string, enabled: boolean) => Promise<void>;
  addManualModel: (input: { providerId: ProviderId; modelId: string; displayName?: string; reasoning?: boolean; vision?: boolean }) => Promise<void>;
  removeModel: (providerId: ProviderId, modelId: string) => Promise<void>;
  applyModelsCatalogPayload: (payload: {
    fetchedAt?: string;
    models: ModelDefinition[];
    presets: ModelsDevProviderPreset[];
  }) => void;
  refreshModelsDevCatalog: () => Promise<{ ok: boolean; message: string; providerCount: number }>;

  setWebSearchEnabled: (enabled: boolean) => void;
  setActiveSearchProvider: (providerId: string) => void;
  updateSearchCommonOptions: (patch: Partial<SearchCommonOptions>) => void;
  updateSearchProviderDraft: (
    providerId: string,
    patch: Partial<Pick<SearchProviderConfig, 'enabled' | 'name'>> & {
      options?: Partial<SearchProviderOptions>;
    }
  ) => void;
  saveSearchProviderToDesktop: (
    providerId: string,
    secrets?: { apiKey?: string; password?: string }
  ) => Promise<SearchProviderConfig | null>;
  deleteSearchProviderSecret: (providerId: string) => Promise<void>;
  testSearchProvider: (providerId: string, query?: string) => Promise<SearchTestResult>;

  refreshSkills: (projectId?: string) => Promise<SkillRecord[]>;
  updateSkillsSettings: (patch: Partial<SkillsSettings>) => Promise<void>;
  installSkill: (input: InstallSkillInput) => Promise<SkillInstallResult>;
  updateSkill: (skillId: string) => Promise<SkillUpdateResult>;
  updateAllSkills: () => Promise<SkillUpdateAllResult>;
  setSkillConfig: (skillId: string, patch: Partial<SkillUserState>) => Promise<void>;
  saveSkillMarkdown: (skillId: string, rawMarkdown: string) => Promise<SkillInstallResult>;
  removeSkill: (skillId: string) => Promise<SkillRemoveResult>;
  pickSkillSource: (mode: 'directory' | 'file') => Promise<string | null>;
  openSkillPath: (targetPath: string) => Promise<{ ok: boolean; error?: string }>;
  insertSkillIntoComposer: (slug: string) => void;

  refreshMcpServers: () => Promise<McpServerSnapshot[]>;
  applyMcpSnapshots: (snapshots: McpServerSnapshot[]) => void;
  saveMcpServer: (input: SaveMcpServerInput, options?: { connect?: boolean }) => Promise<McpActionResult>;
  deleteMcpServer: (serverId: string) => Promise<{ ok: boolean; message: string }>;
  connectMcpServer: (serverId: string) => Promise<McpActionResult>;
  disconnectMcpServer: (serverId: string) => Promise<McpActionResult>;
  refreshMcpTools: (serverId: string) => Promise<McpActionResult>;
  setMcpToolEnabled: (serverId: string, toolName: string, enabled: boolean) => Promise<void>;
  importMcpServersJson: (rawJson: string) => Promise<McpImportResult>;

  setDraft: (text: string) => void;
  addAttachment: (att: AttachmentItem) => void;
  ingestAttachmentFiles: (files: FileList | File[] | null) => Promise<number>;
  removeAttachment: (id: string) => void;
  beginEditingTurn: (convId: string, turn: ChatTurn) => void;
  cancelEditingTurn: () => void;
  setEditingQuotedReply: (quote: QuotedReplyRef | null) => void;
  removeEditAttachment: (id: string) => void;
  ingestEditAttachmentFiles: (files: FileList | File[] | null) => Promise<number>;
  refreshContextUsage: (convId?: string | null, modelId?: string) => Promise<void>;
  compactContext: () => Promise<{ status: 'ok' | 'limit' | 'error'; message?: string }>;

  resolveTurnApproval: (
    convId: string,
    turnId: string,
    approvalId: string,
    resolution: ApprovalDecision | ApprovalResolution
  ) => void;
  resolveTurnQuestion: (
    convId: string,
    turnId: string,
    questionId: string,
    resolution: UserQuestionResolution
  ) => void;
  toggleTurnTrace: (convId: string, turnId: string, blockId?: string) => void;
  applyBackgroundTasks: (tasks: BackgroundTaskSnapshot[]) => void;
  stopBackgroundTask: (taskId: string) => Promise<void>;
  removeBackgroundTask: (taskId: string) => Promise<void>;

  openArtifact: (artifactId: string, options?: { viewMode?: 'preview' | 'source' | 'diff' }) => void;
  openLocalFilePreview: (href: string, label?: string) => Promise<void>;
  openLocalFileWithSystem: (filePath: string, options?: { revealInFolder?: boolean }) => Promise<boolean>;
  setArtifactViewMode: (artifactId: string, mode: 'preview' | 'source' | 'diff') => void;
  closeArtifact: (artifactId: string) => void;
  toggleArtifactPane: (force?: boolean) => void;
  setArtifactPaneWidth: (widthPx: number | null) => void;

  setActivePopover: (p: ActivePopover) => void;
  openSettings: (tab?: SettingsTab) => void;
  closeSettings: () => void;
  setSettingsTab: (tab: SettingsTab) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setConversationFindOpen: (open: boolean) => void;
  openConversationFind: () => void;
  openContextMenu: (x: number, y: number, convId: string | null, label: string, projectId?: string | null) => void;
  openAppContextMenu: (payload: Omit<ContextMenuState, 'open' | 'convId' | 'projectId' | 'label'>) => void;
  closeContextMenu: () => void;
  closeAllOverlays: () => void;
  showToast: (msg: string) => void;
  dismissToast: () => void;

  setQuotedReply: (quote: QuotedReplyRef | null, options?: { focusComposer?: boolean }) => void;
  clearQuotedReply: () => void;
  requestEditTurn: (turnId: string | null) => void;
  sendMessage: (
    overridePrompt?: string,
    overrideAttachments?: AttachmentItem[],
    options?: { targetConvId?: string; quotedReply?: QuotedReplyRef | null }
  ) => Promise<void>;
  enqueueMessage: (convId: string) => void;
  removeQueuedMessage: (convId: string, queueId: string) => void;
  editQueuedMessage: (convId: string, queueId: string) => void;
  interruptAndSend: (
    overridePrompt?: string,
    overrideAttachments?: AttachmentItem[],
    options?: { targetConvId?: string; quotedReply?: QuotedReplyRef | null }
  ) => Promise<void>;
  sendQueuedMessageNow: (convId: string, queueId: string) => Promise<void>;
  regenerateTurn: (
    convId: string,
    turnId: string,
    overridePrompt?: string,
    options?: { attachments?: AttachmentItem[]; quotedReply?: QuotedReplyRef | null }
  ) => Promise<void>;
  editTurnPrompt: (
    convId: string,
    turnId: string,
    nextPrompt: string,
    options?: { attachments?: AttachmentItem[]; quotedReply?: QuotedReplyRef | null }
  ) => Promise<void>;
  stopGeneration: () => Promise<void>;
  handleRunEvent: (ev: RunEvent) => void;
}

export const useAppStore = create<AppState>((set, get) => ({
  settings: {
    ...DEFAULT_USER_SETTINGS,
    activeModelId: 'gemini-4-neon',
    activeThinkingEffort: 'high',
  },
  canvasBackgroundObjectUrl: null,
  sidebarCollapsed: false,
  sidebarFilter: 'all',
  zenMode: false,
  collapsedProjects: {},

  projects: INITIAL_PROJECTS,
  conversations: [],
  activeProjectId: INITIAL_PROJECTS[0]!.id,
  activeConvId: null,
  loadingConvId: null,
  turnsByConv: {},
  models: DEFAULT_MODEL_CATALOG,
  providers: INITIAL_PROVIDERS,
  searchProviders: DEFAULT_BUILTIN_SEARCH_PROVIDERS,
  skills: [],
  skillScanRoots: [],
  mcpServers: [],
  modelsDevPresets: CURATED_PROVIDER_PRESETS,
  modelsDevFetchedAt: null,
  attachments: [],
  contextUsage: {
    modelContextWindow: 1_000_000,
    systemAndToolsTokens: 0,
    historyTokens: 0,
    attachmentsTokens: 0,
    cacheHitRatio: 0,
  },

  artifacts: {},
  openArtifactIds: [],
  activeArtifactId: null,
  artifactPaneOpen: false,
  artifactPaneWidthPx: null,
  artifactViewModeById: {},

  activePopover: null,
  modelSideDrilledId: null,
  settingsOpen: false,
  settingsTab: 'appearance',
  commandPaletteOpen: false,
  attachmentPreviewOpenCount: 0,
  adjustAttachmentPreviewOpenCount: (delta) =>
    set((s) => ({
      attachmentPreviewOpenCount: Math.max(0, s.attachmentPreviewOpenCount + delta),
    })),
  conversationFindOpen: false,
  conversationFindFocusTick: 0,
  contextMenu: { open: false, kind: 'sidebar', x: 0, y: 0, convId: null, projectId: null, label: '' },
  sidebarRenameTarget: null,
  pendingExternalLink: null,
  toastMessage: null,
  toastId: 0,

  draft: '',
  quotedReply: null,
  composerFocusNonce: 0,
  pendingEditTurnId: null,
  activeEditingTurn: null,
  editingAttachments: [],
  editingQuotedReply: null,
  editingFocusNonce: 0,
  draftsByConv: {},
  queuedMessagesByConv: {},
  runningId: null,
  runningConvId: null,
  pendingApprovalConvId: null,
  pendingQuestionConvId: null,
  generatingTitleConvIds: {},
  sandboxCapabilities: null,
  sessionAllowRulesByConv: {},
  backgroundTasks: [],

  hydrateFromDesktop: async () => {
    const bridge = window.quietAgent;
    if (!bridge) return;
    if (hydrateInFlight) {
      return hydrateInFlight;
    }
    hydrateInFlight = (async () => {
      try {
        const prevActiveProjectId = get().activeProjectId;
        const [
          settings,
          providers,
          searchProviders,
          remoteModels,
          presetsPayload,
          projects,
          conversations,
          sandboxCaps,
          skills,
          skillScanRoots,
          mcpServers,
          backgroundTasks,
        ] = await Promise.all([
          bridge.getSettings?.(),
          bridge.listProviders?.(),
          bridge.listSearchProviders?.(),
          bridge.listModels?.(),
          bridge.listModelsDevPresets?.(),
          bridge.listProjects?.(),
          bridge.listConversations?.(),
          bridge.getSandboxCapabilities?.(),
          bridge.listSkills?.(prevActiveProjectId),
          bridge.listSkillScanRoots?.(prevActiveProjectId),
          bridge.listMcpServers?.(),
          bridge.listBackgroundTasks?.(),
        ]);
        set((s) => {
          const baseModels = remoteModels && remoteModels.length > 0 ? remoteModels : s.models;
          const validModel =
            settings?.activeModelId && baseModels.some((m) => m.id === settings.activeModelId)
              ? settings.activeModelId
              : (baseModels.find((m) => m.enabled !== false)?.id ?? s.settings.activeModelId);
          const resolvedModel = baseModels.find((m) => m.id === validModel) ?? baseModels[0]!;
          const mergedSettings: UserSettings = settings
            ? {
                ...s.settings,
                ...settings,
                sandbox: {
                  ...DEFAULT_SANDBOX_POLICY,
                  ...(settings.sandbox ?? {}),
                },
                decisionModel: {
                  ...DEFAULT_DECISION_MODEL_CONFIG,
                  ...(settings.decisionModel ?? {}),
                },
                approvalRules: Array.isArray(settings.approvalRules)
                  ? settings.approvalRules
                  : s.settings.approvalRules,
                linkOpenPolicy: settings.linkOpenPolicy ?? s.settings.linkOpenPolicy,
                trustedLinkDomains: Array.isArray(settings.trustedLinkDomains)
                  ? settings.trustedLinkDomains
                  : s.settings.trustedLinkDomains,
                webSearch: {
                  ...DEFAULT_WEB_SEARCH_SETTINGS,
                  ...(settings.webSearch ?? {}),
                  commonOptions: {
                    ...DEFAULT_SEARCH_COMMON_OPTIONS,
                    ...(settings.webSearch?.commonOptions ?? {}),
                  },
                },
                titleGeneration: {
                  ...DEFAULT_TITLE_GENERATION_CONFIG,
                  ...(settings.titleGeneration ?? {}),
                },
                systemPrompts: normalizeSystemPromptSettings(settings.systemPrompts),
                canvasBackground: normalizeCanvasBackgroundSettings(settings.canvasBackground),
                skills: normalizeSkillsSettings(settings.skills),
                activeModelId: validModel,
                activeThinkingEffort:
                  settings.activeThinkingEffort !== undefined
                    ? settings.activeThinkingEffort
                    : resolvedModel.defaultEffort,
              }
            : s.settings;
          const pinnedIds = mergedSettings.pinnedModelIds;
          const effortMap = mergedSettings.modelEfforts ?? {};

          const nextProjects = projects && projects.length > 0 ? projects : s.projects;
          const nextConvs = conversations ?? s.conversations;
          const nextActiveProjectId = nextProjects.some((p) => p.id === s.activeProjectId)
            ? s.activeProjectId
            : nextProjects[0]!.id;
          return {
            settings: mergedSettings,
            sandboxCapabilities: sandboxCaps ?? s.sandboxCapabilities,
            models: baseModels.map((m) => ({
              ...m,
              supportedEfforts:
                m.supportedEfforts.length > 0 && !m.supportedEfforts.includes('auto')
                  ? (['auto', ...m.supportedEfforts] as ThinkingEffort[])
                  : m.supportedEfforts,
              enabled: m.enabled !== false,
              pinned: pinnedIds.includes(m.id),
              defaultEffort: effortMap[m.id] !== undefined ? effortMap[m.id]! : m.defaultEffort,
            })),
            contextUsage: {
              ...s.contextUsage,
              modelContextWindow: resolvedModel.contextWindowTokens,
            },
            providers:
              providers && providers.length > 0 ? providers.filter((p) => p.protocol !== 'fixture') : s.providers,
            searchProviders:
              searchProviders && searchProviders.length > 0 ? searchProviders : s.searchProviders,
            skills: Array.isArray(skills) ? skills : s.skills,
            skillScanRoots: Array.isArray(skillScanRoots) ? skillScanRoots : s.skillScanRoots,
            mcpServers: Array.isArray(mcpServers) ? mcpServers : s.mcpServers,
            backgroundTasks: Array.isArray(backgroundTasks) ? backgroundTasks : s.backgroundTasks,
            modelsDevPresets:
              presetsPayload?.presets && presetsPayload.presets.length > 0
                ? presetsPayload.presets
                : s.modelsDevPresets,
            modelsDevFetchedAt: presetsPayload?.fetchedAt ?? s.modelsDevFetchedAt,
            projects: nextProjects,
            activeProjectId: nextActiveProjectId,
            conversations: nextConvs,
          };
        });

        if (get().activeProjectId !== prevActiveProjectId) {
          void get().refreshSkills(get().activeProjectId);
        }

        // Load managed paper wallpaper asset asynchronously if configured
        const bgCfg = get().settings.canvasBackground;
        if (bgCfg?.imageFileName && bridge.getCanvasBackgroundAsset) {
          const capturedEpoch = wallpaperEpoch;
          const asset = await bridge.getCanvasBackgroundAsset();
          if (asset && wallpaperEpoch === capturedEpoch) {
            const nextUrl = createCanvasBackgroundBlobUrl(asset);
            let oldUrlToRevoke: string | null = null;
            set((prev) => {
              if (wallpaperEpoch !== capturedEpoch) {
                return prev;
              }
              if (prev.canvasBackgroundObjectUrl && prev.canvasBackgroundObjectUrl !== nextUrl) {
                oldUrlToRevoke = prev.canvasBackgroundObjectUrl;
              }
              return { canvasBackgroundObjectUrl: nextUrl };
            });
            revokeObjectUrlSafe(oldUrlToRevoke);
          }
        }
      } catch {
        // Keep seed state on any IPC error
      } finally {
        hydrateInFlight = null;
      }
    })();
    return hydrateInFlight;
  },

  setTheme: (theme) => {
    set((s) => ({ settings: { ...s.settings, theme } }));
    void window.quietAgent?.updateSettings?.({ theme });
  },
  setProseFont: (proseFont) => {
    set((s) => ({ settings: { ...s.settings, proseFont } }));
    void window.quietAgent?.updateSettings?.({ proseFont });
  },
  setReadingMeasure: (readingMeasure) => {
    set((s) => ({ settings: { ...s.settings, readingMeasure } }));
    void window.quietAgent?.updateSettings?.({ readingMeasure });
  },
  setStickyPromptMode: (stickyPromptMode) => {
    set((s) => ({ settings: { ...s.settings, stickyPromptMode } }));
    void window.quietAgent?.updateSettings?.({ stickyPromptMode });
  },
  setAutoPanguSpacing: (autoPanguSpacing) => {
    set((s) => ({ settings: { ...s.settings, autoPanguSpacing } }));
    void window.quietAgent?.updateSettings?.({ autoPanguSpacing });
  },
  setCjkTextAutospace: (cjkTextAutospace) => {
    set((s) => ({ settings: { ...s.settings, cjkTextAutospace } }));
    void window.quietAgent?.updateSettings?.({ cjkTextAutospace });
  },
  updateCanvasBackground: (patch) => {
    const cur = normalizeCanvasBackgroundSettings(get().settings.canvasBackground);
    const next = normalizeCanvasBackgroundSettings({
      ...DEFAULT_CANVAS_BACKGROUND_SETTINGS,
      ...cur,
      ...patch,
    });
    set((s) => ({ settings: { ...s.settings, canvasBackground: next } }));
    if (canvasBgSaveTimer) {
      clearTimeout(canvasBgSaveTimer);
    }
    canvasBgSaveTimer = setTimeout(() => {
      canvasBgSaveTimer = null;
      void window.quietAgent?.updateSettings?.({ canvasBackground: get().settings.canvasBackground });
    }, 120);
  },
  pickCanvasBackgroundImage: async () => {
    if (!window.quietAgent?.pickCanvasBackgroundImage) {
      return { ok: false, error: '当前环境不支持系统文件选择器，请直接点击上传或拖入图片' };
    }
    const res = await window.quietAgent.pickCanvasBackgroundImage();
    if (!res.ok) {
      return { ok: false, canceled: res.canceled, error: res.error };
    }
    wallpaperEpoch += 1;
    const nextUrl = createCanvasBackgroundBlobUrl(res.asset);
    const prevUrl = get().canvasBackgroundObjectUrl;
    set((s) => ({
      settings: res.settings
        ? {
            ...s.settings,
            canvasBackground: normalizeCanvasBackgroundSettings(res.settings.canvasBackground),
          }
        : s.settings,
      canvasBackgroundObjectUrl: nextUrl ?? s.canvasBackgroundObjectUrl,
    }));
    if (nextUrl && prevUrl !== nextUrl) {
      revokeObjectUrlSafe(prevUrl);
    }
    return { ok: true };
  },
  uploadCanvasBackgroundFile: async (file) => {
    const allowedExt = /\.(png|jpe?g|webp|avif|gif)$/i;
    if (!file.type.startsWith('image/') && !allowedExt.test(file.name)) {
      return { ok: false, error: '请选择 PNG、JPG、WebP、AVIF 或 GIF 格式的图片' };
    }
    if (file.size > 20 * 1024 * 1024) {
      return { ok: false, error: '图片过大（请控制在 20 MB 以内）' };
    }
    if (window.quietAgent?.saveCanvasBackgroundImage) {
      const buf = await file.arrayBuffer();
      const res = await window.quietAgent.saveCanvasBackgroundImage({
        fileName: file.name || 'wallpaper.png',
        mimeType: file.type || undefined,
        bytes: new Uint8Array(buf),
      });
      if (!res.ok) {
        return { ok: false, error: res.error ?? '保存背景图失败' };
      }
      wallpaperEpoch += 1;
      const nextUrl = createCanvasBackgroundBlobUrl(res.asset);
      const prevUrl = get().canvasBackgroundObjectUrl;
      set((s) => ({
        settings: res.settings
          ? {
              ...s.settings,
              canvasBackground: normalizeCanvasBackgroundSettings(res.settings.canvasBackground),
            }
          : s.settings,
        canvasBackgroundObjectUrl: nextUrl ?? s.canvasBackgroundObjectUrl,
      }));
      if (nextUrl && prevUrl !== nextUrl) {
        revokeObjectUrlSafe(prevUrl);
      }
      return { ok: true };
    }
    // Browser preview fallback
    const nextUrl = URL.createObjectURL(file);
    const prevUrl = get().canvasBackgroundObjectUrl;
    const cur = normalizeCanvasBackgroundSettings(get().settings.canvasBackground);
    set((s) => ({
      settings: {
        ...s.settings,
        canvasBackground: {
          ...cur,
          enabled: true,
          imageFileName: file.name || 'custom-bg.png',
          imageLabel: file.name || 'custom-bg.png',
        },
      },
      canvasBackgroundObjectUrl: nextUrl,
    }));
    if (prevUrl && prevUrl !== nextUrl) {
      revokeObjectUrlSafe(prevUrl);
    }
    return { ok: true };
  },
  clearCanvasBackgroundImage: async () => {
    if (canvasBgSaveTimer) {
      clearTimeout(canvasBgSaveTimer);
      canvasBgSaveTimer = null;
    }
    const prevUrl = get().canvasBackgroundObjectUrl;
    wallpaperEpoch += 1;
    const res = await window.quietAgent?.clearCanvasBackgroundImage?.();
    set((s) => ({
      settings: res?.settings
        ? {
            ...s.settings,
            canvasBackground: normalizeCanvasBackgroundSettings(res.settings.canvasBackground),
          }
        : {
            ...s.settings,
            canvasBackground: {
              ...normalizeCanvasBackgroundSettings(s.settings.canvasBackground),
              enabled: false,
              imageFileName: null,
              imageLabel: null,
            },
          },
      canvasBackgroundObjectUrl: null,
    }));
    revokeObjectUrlSafe(prevUrl);
  },
  setOutputMode: (outputMode) => {
    set((s) => ({ settings: { ...s.settings, outputMode } }));
    void window.quietAgent?.updateSettings?.({ outputMode });
  },
  setPermissionPreset: (permissionPreset) => {
    set((s) => ({ settings: { ...s.settings, permissionPreset }, activePopover: null }));
    void window.quietAgent?.updateSettings?.({ permissionPreset });
  },
  updateSandboxPolicy: (patch) => {
    const nextSandbox = { ...DEFAULT_SANDBOX_POLICY, ...(get().settings.sandbox ?? {}), ...patch };
    set((s) => ({ settings: { ...s.settings, sandbox: nextSandbox } }));
    void window.quietAgent?.updateSettings?.({ sandbox: nextSandbox });
  },
  updateDecisionModelConfig: (patch) => {
    const nextDm = { ...DEFAULT_DECISION_MODEL_CONFIG, ...(get().settings.decisionModel ?? {}), ...patch };
    set((s) => ({ settings: { ...s.settings, decisionModel: nextDm } }));
    void window.quietAgent?.updateSettings?.({ decisionModel: nextDm });
  },
  updateTitleGenerationConfig: (patch) => {
    const cur = {
      ...DEFAULT_TITLE_GENERATION_CONFIG,
      ...(get().settings.titleGeneration ?? {}),
    };
    const nextCfg: TitleGenerationConfig = {
      ...cur,
      ...patch,
      everyNTurns: Math.max(
        2,
        Math.min(50, Math.floor(Number(patch.everyNTurns ?? cur.everyNTurns) || 3))
      ),
    };
    set((s) => ({ settings: { ...s.settings, titleGeneration: nextCfg } }));
    void window.quietAgent?.updateSettings?.({ titleGeneration: nextCfg });
  },
  setSystemPromptOverride: (slotId, content) => {
    const cur = normalizeSystemPromptSettings(get().settings.systemPrompts);
    const nextOverrides = { ...cur.overrides };
    if (content === null || content.trim().length === 0) {
      delete nextOverrides[slotId];
    } else {
      nextOverrides[slotId] = content;
    }
    const nextPrompts: SystemPromptSettings = normalizeSystemPromptSettings({
      ...cur,
      overrides: nextOverrides,
    });
    set((s) => ({ settings: { ...s.settings, systemPrompts: nextPrompts } }));
    void window.quietAgent?.updateSettings?.({ systemPrompts: nextPrompts });
  },
  resetSystemPrompt: (slotId) => {
    get().setSystemPromptOverride(slotId, null);
  },
  resetAllSystemPrompts: () => {
    const cur = normalizeSystemPromptSettings(get().settings.systemPrompts);
    const nextPrompts: SystemPromptSettings = {
      ...DEFAULT_SYSTEM_PROMPT_SETTINGS,
      presets: cur.presets,
    };
    set((s) => ({ settings: { ...s.settings, systemPrompts: nextPrompts } }));
    void window.quietAgent?.updateSettings?.({ systemPrompts: nextPrompts });
  },
  setGlobalPromptAppend: (content) => {
    const cur = normalizeSystemPromptSettings(get().settings.systemPrompts);
    const nextPrompts: SystemPromptSettings = normalizeSystemPromptSettings({
      ...cur,
      globalAppend: content,
    });
    set((s) => ({ settings: { ...s.settings, systemPrompts: nextPrompts } }));
    void window.quietAgent?.updateSettings?.({ systemPrompts: nextPrompts });
  },
  savePromptPreset: (input) => {
    const cur = normalizeSystemPromptSettings(get().settings.systemPrompts);
    const now = new Date().toISOString();
    const trimmedName = input.name.trim() || '未命名提示词预设';
    const existingIdx = input.id ? cur.presets.findIndex((p) => p.id === input.id) : -1;
    const saved: PromptPreset = {
      id:
        existingIdx >= 0
          ? cur.presets[existingIdx]!.id
          : `preset_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name: trimmedName,
      description: input.description?.trim() || undefined,
      content: input.content,
      updatedAt: now,
    };
    const nextPresets =
      existingIdx >= 0
        ? cur.presets.map((p, idx) => (idx === existingIdx ? saved : p))
        : [saved, ...cur.presets];
    const nextPrompts: SystemPromptSettings = { ...cur, presets: nextPresets };
    set((s) => ({ settings: { ...s.settings, systemPrompts: nextPrompts } }));
    void window.quietAgent?.updateSettings?.({ systemPrompts: nextPrompts });
    return saved;
  },
  deletePromptPreset: (presetId) => {
    const cur = normalizeSystemPromptSettings(get().settings.systemPrompts);
    const nextPrompts: SystemPromptSettings = {
      ...cur,
      presets: cur.presets.filter((p) => p.id !== presetId),
    };
    set((s) => ({ settings: { ...s.settings, systemPrompts: nextPrompts } }));
    void window.quietAgent?.updateSettings?.({ systemPrompts: nextPrompts });
  },
  addApprovalRule: (input) => {
    const cleanPattern = input.pattern?.trim() || undefined;
    const cur = get().settings.approvalRules ?? [];
    const duplicate = cur.some(
      (r) =>
        r.action === input.action &&
        r.toolName === input.toolName &&
        (r.pattern ?? '') === (cleanPattern ?? '')
    );
    if (duplicate) return;
    const rule: ApprovalRule = {
      id: `rule_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      action: input.action,
      toolName: input.toolName,
      pattern: cleanPattern,
      note: input.note?.trim() || undefined,
      createdAt: new Date().toISOString(),
    };
    const nextRules = [rule, ...cur];
    set((s) => ({ settings: { ...s.settings, approvalRules: nextRules } }));
    void window.quietAgent?.updateSettings?.({ approvalRules: nextRules });
  },
  removeApprovalRule: (ruleId) => {
    const nextRules = get().settings.approvalRules.filter((r) => r.id !== ruleId);
    set((s) => ({ settings: { ...s.settings, approvalRules: nextRules } }));
    void window.quietAgent?.updateSettings?.({ approvalRules: nextRules });
  },
  refreshSessionAllowRules: async (convId) => {
    if (!window.quietAgent?.listSessionAllowRules) return;
    const rules = await window.quietAgent.listSessionAllowRules(convId);
    set((s) => ({
      sessionAllowRulesByConv: {
        ...s.sessionAllowRulesByConv,
        [convId]: rules,
      },
    }));
  },
  clearSessionAllowRules: async (convId) => {
    await window.quietAgent?.clearSessionAllowRules?.(convId);
    set((s) => ({
      sessionAllowRulesByConv: {
        ...s.sessionAllowRulesByConv,
        [convId]: [],
      },
    }));
  },
  setLinkOpenPolicy: (linkOpenPolicy) => {
    set((s) => ({ settings: { ...s.settings, linkOpenPolicy } }));
    void window.quietAgent?.updateSettings?.({ linkOpenPolicy });
  },
  removeTrustedLinkDomain: (domain) => {
    const next = (get().settings.trustedLinkDomains ?? []).filter((d) => d !== domain);
    set((s) => ({ settings: { ...s.settings, trustedLinkDomains: next } }));
    void window.quietAgent?.updateSettings?.({ trustedLinkDomains: next });
  },
  requestOpenExternalLink: (url, label) => {
    const cleanUrl = url.trim();
    if (!cleanUrl) return;
    const info = analyzeExternalLink(cleanUrl, label);
    const settings = get().settings;
    const trustedDomains = settings.trustedLinkDomains ?? [];
    const policy = settings.linkOpenPolicy ?? 'ask';

    const canSkipPrompt =
      info.valid &&
      info.allowedProtocol &&
      !info.spoofedLabelDomain &&
      !info.isPunycode &&
      !info.isIpAddress &&
      !info.hasUserinfo &&
      !info.isHttpUnencrypted &&
      (policy === 'direct' || (info.hostname && trustedDomains.includes(info.hostname)));

    if (canSkipPrompt) {
      if (window.quietAgent?.openExternalUrl) {
        void window.quietAgent.openExternalUrl(info.rawUrl).then((res) => {
          if (!res.ok) get().showToast(res.error ?? '无法在系统浏览器打开链接');
        });
      } else {
        window.open(info.rawUrl, '_blank', 'noopener,noreferrer');
      }
      return;
    }

    set({ pendingExternalLink: { url: cleanUrl, label } });
  },
  dismissExternalLink: () => set({ pendingExternalLink: null }),
  confirmOpenExternalLink: async (trustDomain = false) => {
    const pending = get().pendingExternalLink;
    if (!pending) return;
    const info = analyzeExternalLink(pending.url, pending.label);
    set({ pendingExternalLink: null });
    if (!info.valid || !info.allowedProtocol) return;

    if (
      trustDomain &&
      info.hostname &&
      info.protocol === 'https:' &&
      !info.spoofedLabelDomain &&
      !info.isIpAddress &&
      !info.hasUserinfo
    ) {
      const cur = get().settings.trustedLinkDomains ?? [];
      if (!cur.includes(info.hostname)) {
        const next = [info.hostname, ...cur];
        set((s) => ({ settings: { ...s.settings, trustedLinkDomains: next } }));
        void window.quietAgent?.updateSettings?.({ trustedLinkDomains: next });
      }
    }

    if (window.quietAgent?.openExternalUrl) {
      const res = await window.quietAgent.openExternalUrl(info.rawUrl);
      if (!res.ok) {
        get().showToast(res.error ?? '无法在系统浏览器打开链接');
      }
    } else {
      window.open(info.rawUrl, '_blank', 'noopener,noreferrer');
    }
  },
  setPlanReviewPolicy: (planReviewPolicy) => {
    set((s) => ({ settings: { ...s.settings, planReviewPolicy } }));
    void window.quietAgent?.updateSettings?.({ planReviewPolicy });
  },
  setQueueBehavior: (queueBehavior) => {
    set((s) => ({ settings: { ...s.settings, queueBehavior } }));
    void window.quietAgent?.updateSettings?.({ queueBehavior });
  },
  setShowEnvBar: (showEnvBar) => {
    set((s) => ({ settings: { ...s.settings, showEnvBar } }));
    void window.quietAgent?.updateSettings?.({ showEnvBar });
  },
  setAutoOpenArtifactPane: (autoOpenArtifactPane) => {
    set((s) => ({ settings: { ...s.settings, autoOpenArtifactPane } }));
    void window.quietAgent?.updateSettings?.({ autoOpenArtifactPane });
  },
  setAgentMode: (activeAgentMode) => {
    const prev = get();
    if (prev.settings.activeAgentMode === activeAgentMode) return;

    const activeConvId = prev.activeConvId;
    const hasActiveRunHere = Boolean(
      prev.runningId && (!activeConvId || prev.runningConvId === activeConvId)
    );
    const hasPendingStartHere = Boolean(
      pendingStartRun && (!activeConvId || pendingStartRun.convId === activeConvId)
    );

    set((s) => ({
      settings: { ...s.settings, activeAgentMode },
    }));

    if (hasActiveRunHere) {
      void get().stopGeneration();
      get().showToast(
        activeAgentMode === 'task'
          ? '已切换至「自主任务」模式，并终止当前回复'
          : '已切换至「纯对话」模式，并终止当前任务'
      );
    } else if (hasPendingStartHere) {
      get().showToast(
        activeAgentMode === 'task'
          ? '已切换至「自主任务」模式，并终止当前回复'
          : '已切换至「纯对话」模式，并终止当前任务'
      );
    }

    void (async () => {
      try {
        await window.quietAgent?.updateSettings?.({ activeAgentMode });
      } finally {
        if (get().settings.activeAgentMode === activeAgentMode) {
          await get().refreshContextUsage(get().activeConvId);
        }
      }
    })();
  },

  toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
  setSidebarFilter: (sidebarFilter) => set({ sidebarFilter }),
  toggleZenMode: () => set((s) => ({ zenMode: !s.zenMode })),
  toggleProjectCollapse: (projectId) =>
    set((s) => ({
      collapsedProjects: { ...s.collapsedProjects, [projectId]: !s.collapsedProjects[projectId] },
    })),

  selectProject: (projectId) => {
    const s = get();
    void s.refreshSkills(projectId);
    const firstConv = s.conversations.find((c) => c.projectId === projectId && !c.archived);
    if (firstConv) {
      get().selectConversation(firstConv.id);
      return;
    }
    set((s) => {
      const draftPatch = swapDraftState(s, null, projectId);
      return {
        activeProjectId: projectId,
        activeConvId: null,
        loadingConvId: null,
        activePopover: null,
        collapsedProjects: { ...s.collapsedProjects, [projectId]: false },
        draftsByConv: draftPatch.draftsByConv,
        draft: draftPatch.draft,
        attachments: draftPatch.attachments,
        quotedReply: draftPatch.quotedReply,
        contextUsage: {
          ...draftPatch.contextUsage,
          systemAndToolsTokens: 0,
          historyTokens: 0,
          cacheHitRatio: 0,
        },
      };
    });
  },

  createProject: (name, rootPath) => {
    const clean = name.trim();
    if (!clean) return;
    if (window.quietAgent?.createProject) {
      void window.quietAgent.createProject({ name: clean, rootPath }).then((project) => {
        set((s) => {
          const draftPatch = swapDraftState(s, null, project.id);
          return {
            projects: [...s.projects, project],
            activeProjectId: project.id,
            activeConvId: null,
            activePopover: null,
            draftsByConv: draftPatch.draftsByConv,
            draft: draftPatch.draft,
            attachments: draftPatch.attachments,
            quotedReply: draftPatch.quotedReply,
            contextUsage: draftPatch.contextUsage,
          };
        });
      });
      return;
    }
    const id = `proj_${Date.now()}`;
    const now = new Date().toISOString();
    const project: WorkspaceProject = {
      id,
      name: clean,
      shortName: clean.split('·')[0]?.trim() || clean,
      rootPath,
      gitBranch: rootPath ? 'main' : undefined,
      createdAt: now,
      updatedAt: now,
    };
    set((s) => {
      const draftPatch = swapDraftState(s, null, id);
      return {
        projects: [...s.projects, project],
        activeProjectId: id,
        activeConvId: null,
        activePopover: null,
        draftsByConv: draftPatch.draftsByConv,
        draft: draftPatch.draft,
        attachments: draftPatch.attachments,
        quotedReply: draftPatch.quotedReply,
        contextUsage: draftPatch.contextUsage,
      };
    });
  },

  updateProject: (projectId, patch) => {
    const cleanName = patch.name !== undefined ? patch.name.trim() : undefined;
    if (patch.name !== undefined && !cleanName) return;
    if (window.quietAgent?.updateProject) {
      void window.quietAgent.updateProject(projectId, { ...patch, name: cleanName }).then((updated) => {
        set((s) => ({
          projects: s.projects.map((p) => (p.id === projectId ? updated : p)),
        }));
      });
      return;
    }
    set((s) => ({
      projects: s.projects.map((p) =>
        p.id === projectId
          ? {
              ...p,
              ...(cleanName ? { name: cleanName, shortName: cleanName.split('·')[0]?.trim() || cleanName } : {}),
              ...(patch.rootPath !== undefined ? { rootPath: patch.rootPath } : {}),
              updatedAt: new Date().toISOString(),
            }
          : p
      ),
    }));
  },

  deleteProject: (projectId) => {
    const curProjects = get().projects;
    if (curProjects.length <= 1) return;
    const remaining = curProjects.filter((p) => p.id !== projectId);
    if (remaining.length === 0) return;
    const fallbackProjectId = remaining[0]!.id;
    void window.quietAgent?.deleteProject?.(projectId);
    set((s) => {
      const nextDrafts = { ...s.draftsByConv };
      delete nextDrafts[`__new__:${projectId}`];
      return {
        projects: remaining,
        conversations: s.conversations.map((c) =>
          c.projectId === projectId ? { ...c, projectId: fallbackProjectId } : c
        ),
        activeProjectId: s.activeProjectId === projectId ? fallbackProjectId : s.activeProjectId,
        draftsByConv: nextDrafts,
      };
    });
  },

  selectConversation: (convId) => {
    const conv = get().conversations.find((c) => c.id === convId);
    if (!conv) return;
    cancelPendingSelectConvSecondary();
    touchRecentConv(convId);
    const needsLoad = Boolean(
      window.quietAgent?.getConversationItems && get().turnsByConv[convId] === undefined
    );
    set((s) => {
      const scopedArtifacts = scopeOpenArtifactsForConversation(s, conv.id);
      const nextState = {
        ...s,
        activeConvId: conv.id,
        activeProjectId: conv.projectId,
        loadingConvId: needsLoad ? conv.id : null,
        activePopover: null,
        collapsedProjects: { ...s.collapsedProjects, [conv.projectId]: false },
        artifacts: scopedArtifacts.artifacts,
        openArtifactIds: scopedArtifacts.openArtifactIds,
        artifactViewModeById: scopedArtifacts.artifactViewModeById,
      };
      const pruned = pruneRendererConversationCache(nextState);
      const draftPatch = swapDraftState(s, conv.id, conv.projectId);
      return {
        activeConvId: conv.id,
        activeProjectId: conv.projectId,
        loadingConvId: needsLoad ? conv.id : null,
        activePopover: null,
        conversationFindOpen: false,
        activeEditingTurn: null,
        editingAttachments: [],
        editingQuotedReply: null,
        collapsedProjects: nextState.collapsedProjects,
        turnsByConv: pruned.turnsByConv,
        artifacts: pruned.artifacts,
        artifactViewModeById: pruned.artifactViewModeById,
        openArtifactIds: scopedArtifacts.openArtifactIds,
        activeArtifactId: scopedArtifacts.activeArtifactId,
        artifactPaneOpen: scopedArtifacts.artifactPaneOpen,
        sessionAllowRulesByConv: pruned.sessionAllowRulesByConv,
        draftsByConv: draftPatch.draftsByConv,
        draft: draftPatch.draft,
        attachments: draftPatch.attachments,
        quotedReply: draftPatch.quotedReply,
        contextUsage: draftPatch.contextUsage,
      };
    });

    const runSecondaryConversationLoads = (targetConvId: string) => {
      if (get().activeConvId !== targetConvId) return;
      if (window.quietAgent?.listArtifacts) {
        void window.quietAgent.listArtifacts(targetConvId).then((docs) => {
          if (docs.length === 0) return;
          if (get().activeConvId !== targetConvId) return;
          set((s) => {
            if (!s.conversations.some((c) => c.id === targetConvId)) return s;
            let changed = false;
            const nextArtifacts = { ...s.artifacts };
            for (const doc of docs) {
              const prevDoc = s.artifacts[doc.id];
              if (
                !prevDoc ||
                prevDoc.updatedAt !== doc.updatedAt ||
                prevDoc.content.length !== doc.content.length
              ) {
                nextArtifacts[doc.id] = doc;
                changed = true;
              }
            }
            return changed ? { artifacts: nextArtifacts } : s;
          });
        });
      }
      void get().refreshSessionAllowRules(targetConvId);
      void get().refreshContextUsage(targetConvId);
    };

    // Load persisted items & artifacts from Electron Main when switching conversations
    if (needsLoad && window.quietAgent?.getConversationItems) {
      void window.quietAgent
        .getConversationItems(convId)
        .then((items) => {
          if (!get().conversations.some((c) => c.id === convId)) return;
          touchRecentConv(convId);
          set((s) => {
            if (!s.conversations.some((c) => c.id === convId)) return s;
            const existingTurns = s.turnsByConv[convId];
            if (
              (s.runningConvId === convId || pendingStartRun?.convId === convId) &&
              existingTurns &&
              existingTurns.some((t) => t.status === 'streaming')
            ) {
              return {
                loadingConvId: s.loadingConvId === convId ? null : s.loadingConvId,
              };
            }
            const nextTurns = {
              ...s.turnsByConv,
              [convId]: conversationItemsToTurns(items),
            };
            const pruned = pruneRendererConversationCache({
              ...s,
              turnsByConv: nextTurns,
            });
            return {
              turnsByConv: pruned.turnsByConv,
              artifacts: pruned.artifacts,
              artifactViewModeById: pruned.artifactViewModeById,
              sessionAllowRulesByConv: pruned.sessionAllowRulesByConv,
              loadingConvId: s.loadingConvId === convId ? null : s.loadingConvId,
            };
          });
        })
        .catch(() => {
          set((s) => ({
            loadingConvId: s.loadingConvId === convId ? null : s.loadingConvId,
          }));
        })
        .finally(() => {
          runSecondaryConversationLoads(convId);
        });
    } else {
      selectConvSecondaryTimer = setTimeout(() => {
        selectConvSecondaryTimer = null;
        runSecondaryConversationLoads(convId);
      }, 100);
    }
  },

  startNewConversation: () => {
    cancelPendingSelectConvSecondary();
    set((s) => {
      const draftPatch = swapDraftState(s, null, s.activeProjectId);
      const scopedArtifacts = scopeOpenArtifactsForConversation(s, null);
      return {
        activeConvId: null,
        activePopover: null,
        conversationFindOpen: false,
        activeEditingTurn: null,
        editingAttachments: [],
        editingQuotedReply: null,
        ...scopedArtifacts,
        ...(s.sidebarFilter === 'archived' ? { sidebarFilter: 'all' as const } : {}),
        draftsByConv: draftPatch.draftsByConv,
        draft: draftPatch.draft,
        attachments: draftPatch.attachments,
        quotedReply: draftPatch.quotedReply,
        contextUsage: {
          ...draftPatch.contextUsage,
          systemAndToolsTokens: 0,
          historyTokens: 0,
          cacheHitRatio: 0,
        },
      };
    });
  },

  startNewConversationInProject: (projectId) => {
    cancelPendingSelectConvSecondary();
    set((s) => {
      const draftPatch = swapDraftState(s, null, projectId);
      const scopedArtifacts = scopeOpenArtifactsForConversation(s, null);
      return {
        activeProjectId: projectId,
        activeConvId: null,
        activePopover: null,
        conversationFindOpen: false,
        activeEditingTurn: null,
        editingAttachments: [],
        editingQuotedReply: null,
        ...scopedArtifacts,
        ...(s.sidebarFilter === 'archived' ? { sidebarFilter: 'all' as const } : {}),
        collapsedProjects: { ...s.collapsedProjects, [projectId]: false },
        draftsByConv: draftPatch.draftsByConv,
        draft: draftPatch.draft,
        attachments: draftPatch.attachments,
        quotedReply: draftPatch.quotedReply,
        contextUsage: {
          ...draftPatch.contextUsage,
          systemAndToolsTokens: 0,
          historyTokens: 0,
          cacheHitRatio: 0,
        },
      };
    });
  },

  renameConversation: (convId, newTitle) => {
    const clean = newTitle.trim();
    if (!clean) return;
    const cur = get().conversations.find((c) => c.id === convId);
    if (cur && clean === cur.title) return;
    void window.quietAgent?.updateConversation?.(convId, {
      title: clean,
      titleSource: 'manual',
    });
    set((s) => {
      const nextGenerating = { ...s.generatingTitleConvIds };
      delete nextGenerating[convId];
      return {
        conversations: s.conversations.map((c) =>
          c.id === convId
            ? {
                ...c,
                title: clean,
                titleSource: 'manual',
                updatedAt: new Date().toISOString(),
              }
            : c
        ),
        generatingTitleConvIds: nextGenerating,
      };
    });
  },

  applyConversationTitleUpdated: (payload) => {
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === payload.conversationId
          ? {
              ...c,
              title: payload.title,
              titleSource: payload.titleSource,
              titleAutoGeneratedAtTurn: payload.titleAutoGeneratedAtTurn,
              updatedAt: payload.updatedAt,
            }
          : c
      ),
    }));
  },

  setConversationTitleGenerating: (payload) => {
    set((s) => {
      const next = { ...s.generatingTitleConvIds };
      if (payload.generating) {
        next[payload.conversationId] = true;
      } else {
        delete next[payload.conversationId];
      }
      return { generatingTitleConvIds: next };
    });
  },

  generateConversationTitle: async (convId, options) => {
    const force = options?.force ?? true;
    const silent = options?.silent ?? false;

    if (window.quietAgent?.generateConversationTitle) {
      try {
        const res = await window.quietAgent.generateConversationTitle(convId, { force });
        if (res.status === 'ok' && res.conversation) {
          get().applyConversationTitleUpdated({
            conversationId: res.conversation.id,
            title: res.conversation.title,
            titleSource: res.conversation.titleSource ?? 'auto',
            titleAutoGeneratedAtTurn: res.conversation.titleAutoGeneratedAtTurn,
            updatedAt: res.conversation.updatedAt,
          });
        } else if (!silent && res.message) {
          get().showToast(res.message);
        }
        return res;
      } catch (err) {
        const message = err instanceof Error ? err.message : '标题生成失败';
        if (!silent) get().showToast(message);
        return { status: 'error', message };
      }
    }

    // Browser preview fallback (no Electron IPC)
    const state = get();
    const conv = state.conversations.find((c) => c.id === convId);
    if (!conv) return { status: 'skipped', message: '会话不存在' };
    const turns = state.turnsByConv[convId] ?? [];
    const completedTurns = turns.filter((t) => t.status === 'completed').length;
    const cfg = state.settings.titleGeneration ?? DEFAULT_TITLE_GENERATION_CONFIG;

    if (!force && !shouldAutoGenerateTitle({ conversation: conv, completedTurns, config: cfg })) {
      return { status: 'skipped' };
    }
    if (turns.length === 0) {
      const message = '当前会话尚无内容，无法生成标题';
      if (!silent) get().showToast(message);
      return { status: 'skipped', message };
    }

    get().setConversationTitleGenerating({ conversationId: convId, generating: true });
    try {
      await new Promise((r) => setTimeout(r, 320));
      const latestConv = get().conversations.find((c) => c.id === convId);
      if (!latestConv || (!force && latestConv.titleSource === 'manual')) {
        return { status: 'skipped', message: '标题已被手动修改，已保留您的标题' };
      }
      const syntheticItems: ConversationItem[] = turns.flatMap((t) => {
        const out: ConversationItem[] = [
          {
            id: `${t.id}_u`,
            conversationId: convId,
            turnId: t.id,
            createdAt: latestConv.updatedAt,
            type: 'user_message',
            text: t.userText,
            attachmentIds: (t.attachments ?? []).map((a) => a.id),
            attachments: t.attachments,
          },
        ];
        const reply = t.streamChunks?.join('') ?? '';
        if (reply.trim()) {
          out.push({
            id: `${t.id}_a`,
            conversationId: convId,
            turnId: t.id,
            createdAt: latestConv.updatedAt,
            type: 'assistant_message',
            text: reply,
            status: 'completed',
            modelId: latestConv.modelId,
          });
        }
        return out;
      });
      const generated = buildFallbackConversationTitle(syntheticItems);
      if (!generated) {
        const message = '无法从当前对话提取标题';
        if (!silent) get().showToast(message);
        return { status: 'skipped', message };
      }
      const updatedConv: Conversation = {
        ...latestConv,
        title: generated,
        titleSource: 'auto',
        titleAutoGeneratedAtTurn: Math.max(1, completedTurns),
      };
      get().applyConversationTitleUpdated({
        conversationId: updatedConv.id,
        title: updatedConv.title,
        titleSource: 'auto',
        titleAutoGeneratedAtTurn: updatedConv.titleAutoGeneratedAtTurn,
        updatedAt: updatedConv.updatedAt,
      });
      return { status: 'ok', conversation: updatedConv, title: updatedConv.title };
    } finally {
      get().setConversationTitleGenerating({ conversationId: convId, generating: false });
    }
  },

  moveConversationToProject: (convId, projectId) => {
    void window.quietAgent?.updateConversation?.(convId, { projectId });
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === convId ? { ...c, projectId } : c
      ),
      activeProjectId: s.activeConvId === convId ? projectId : s.activeProjectId,
      collapsedProjects: { ...s.collapsedProjects, [projectId]: false },
    }));
  },

  setSidebarRenameTarget: (sidebarRenameTarget) => set({ sidebarRenameTarget }),

  togglePinConversation: (convId) => {
    const cur = get().conversations.find((c) => c.id === convId);
    if (cur) void window.quietAgent?.updateConversation?.(convId, { pinned: !cur.pinned });
    set((s) => ({
      conversations: s.conversations.map((c) => (c.id === convId ? { ...c, pinned: !c.pinned } : c)),
    }));
  },

  archiveConversation: (convId) => {
    const curState = get();
    if (curState.runningConvId === convId) {
      void get().stopGeneration();
    }
    void window.quietAgent?.updateConversation?.(convId, { archived: true });
    let nextActiveToLoad: string | null = null;
    set((s) => {
      const next = s.conversations.map((c) => (c.id === convId ? { ...c, archived: true } : c));
      const nextActive =
        s.activeConvId === convId
          ? (next.find((c) => c.projectId === s.activeProjectId && !c.archived)?.id ?? null)
          : s.activeConvId;
      if (s.activeConvId === convId) {
        nextActiveToLoad = nextActive;
        const draftPatch = swapDraftState(s, nextActive, s.activeProjectId);
        return {
          conversations: next,
          activeConvId: nextActive,
          conversationFindOpen: false,
          activeEditingTurn: null,
          editingAttachments: [],
          editingQuotedReply: null,
          ...(nextActive === null ? scopeOpenArtifactsForConversation(s, null) : {}),
          draftsByConv: draftPatch.draftsByConv,
          draft: draftPatch.draft,
          attachments: draftPatch.attachments,
          quotedReply: draftPatch.quotedReply,
          contextUsage: draftPatch.contextUsage,
        };
      }
      return { conversations: next, activeConvId: nextActive };
    });
    if (nextActiveToLoad) {
      get().selectConversation(nextActiveToLoad);
    }
  },

  unarchiveConversation: (convId) => {
    get().unarchiveConversations([convId]);
  },

  unarchiveConversations: (convIds) => {
    const existingSet = new Set(
      get()
        .conversations.filter((c) => c.archived)
        .map((c) => c.id)
    );
    const targetIds = Array.from(new Set(convIds)).filter((id) => existingSet.has(id));
    if (targetIds.length === 0) return;
    for (const id of targetIds) {
      void window.quietAgent?.updateConversation?.(id, { archived: false });
    }
    const targetSet = new Set(targetIds);
    set((s) => ({
      conversations: s.conversations.map((c) => (targetSet.has(c.id) ? { ...c, archived: false } : c)),
    }));
  },

  deleteConversation: (convId) => {
    get().deleteConversations([convId]);
  },

  deleteConversations: (convIds) => {
    const uniqueIds = Array.from(new Set(convIds)).filter(Boolean);
    if (uniqueIds.length === 0) return;
    const idSet = new Set(uniqueIds);
    const curState = get();

    if (curState.runningConvId && idSet.has(curState.runningConvId)) {
      void get().stopGeneration();
    }
    for (const [rId, meta] of activeRunMeta.entries()) {
      if (idSet.has(meta.convId)) {
        markRunTerminated(rId);
      }
    }
    if (pendingStartRun && idSet.has(pendingStartRun.convId)) {
      pendingStartRun = null;
    }

    if (window.quietAgent?.deleteConversations) {
      void window.quietAgent.deleteConversations(uniqueIds);
    } else {
      for (const id of uniqueIds) {
        void window.quietAgent?.deleteConversation?.(id);
      }
    }
    removeRecentConvs(uniqueIds);

    const activeDeleted = Boolean(curState.activeConvId && idSet.has(curState.activeConvId));
    let nextActiveId: string | null = curState.activeConvId;

    set((s) => {
      const nextConvs = s.conversations.filter((c) => !idSet.has(c.id));
      const nextTurnsByConv = { ...s.turnsByConv };
      const nextSessionRules = { ...s.sessionAllowRulesByConv };
      const nextGeneratingTitles = { ...s.generatingTitleConvIds };
      const nextQueuedMessages = { ...s.queuedMessagesByConv };
      for (const id of uniqueIds) {
        delete nextTurnsByConv[id];
        delete nextSessionRules[id];
        delete nextGeneratingTitles[id];
        delete nextQueuedMessages[id];
      }

      const nextArtifacts: Record<string, ArtifactDoc> = {};
      const nextViewModes = { ...s.artifactViewModeById };
      const removedArtifactIds = new Set<string>();
      for (const [artId, art] of Object.entries(s.artifacts)) {
        if (art.conversationId && idSet.has(art.conversationId)) {
          removedArtifactIds.add(artId);
          delete nextViewModes[artId];
        } else {
          nextArtifacts[artId] = art;
        }
      }
      const nextOpenArtifacts = s.openArtifactIds.filter((id) => !removedArtifactIds.has(id));
      const nextActiveArtifactId =
        s.activeArtifactId && removedArtifactIds.has(s.activeArtifactId)
          ? (nextOpenArtifacts[0] ?? null)
          : s.activeArtifactId;
      const clearRenameTarget =
        s.sidebarRenameTarget?.kind === 'conv' && idSet.has(s.sidebarRenameTarget.id);

      nextActiveId = activeDeleted
        ? (nextConvs.find((c) => c.projectId === s.activeProjectId && !c.archived)?.id ?? null)
        : s.activeConvId;

      const draftPatch = swapDraftState(s, nextActiveId, s.activeProjectId, uniqueIds);
      const clearedRunning = Boolean(s.runningConvId && idSet.has(s.runningConvId));
      return {
        conversations: nextConvs,
        turnsByConv: nextTurnsByConv,
        sessionAllowRulesByConv: nextSessionRules,
        generatingTitleConvIds: nextGeneratingTitles,
        queuedMessagesByConv: nextQueuedMessages,
        draftsByConv: draftPatch.draftsByConv,
        draft: draftPatch.draft,
        attachments: draftPatch.attachments,
        quotedReply: draftPatch.quotedReply,
        artifacts: nextArtifacts,
        artifactViewModeById: nextViewModes,
        openArtifactIds: nextOpenArtifacts,
        activeArtifactId: nextActiveArtifactId,
        artifactPaneOpen: nextOpenArtifacts.length > 0 ? s.artifactPaneOpen : false,
        ...(activeDeleted
          ? {
              conversationFindOpen: false,
              activeEditingTurn: null,
              editingAttachments: [],
              editingQuotedReply: null,
            }
          : {}),
        ...(clearRenameTarget ? { sidebarRenameTarget: null } : {}),
        activeConvId: nextActiveId,
        runningId: clearedRunning ? null : s.runningId,
        runningConvId: clearedRunning ? null : s.runningConvId,
        loadingConvId: s.loadingConvId && idSet.has(s.loadingConvId) ? null : s.loadingConvId,
        pendingApprovalConvId:
          s.pendingApprovalConvId && idSet.has(s.pendingApprovalConvId)
            ? null
            : s.pendingApprovalConvId,
        pendingQuestionConvId:
          s.pendingQuestionConvId && idSet.has(s.pendingQuestionConvId)
            ? null
            : s.pendingQuestionConvId,
        ...(nextActiveId === null
          ? {
              contextUsage: {
                ...draftPatch.contextUsage,
                systemAndToolsTokens: 0,
                historyTokens: 0,
                cacheHitRatio: 0,
              },
            }
          : {
              contextUsage: draftPatch.contextUsage,
            }),
      };
    });

    if (activeDeleted && nextActiveId) {
      get().selectConversation(nextActiveId);
    }
  },

  selectModel: (modelId, effort) => {
    const s = get();
    const model = s.models.find((m) => m.id === modelId);
    if (!model) return;
    const savedEffort = s.settings.modelEfforts?.[model.id];
    const nextEffort =
      effort !== undefined ? effort : savedEffort !== undefined ? savedEffort : model.defaultEffort;
    const nextModelEfforts = {
      ...(s.settings.modelEfforts ?? {}),
      [model.id]: nextEffort,
    };

    set((prev) => ({
      settings: {
        ...prev.settings,
        activeModelId: model.id,
        activeThinkingEffort: nextEffort,
        modelEfforts: nextModelEfforts,
      },
      models: prev.models.map((m) => (m.id === model.id ? { ...m, defaultEffort: nextEffort } : m)),
      contextUsage: {
        ...prev.contextUsage,
        modelContextWindow: model.contextWindowTokens,
      },
    }));

    void window.quietAgent?.updateSettings?.({
      activeModelId: model.id,
      activeThinkingEffort: nextEffort,
      modelEfforts: nextModelEfforts,
    });
    void get().refreshContextUsage(s.activeConvId, model.id);
  },

  togglePinModel: (modelId) => {
    const s = get();
    const exists = s.settings.pinnedModelIds.includes(modelId);
    const pinnedModelIds = exists
      ? s.settings.pinnedModelIds.filter((id) => id !== modelId)
      : [...s.settings.pinnedModelIds, modelId];
    set((prev) => ({
      settings: { ...prev.settings, pinnedModelIds },
      models: prev.models.map((m) => (m.id === modelId ? { ...m, pinned: !exists } : m)),
    }));
    void window.quietAgent?.updateSettings?.({ pinnedModelIds });
  },

  setModelSideDrilledId: (id) => set({ modelSideDrilledId: id }),

  updateProviderDraft: (providerId, patch) =>
    set((s) => ({
      providers: s.providers.map((p) =>
        p.id === providerId
          ? {
              ...p,
              ...patch,
              hasStoredSecret: patch.apiKey ? true : p.hasStoredSecret,
            }
          : p
      ),
    })),

  saveProviderToDesktop: async (providerId, apiKey) => {
    const provider = get().providers.find((p) => p.id === providerId);
    if (!provider) return;
    if (window.quietAgent?.saveProviderConfig) {
      const saved = await window.quietAgent.saveProviderConfig({
        id: provider.id,
        name: provider.name,
        protocol: provider.protocol,
        authMode: provider.authMode,
        baseUrl: provider.baseUrl,
        enabled: provider.enabled,
        customHeaders: provider.customHeaders,
        isCustom: provider.isCustom,
        lastSyncedAt: provider.lastSyncedAt,
        lastLatencyMs: provider.lastLatencyMs,
        apiKey,
      });
      let changedPatch: Partial<UserSettings> | null = null;
      set((s) => {
        const nextProviders = s.providers.map((p) => (p.id === providerId ? saved : p));
        const rec = reconcileModelSelection(s.models, nextProviders, s.settings, providerId);
        if (rec.changedActiveModel) {
          changedPatch = {
            activeModelId: rec.nextSettings.activeModelId,
            activeThinkingEffort: rec.nextSettings.activeThinkingEffort,
          };
        }
        return {
          providers: nextProviders,
          models: rec.nextModels,
          settings: rec.nextSettings,
          contextUsage: rec.activeContextWindow
            ? { ...s.contextUsage, modelContextWindow: rec.activeContextWindow }
            : s.contextUsage,
        };
      });
      if (changedPatch) {
        void window.quietAgent.updateSettings?.(changedPatch);
      }
    } else if (apiKey) {
      get().updateProviderDraft(providerId, { apiKey });
    }
  },

  addCustomProvider: async ({ name, protocol, baseUrl, apiKey }) => {
    const id = `custom_${Date.now()}`;
    const trimmedKey = apiKey?.trim() || undefined;
    const draft: ProviderConfig = {
      id,
      name: name.trim() || '自定义供应商',
      protocol,
      authMode: 'api_key',
      baseUrl: baseUrl.trim(),
      enabled: true,
      hasStoredSecret: Boolean(trimmedKey),
      isCustom: true,
    };
    if (window.quietAgent?.saveProviderConfig) {
      const saved = await window.quietAgent.saveProviderConfig({ ...draft, apiKey: trimmedKey });
      set((s) => ({ providers: [...s.providers, saved] }));
      return saved;
    }
    set((s) => ({ providers: [...s.providers, draft] }));
    return draft;
  },

  deleteProvider: async (providerId) => {
    if (window.quietAgent?.deleteProvider) {
      await window.quietAgent.deleteProvider(providerId);
    }
    let changedPatch: Partial<UserSettings> | null = null;
    set((s) => {
      const nextProviders = s.providers.filter((p) => p.id !== providerId);
      const nextModels = s.models.filter((m) => m.providerId !== providerId);
      const rec = reconcileModelSelection(nextModels, nextProviders, s.settings);
      if (rec.changedActiveModel) {
        changedPatch = {
          activeModelId: rec.nextSettings.activeModelId,
          activeThinkingEffort: rec.nextSettings.activeThinkingEffort,
        };
      }
      return {
        providers: nextProviders,
        models: rec.nextModels,
        settings: rec.nextSettings,
        contextUsage: rec.activeContextWindow
          ? { ...s.contextUsage, modelContextWindow: rec.activeContextWindow }
          : s.contextUsage,
      };
    });
    if (changedPatch) {
      void window.quietAgent?.updateSettings?.(changedPatch);
    }
  },

  deleteProviderSecret: async (providerId) => {
    if (window.quietAgent?.deleteProviderSecret) {
      await window.quietAgent.deleteProviderSecret(providerId);
    }
    set((s) => ({
      providers: s.providers.map((p) => (p.id === providerId ? { ...p, hasStoredSecret: false } : p)),
    }));
  },

  testProviderConnection: async (providerId) => {
    if (window.quietAgent?.testProviderConnection) {
      return window.quietAgent.testProviderConnection(providerId);
    }
    return {
      ok: false,
      latencyMs: 0,
      message: '请在 Electron 桌面端（pnpm dev）测试真实连通性',
    };
  },

  syncProviderModels: async (providerId) => {
    if (!window.quietAgent?.syncProviderModels) {
      return {
        ok: false,
        latencyMs: 0,
        message: '请在 Electron 桌面端（pnpm dev）拉取云端模型',
      };
    }
    const res = await window.quietAgent.syncProviderModels(providerId);
    if (res.ok) {
      const providers = await window.quietAgent.listProviders?.();
      let changedPatch: Partial<UserSettings> | null = null;
      set((s) => {
        const nextProviders =
          providers && providers.length > 0 ? providers.filter((p) => p.protocol !== 'fixture') : s.providers;
        const rec = reconcileModelSelection(res.models, nextProviders, s.settings, providerId);
        if (rec.changedActiveModel) {
          changedPatch = {
            activeModelId: rec.nextSettings.activeModelId,
            activeThinkingEffort: rec.nextSettings.activeThinkingEffort,
          };
        }
        return {
          models: rec.nextModels,
          providers: nextProviders,
          settings: rec.nextSettings,
          contextUsage: rec.activeContextWindow
            ? { ...s.contextUsage, modelContextWindow: rec.activeContextWindow }
            : s.contextUsage,
        };
      });
      if (changedPatch) {
        void window.quietAgent.updateSettings?.(changedPatch);
      }
    }
    return { ok: res.ok, latencyMs: res.latencyMs, message: res.message };
  },

  setModelEnabled: async (providerId, modelId, enabled) => {
    let changedPatch: Partial<UserSettings> | null = null;
    set((s) => {
      const optimistic = s.models.map((m) =>
        m.providerId === providerId && m.id === modelId ? { ...m, enabled } : m
      );
      const rec = reconcileModelSelection(optimistic, s.providers, s.settings, providerId);
      if (rec.changedActiveModel) {
        changedPatch = {
          activeModelId: rec.nextSettings.activeModelId,
          activeThinkingEffort: rec.nextSettings.activeThinkingEffort,
        };
      }
      return {
        models: rec.nextModels,
        settings: rec.nextSettings,
        contextUsage: rec.activeContextWindow
          ? { ...s.contextUsage, modelContextWindow: rec.activeContextWindow }
          : s.contextUsage,
      };
    });
    if (window.quietAgent?.setModelEnabled) {
      const updated = await window.quietAgent.setModelEnabled(providerId, modelId, enabled);
      set((s) => {
        const rec = reconcileModelSelection(updated, s.providers, s.settings, providerId);
        if (rec.changedActiveModel) {
          changedPatch = {
            activeModelId: rec.nextSettings.activeModelId,
            activeThinkingEffort: rec.nextSettings.activeThinkingEffort,
          };
        }
        return {
          models: rec.nextModels,
          settings: rec.nextSettings,
          contextUsage: rec.activeContextWindow
            ? { ...s.contextUsage, modelContextWindow: rec.activeContextWindow }
            : s.contextUsage,
        };
      });
    }
    if (changedPatch) {
      void window.quietAgent?.updateSettings?.(changedPatch);
    }
  },

  addManualModel: async ({ providerId, modelId, displayName, reasoning = true, vision = false }) => {
    const provider = get().providers.find((p) => p.id === providerId);
    if (!provider || !modelId.trim()) return;
    const cleanId = modelId.trim();
    const entry: ModelDefinition = {
      id: cleanId,
      providerId,
      protocol: provider.protocol,
      displayName: displayName?.trim() || cleanId,
      contextWindowTokens: 128_000,
      contextLabel: '128K',
      defaultEffort: reasoning ? 'auto' : null,
      supportedEfforts: reasoning ? ['auto', 'none', 'low', 'medium', 'high'] : [],
      capabilitiesSummary: [vision ? '视觉' : null, reasoning ? '思考' : null, '工具']
        .filter(Boolean)
        .join(' · '),
      capabilities: {
        vision,
        tools: true,
        reasoning,
        promptCaching: true,
        thinkingStyle: !reasoning
          ? 'none'
          : provider.protocol === 'openai-responses'
            ? 'openai_reasoning_effort'
            : provider.protocol === 'anthropic-messages'
              ? 'anthropic_adaptive_effort'
              : provider.protocol === 'google-gemini'
                ? 'gemini_thinking_level'
                : 'deepseek_reasoning_content',
      },
      enabled: true,
      source: 'manual',
    };

    let changedPatch: Partial<UserSettings> | null = null;
    if (window.quietAgent?.addManualModel) {
      const updated = await window.quietAgent.addManualModel(entry);
      set((s) => {
        const { nextModels, nextSettings, activeContextWindow, changedActiveModel } =
          reconcileModelSelection(updated, s.providers, s.settings, providerId);
        if (changedActiveModel) {
          changedPatch = {
            activeModelId: nextSettings.activeModelId,
            activeThinkingEffort: nextSettings.activeThinkingEffort,
          };
        }
        return {
          models: nextModels,
          settings: nextSettings,
          ...(activeContextWindow
            ? { contextUsage: { ...s.contextUsage, modelContextWindow: activeContextWindow } }
            : {}),
        };
      });
    } else {
      set((s) => {
        const raw = [entry, ...s.models.filter((m) => !(m.providerId === providerId && m.id === cleanId))];
        const { nextModels, nextSettings, activeContextWindow } = reconcileModelSelection(
          raw,
          s.providers,
          s.settings,
          providerId
        );
        return {
          models: nextModels,
          settings: nextSettings,
          ...(activeContextWindow
            ? { contextUsage: { ...s.contextUsage, modelContextWindow: activeContextWindow } }
            : {}),
        };
      });
    }
    if (changedPatch) {
      void window.quietAgent?.updateSettings?.(changedPatch);
    }
  },

  removeModel: async (providerId, modelId) => {
    let changedPatch: Partial<UserSettings> | null = null;
    set((s) => {
      const raw = s.models.filter((m) => !(m.providerId === providerId && m.id === modelId));
      const { nextModels, nextSettings, activeContextWindow, changedActiveModel } =
        reconcileModelSelection(raw, s.providers, s.settings);
      if (changedActiveModel) {
        changedPatch = {
          activeModelId: nextSettings.activeModelId,
          activeThinkingEffort: nextSettings.activeThinkingEffort,
        };
      }
      return {
        models: nextModels,
        settings: nextSettings,
        ...(activeContextWindow
          ? { contextUsage: { ...s.contextUsage, modelContextWindow: activeContextWindow } }
          : {}),
      };
    });
    if (window.quietAgent?.removeModel) {
      const updated = await window.quietAgent.removeModel(providerId, modelId);
      set((s) => {
        const { nextModels, nextSettings, activeContextWindow, changedActiveModel } =
          reconcileModelSelection(updated, s.providers, s.settings);
        if (changedActiveModel) {
          changedPatch = {
            activeModelId: nextSettings.activeModelId,
            activeThinkingEffort: nextSettings.activeThinkingEffort,
          };
        }
        return {
          models: nextModels,
          settings: nextSettings,
          ...(activeContextWindow
            ? { contextUsage: { ...s.contextUsage, modelContextWindow: activeContextWindow } }
            : {}),
        };
      });
    }
    if (changedPatch) {
      void window.quietAgent?.updateSettings?.(changedPatch);
    }
  },

  applyModelsCatalogPayload: (payload) => {
    let changedPatch: Partial<UserSettings> | null = null;
    set((s) => {
      const rawModels = payload.models.length > 0 ? payload.models : s.models;
      const { nextModels, nextSettings, activeContextWindow, changedActiveModel } =
        reconcileModelSelection(rawModels, s.providers, s.settings);
      if (changedActiveModel) {
        changedPatch = {
          activeModelId: nextSettings.activeModelId,
          activeThinkingEffort: nextSettings.activeThinkingEffort,
        };
      }
      return {
        models: nextModels,
        modelsDevPresets: payload.presets.length > 0 ? payload.presets : s.modelsDevPresets,
        modelsDevFetchedAt: payload.fetchedAt ?? s.modelsDevFetchedAt,
        settings: nextSettings,
        ...(activeContextWindow
          ? { contextUsage: { ...s.contextUsage, modelContextWindow: activeContextWindow } }
          : {}),
      };
    });
    if (changedPatch) {
      void window.quietAgent?.updateSettings?.(changedPatch);
    }
  },

  refreshModelsDevCatalog: async () => {
    if (!window.quietAgent?.refreshModelsDevCatalog) {
      return { ok: false, message: '请在桌面端使用 models.dev 同步', providerCount: 0 };
    }
    const res = await window.quietAgent.refreshModelsDevCatalog();
    if (res.ok) {
      get().applyModelsCatalogPayload({
        fetchedAt: res.fetchedAt,
        models: res.models,
        presets: res.presets,
      });
    }
    return { ok: res.ok, message: res.message, providerCount: res.providerCount };
  },

  setWebSearchEnabled: (enabled) => {
    const state = get();
    const curWs = state.settings.webSearch ?? DEFAULT_WEB_SEARCH_SETTINGS;
    let nextActiveId = curWs.activeProviderId;
    if (enabled) {
      const current = state.searchProviders.find((p) => p.id === nextActiveId);
      if (!isSearchProviderReady(current)) {
        const firstReady = state.searchProviders.find((p) => isSearchProviderReady(p));
        if (firstReady) {
          nextActiveId = firstReady.id;
        }
      }
    }
    const nextWebSearch = {
      ...curWs,
      enabled,
      activeProviderId: nextActiveId,
    };
    set((s) => ({
      settings: {
        ...s.settings,
        webSearch: nextWebSearch,
      },
    }));
    void window.quietAgent?.updateSettings?.({ webSearch: nextWebSearch });
    void get().refreshContextUsage(get().activeConvId);
  },

  setActiveSearchProvider: (providerId) => {
    const curWs = get().settings.webSearch ?? DEFAULT_WEB_SEARCH_SETTINGS;
    const nextWebSearch = {
      ...curWs,
      activeProviderId: providerId,
    };
    set((s) => ({
      settings: {
        ...s.settings,
        webSearch: nextWebSearch,
      },
    }));
    void window.quietAgent?.updateSettings?.({ webSearch: nextWebSearch });
    void get().refreshContextUsage(get().activeConvId);
  },

  updateSearchCommonOptions: (patch) => {
    const curWs = get().settings.webSearch ?? DEFAULT_WEB_SEARCH_SETTINGS;
    const nextWebSearch = {
      ...curWs,
      commonOptions: {
        ...DEFAULT_SEARCH_COMMON_OPTIONS,
        ...curWs.commonOptions,
        ...patch,
      },
    };
    set((s) => ({
      settings: {
        ...s.settings,
        webSearch: nextWebSearch,
      },
    }));
    void window.quietAgent?.updateSettings?.({ webSearch: nextWebSearch });
    void get().refreshContextUsage(get().activeConvId);
  },

  updateSearchProviderDraft: (providerId, patch) =>
    set((s) => ({
      searchProviders: s.searchProviders.map((p) =>
        p.id === providerId
          ? {
              ...p,
              ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
              ...(patch.name !== undefined ? { name: patch.name } : {}),
              options: patch.options ? { ...p.options, ...patch.options } : p.options,
            }
          : p
      ),
    })),

  saveSearchProviderToDesktop: async (providerId, secrets) => {
    const target = get().searchProviders.find((p) => p.id === providerId);
    if (!target) return null;
    const payload = {
      id: target.id,
      type: target.type,
      name: target.name,
      enabled: target.enabled,
      requiresApiKey: target.requiresApiKey,
      supportsScrape: target.supportsScrape,
      options: target.options,
      lastTestedAt: target.lastTestedAt,
      lastLatencyMs: target.lastLatencyMs,
      apiKey: secrets?.apiKey,
      password: secrets?.password,
    };
    let saved: SearchProviderConfig;
    if (window.quietAgent?.saveSearchProvider) {
      saved = await window.quietAgent.saveSearchProvider(payload);
    } else {
      saved = {
        ...target,
        hasStoredSecret:
          !target.requiresApiKey || target.hasStoredSecret || Boolean(secrets?.apiKey?.trim()),
        hasStoredPassword:
          target.type === 'searxng'
            ? Boolean(target.hasStoredPassword || secrets?.password?.trim())
            : undefined,
      };
    }

    set((s) => {
      const nextList = s.searchProviders.map((p) => (p.id === providerId ? saved : p));
      const curWs = s.settings.webSearch ?? DEFAULT_WEB_SEARCH_SETTINGS;
      const curActive = nextList.find((p) => p.id === curWs.activeProviderId);
      const shouldAdoptActive = isSearchProviderReady(saved) && !isSearchProviderReady(curActive);
      const nextWebSearch = shouldAdoptActive
        ? { ...curWs, activeProviderId: saved.id }
        : curWs;
      if (shouldAdoptActive) {
        void window.quietAgent?.updateSettings?.({ webSearch: nextWebSearch });
      }
      return {
        searchProviders: nextList,
        settings: shouldAdoptActive ? { ...s.settings, webSearch: nextWebSearch } : s.settings,
      };
    });
    return saved;
  },

  deleteSearchProviderSecret: async (providerId) => {
    let updated: SearchProviderConfig | null = null;
    if (window.quietAgent?.deleteSearchProviderSecret) {
      updated = await window.quietAgent.deleteSearchProviderSecret(providerId);
    }
    set((s) => ({
      searchProviders: s.searchProviders.map((p) =>
        p.id === providerId
          ? updated ?? {
              ...p,
              hasStoredSecret: !p.requiresApiKey,
              hasStoredPassword: p.type === 'searxng' ? false : undefined,
            }
          : p
      ),
    }));
  },

  testSearchProvider: async (providerId, query) => {
    if (!window.quietAgent?.testSearchProvider) {
      return {
        ok: false,
        latencyMs: 0,
        message: '请在桌面端环境中测试联网搜索连通性',
      };
    }
    const res = await window.quietAgent.testSearchProvider(providerId, query);
    if (res.ok) {
      set((s) => ({
        searchProviders: s.searchProviders.map((p) =>
          p.id === providerId
            ? { ...p, lastTestedAt: new Date().toISOString(), lastLatencyMs: res.latencyMs }
            : p
        ),
      }));
    }
    return res;
  },

  refreshSkills: async (projectId) => {
    const targetProj = projectId ?? get().activeProjectId;
    if (!window.quietAgent?.listSkills) {
      return get().skills;
    }
    const [list, roots] = await Promise.all([
      window.quietAgent.listSkills(targetProj),
      window.quietAgent.listSkillScanRoots?.(targetProj),
    ]);
    set((s) => ({
      skills: list,
      skillScanRoots: Array.isArray(roots) ? roots : s.skillScanRoots,
    }));
    return list;
  },

  updateSkillsSettings: async (patch) => {
    const current = normalizeSkillsSettings(get().settings.skills);
    const next = normalizeSkillsSettings({
      ...current,
      ...patch,
      customScanDirs:
        patch.customScanDirs !== undefined ? patch.customScanDirs : current.customScanDirs,
    });
    set((s) => ({
      settings: {
        ...s.settings,
        skills: next,
      },
    }));
    if (window.quietAgent?.updateSettings) {
      await window.quietAgent.updateSettings({ skills: next });
      await get().refreshSkills();
    }
  },

  installSkill: async (input) => {
    if (!window.quietAgent?.installSkill) {
      return { ok: false, message: '请在桌面端环境中安装本地或远程 Skill' };
    }
    const res = await window.quietAgent.installSkill(input);
    if (res.ok) {
      await get().refreshSkills();
    }
    return res;
  },

  updateSkill: async (skillId) => {
    if (!window.quietAgent?.updateSkill) {
      return {
        skillId,
        slug: skillId,
        status: 'error',
        message: '请在桌面端环境中更新 Skill',
      };
    }
    const res = await window.quietAgent.updateSkill(skillId);
    if (res.status === 'updated') {
      await get().refreshSkills();
    }
    return res;
  },

  updateAllSkills: async () => {
    if (!window.quietAgent?.updateAllSkills) {
      return { results: [], updatedCount: 0, checkedCount: 0 };
    }
    const res = await window.quietAgent.updateAllSkills();
    await get().refreshSkills();
    return res;
  },

  setSkillConfig: async (skillId, patch) => {
    set((s) => ({
      skills: s.skills.map((sk) =>
        sk.id === skillId
          ? {
              ...sk,
              enabled: patch.enabled ?? sk.enabled,
              activationMode: patch.activationMode ?? sk.activationMode,
            }
          : sk
      ),
    }));
    if (window.quietAgent?.setSkillConfig) {
      await window.quietAgent.setSkillConfig(skillId, patch, get().activeProjectId);
      await get().refreshSkills();
    }
  },

  saveSkillMarkdown: async (skillId, rawMarkdown) => {
    if (!window.quietAgent?.saveSkillMarkdown) {
      return { ok: false, message: '请在桌面端环境中保存 Skill 文件' };
    }
    const res = await window.quietAgent.saveSkillMarkdown(skillId, rawMarkdown);
    if (res.ok) {
      await get().refreshSkills();
    }
    return res;
  },

  removeSkill: async (skillId) => {
    if (!window.quietAgent?.removeSkill) {
      return { ok: false, message: '请在桌面端环境中卸载 Skill' };
    }
    const res = await window.quietAgent.removeSkill(skillId);
    if (res.ok) {
      await get().refreshSkills();
    }
    return res;
  },

  pickSkillSource: async (mode) => {
    if (!window.quietAgent?.pickSkillSource) return null;
    return window.quietAgent.pickSkillSource(mode);
  },

  openSkillPath: async (targetPath) => {
    if (!window.quietAgent?.openSkillPath) {
      return { ok: false, error: '请在桌面端环境中打开目录' };
    }
    return window.quietAgent.openSkillPath(targetPath);
  },

  insertSkillIntoComposer: (slug) => {
    const current = get().draft.trimStart();
    const prefix = `/${slug} `;
    const nextDraft = current.startsWith(prefix) ? current : `${prefix}${current}`;
    set({ draft: nextDraft, settingsOpen: false });
  },

  refreshMcpServers: async () => {
    if (!window.quietAgent?.listMcpServers) return get().mcpServers;
    const list = await window.quietAgent.listMcpServers();
    set({ mcpServers: list });
    return list;
  },

  applyMcpSnapshots: (snapshots) => set({ mcpServers: snapshots }),

  saveMcpServer: async (input, options) => {
    if (!window.quietAgent?.saveMcpServer) {
      return { ok: false, message: '请在桌面端环境中保存 MCP 服务器配置' };
    }
    const res = await window.quietAgent.saveMcpServer(input, options);
    await get().refreshMcpServers();
    return res;
  },

  deleteMcpServer: async (serverId) => {
    if (!window.quietAgent?.deleteMcpServer) {
      return { ok: false, message: '请在桌面端环境中删除 MCP 服务器' };
    }
    const res = await window.quietAgent.deleteMcpServer(serverId);
    await get().refreshMcpServers();
    return res;
  },

  connectMcpServer: async (serverId) => {
    if (!window.quietAgent?.connectMcpServer) {
      return { ok: false, message: '请在桌面端环境中连接 MCP 服务器' };
    }
    const res = await window.quietAgent.connectMcpServer(serverId);
    await get().refreshMcpServers();
    return res;
  },

  disconnectMcpServer: async (serverId) => {
    if (!window.quietAgent?.disconnectMcpServer) {
      return { ok: false, message: '请在桌面端环境中断开 MCP 服务器' };
    }
    const res = await window.quietAgent.disconnectMcpServer(serverId);
    await get().refreshMcpServers();
    return res;
  },

  refreshMcpTools: async (serverId) => {
    if (!window.quietAgent?.refreshMcpTools) {
      return { ok: false, message: '请在桌面端环境中刷新 MCP 工具列表' };
    }
    const res = await window.quietAgent.refreshMcpTools(serverId);
    await get().refreshMcpServers();
    return res;
  },

  setMcpToolEnabled: async (serverId, toolName, enabled) => {
    set((s) => ({
      mcpServers: s.mcpServers.map((snap) => {
        if (snap.config.id !== serverId) return snap;
        const nextSet = new Set(snap.config.disabledTools);
        if (enabled) nextSet.delete(toolName);
        else nextSet.add(toolName);
        return {
          ...snap,
          config: { ...snap.config, disabledTools: Array.from(nextSet) },
        };
      }),
    }));
    if (window.quietAgent?.setMcpToolEnabled) {
      await window.quietAgent.setMcpToolEnabled(serverId, toolName, enabled);
    }
  },

  importMcpServersJson: async (rawJson) => {
    if (!window.quietAgent?.importMcpServersJson) {
      return {
        ok: false,
        importedCount: 0,
        message: '请在桌面端环境中导入 MCP JSON 配置',
        snapshots: get().mcpServers,
      };
    }
    const res = await window.quietAgent.importMcpServersJson(rawJson);
    if (Array.isArray(res.snapshots)) {
      set({ mcpServers: res.snapshots });
    }
    return res;
  },

  setDraft: (draft) => set({ draft }),

  addAttachment: (att) =>
    set((s) => {
      const attachments = [...s.attachments, att];
      const attachmentsTokens = attachments.reduce((sum, a) => sum + a.estimatedTokens, 0);
      return {
        attachments,
        contextUsage: { ...s.contextUsage, attachmentsTokens },
      };
    }),

  ingestAttachmentFiles: async (files) => {
    if (!files || files.length === 0) return 0;
    const cur = get();
    if (cur.activeEditingTurn && cur.activeEditingTurn.convId === cur.activeConvId) {
      return cur.ingestEditAttachmentFiles(files);
    }
    const list = Array.from(files);
    const activeModel = cur.models.find((m) => m.id === cur.settings.activeModelId);
    const preferVision = Boolean(activeModel?.capabilities.vision);
    let warnedNoVision = false;
    let warnedBinary = false;
    let warnedDocNote = false;
    let addedCount = 0;

    for (const file of list) {
      try {
        const { attachment: att, warning } = await readFileAsAttachment(file, { preferVision });
        get().addAttachment(att);
        addedCount += 1;
        if (warning && !warnedDocNote) {
          warnedDocNote = true;
          get().showToast(warning);
        } else if (att.kind === 'image' && activeModel && !activeModel.capabilities.vision && !warnedNoVision) {
          warnedNoVision = true;
          get().showToast(`当前模型「${activeModel.displayName}」未标注视觉能力，建议切换支持视觉的模型`);
        } else if (att.kind === 'binary' && !warnedBinary) {
          warnedBinary = true;
          get().showToast(`「${att.name}」为二进制文件，暂不支持直接提取正文`);
        }
      } catch (err) {
        if (err instanceof DocumentAttachmentError) {
          get().showToast(err.message);
        } else {
          get().showToast(`读取附件「${file.name || '未知文件'}」失败`);
        }
      }
    }

    return addedCount;
  },

  removeAttachment: (id) =>
    set((s) => {
      const attachments = s.attachments.filter((a) => a.id !== id);
      const attachmentsTokens = attachments.reduce((sum, a) => sum + a.estimatedTokens, 0);
      return {
        attachments,
        contextUsage: { ...s.contextUsage, attachmentsTokens },
      };
    }),

  beginEditingTurn: (convId, turn) =>
    set({
      activeEditingTurn: { convId, turnId: turn.id },
      editingAttachments: [...(turn.attachments ?? [])],
      editingQuotedReply: turn.quotedReply ?? null,
    }),

  cancelEditingTurn: () =>
    set({
      activeEditingTurn: null,
      editingAttachments: [],
      editingQuotedReply: null,
    }),

  setEditingQuotedReply: (editingQuotedReply) =>
    set((s) => ({
      editingQuotedReply,
      ...(editingQuotedReply ? { editingFocusNonce: s.editingFocusNonce + 1 } : {}),
    })),

  removeEditAttachment: (id) =>
    set((s) => ({
      editingAttachments: s.editingAttachments.filter((a) => a.id !== id),
    })),

  ingestEditAttachmentFiles: async (files) => {
    if (!files || files.length === 0) return 0;
    const list = Array.from(files);
    const state = get();
    const editingTarget = state.activeEditingTurn;
    if (!editingTarget) return 0;

    const activeModel = state.models.find((m) => m.id === state.settings.activeModelId);
    const preferVision = Boolean(activeModel?.capabilities.vision);
    let warnedNoVision = false;
    let warnedBinary = false;
    let warnedDocNote = false;
    let addedCount = 0;

    for (const file of list) {
      try {
        const { attachment: att, warning } = await readFileAsAttachment(file, { preferVision });
        if (
          !get().activeEditingTurn ||
          get().activeEditingTurn?.turnId !== editingTarget.turnId ||
          get().activeEditingTurn?.convId !== editingTarget.convId
        ) {
          break;
        }
        set((s) => ({
          editingAttachments: [...s.editingAttachments, att],
          editingFocusNonce: s.editingFocusNonce + 1,
        }));
        addedCount += 1;
        if (warning && !warnedDocNote) {
          warnedDocNote = true;
          get().showToast(warning);
        } else if (att.kind === 'image' && activeModel && !activeModel.capabilities.vision && !warnedNoVision) {
          warnedNoVision = true;
          get().showToast(`当前模型「${activeModel.displayName}」未标注视觉能力，建议切换支持视觉的模型`);
        } else if (att.kind === 'binary' && !warnedBinary) {
          warnedBinary = true;
          get().showToast(`「${att.name}」为二进制文件，暂不支持直接提取正文`);
        }
      } catch (err) {
        if (err instanceof DocumentAttachmentError) {
          get().showToast(err.message);
        } else {
          get().showToast(`读取附件「${file.name || '未知文件'}」失败`);
        }
      }
    }

    return addedCount;
  },

  refreshContextUsage: async (convId, modelId) => {
    const s = get();
    const targetConvId = convId !== undefined ? convId : s.activeConvId;
    const targetModelId = modelId ?? s.settings.activeModelId;
    if (!targetConvId) {
      const model = s.models.find((m) => m.id === targetModelId);
      set((prev) => ({
        contextUsage: {
          ...prev.contextUsage,
          modelContextWindow: model?.contextWindowTokens ?? prev.contextUsage.modelContextWindow,
          systemAndToolsTokens: 0,
          historyTokens: 0,
          cacheHitRatio: 0,
        },
      }));
      return;
    }
    if (!window.quietAgent?.getContextUsage) return;
    try {
      const usage = await window.quietAgent.getContextUsage(targetConvId, targetModelId);
      if (get().activeConvId !== targetConvId) return;
      set((prev) => ({
        contextUsage: {
          ...usage,
          attachmentsTokens: prev.contextUsage.attachmentsTokens,
        },
      }));
    } catch {
      // Ignore transient IPC error
    }
  },

  compactContext: async () => {
    const s = get();
    if (!s.activeConvId) {
      return { status: 'limit', message: '当前尚无对话历史可压缩' };
    }
    if (s.runningId) {
      return { status: 'error', message: '模型正在输出中，请等待本轮结束后再压缩' };
    }

    if (window.quietAgent?.compactContext) {
      const targetConvId = s.activeConvId;
      const res = await window.quietAgent.compactContext(targetConvId);
      set((prev) => {
        const exists = prev.conversations.some((c) => c.id === targetConvId);
        if (!exists) return prev;
        return {
          ...(prev.activeConvId === targetConvId
            ? {
                contextUsage: {
                  ...res.usage,
                  attachmentsTokens: prev.contextUsage.attachmentsTokens,
                },
              }
            : {}),
          ...(res.status === 'ok' && res.items
            ? {
                turnsByConv: {
                  ...prev.turnsByConv,
                  [targetConvId]: conversationItemsToTurns(res.items),
                },
              }
            : {}),
        };
      });
      return { status: res.status, message: res.message };
    }

    // Browser preview fallback (no Electron IPC)
    await new Promise((r) => setTimeout(r, 450));
    if (s.contextUsage.historyTokens <= 1_000) {
      return { status: 'limit', message: '当前上下文已处于精简状态' };
    }
    set((prev) => ({
      contextUsage: {
        ...prev.contextUsage,
        historyTokens: Math.max(800, Math.round(prev.contextUsage.historyTokens * 0.42)),
      },
    }));
    return { status: 'ok' };
  },

  resolveTurnApproval: (convId, turnId, approvalId, resolutionInput) => {
    const resolution: ApprovalResolution =
      typeof resolutionInput === 'string' ? { decision: resolutionInput } : resolutionInput;
    const turn = (get().turnsByConv[convId] ?? []).find((t) => t.id === turnId);
    const approval = (turn?.approvals ?? []).find((a) => a.id === approvalId);
    if (approval?.runId && window.quietAgent?.resolveApproval) {
      void window.quietAgent.resolveApproval(approval.runId, approval.id, resolution);
    }
    set((s) => {
      const nextTurns = (s.turnsByConv[convId] ?? []).map((t) =>
        t.id === turnId
          ? {
              ...t,
              approvals: (t.approvals ?? []).map((a) =>
                a.id === approvalId
                  ? {
                      ...a,
                      phase: 'resolved' as const,
                      decision: resolution.decision,
                      resolutionSource: 'user' as const,
                      feedback: resolution.feedback?.trim() || undefined,
                      bypassSandbox: resolution.bypassSandbox,
                    }
                  : a
              ),
            }
          : t
      );
      const stillPending = nextTurns.some((t) =>
        (t.approvals ?? []).some((a) => a.phase === 'pending')
      );
      return {
        turnsByConv: {
          ...s.turnsByConv,
          [convId]: nextTurns,
        },
        pendingApprovalConvId:
          s.pendingApprovalConvId === convId && !stillPending ? null : s.pendingApprovalConvId,
      };
    });
  },

  resolveTurnQuestion: (convId, turnId, questionId, resolution) => {
    const turn = (get().turnsByConv[convId] ?? []).find((t) => t.id === turnId);
    const question = (turn?.questions ?? []).find((q) => q.id === questionId);
    if (question?.runId && window.quietAgent?.resolveQuestion) {
      void window.quietAgent.resolveQuestion(question.runId, question.id, resolution);
    }
    set((s) => {
      const nextTurns = (s.turnsByConv[convId] ?? []).map((t) =>
        t.id === turnId
          ? {
              ...t,
              questions: (t.questions ?? []).map((q) =>
                q.id === questionId
                  ? {
                      ...q,
                      phase: 'resolved' as const,
                      resolution,
                    }
                  : q
              ),
            }
          : t
      );
      const stillPending = nextTurns.some((t) =>
        (t.questions ?? []).some((q) => q.phase === 'pending')
      );
      return {
        turnsByConv: {
          ...s.turnsByConv,
          [convId]: nextTurns,
        },
        pendingQuestionConvId:
          s.pendingQuestionConvId === convId && !stillPending ? null : s.pendingQuestionConvId,
      };
    });
  },

  toggleTurnTrace: (convId, turnId, blockId) =>
    set((s) => ({
      turnsByConv: {
        ...s.turnsByConv,
        [convId]: (s.turnsByConv[convId] ?? []).map((t) => {
          if (t.id !== turnId) return t;
          if (blockId && t.blocks) {
            return {
              ...t,
              blocks: t.blocks.map((b) =>
                b.kind === 'trace' && b.id === blockId
                  ? { ...b, open: !b.open, userToggled: true }
                  : b
              ),
            };
          }
          return { ...t, traceOpen: !t.traceOpen };
        }),
      },
    })),

  applyBackgroundTasks: (backgroundTasks) => set({ backgroundTasks }),

  stopBackgroundTask: async (taskId) => {
    const res = await window.quietAgent?.stopBackgroundTask?.(taskId);
    if (res && !res.ok && res.error) {
      get().showToast(res.error);
    }
  },

  removeBackgroundTask: async (taskId) => {
    const removed = await window.quietAgent?.removeBackgroundTask?.(taskId);
    if (removed) {
      set((s) => ({
        backgroundTasks: s.backgroundTasks.filter((t) => t.taskId !== taskId),
      }));
    }
  },

  openArtifact: (artifactId, options) =>
    set((s) => {
      if (!s.artifacts[artifactId]) return s;
      const openArtifactIds = s.openArtifactIds.includes(artifactId)
        ? s.openArtifactIds
        : [...s.openArtifactIds, artifactId];
      return {
        openArtifactIds,
        activeArtifactId: artifactId,
        artifactPaneOpen: true,
        ...(options?.viewMode
          ? {
              artifactViewModeById: {
                ...s.artifactViewModeById,
                [artifactId]: options.viewMode,
              },
            }
          : {}),
      };
    }),

  openLocalFilePreview: async (href, label) => {
    const parsed = parseLocalFileHref(href);
    if (!parsed) {
      get().requestOpenExternalLink(href, label);
      return;
    }

    const state = get();
    const convId = state.activeConvId ?? 'scratch';
    const normalizePathForMatch = (p: string) =>
      p.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    const targetNorm = normalizePathForMatch(parsed.filePath);

    const existingArtifact = Object.values(state.artifacts).find((art) => {
      if (!art.filePath) return false;
      const artNorm = normalizePathForMatch(art.filePath);
      return (
        artNorm === targetNorm ||
        artNorm.endsWith(`/${targetNorm}`) ||
        targetNorm.endsWith(`/${artNorm}`)
      );
    });

    if (window.quietAgent?.readLocalFilePreview) {
      const targetProjectId =
        state.conversations.find((c) => c.id === state.activeConvId)?.projectId ??
        state.activeProjectId;
      const res = await window.quietAgent.readLocalFilePreview({
        projectId: targetProjectId,
        filePath: parsed.filePath,
      });
      if (res.ok && res.content !== undefined) {
        const stableId =
          existingArtifact?.id ??
          `local_${normalizePathForMatch(res.resolvedPath ?? parsed.filePath).replace(/[^a-z0-9]+/g, '_').slice(-64)}`;
        const baseDisplayPath = res.displayPath ?? parsed.filePath;
        const displayPathWithLine = parsed.lineLabel
          ? `${baseDisplayPath} · ${parsed.lineLabel}`
          : baseDisplayPath;
        const nextDoc: ArtifactDoc = {
          id: stableId,
          conversationId: existingArtifact?.conversationId ?? convId,
          title: res.title ?? existingArtifact?.title ?? parsed.filePath.split(/[\\/]/).pop() ?? '本地文件',
          kind: res.kind ?? 'code',
          language: res.language ?? 'text',
          filePath: displayPathWithLine,
          content: res.content,
          ...(existingArtifact?.diff ? { diff: existingArtifact.diff } : {}),
          ...(existingArtifact?.changeType ? { changeType: existingArtifact.changeType } : {}),
          ...(existingArtifact?.addedLines !== undefined ? { addedLines: existingArtifact.addedLines } : {}),
          ...(existingArtifact?.removedLines !== undefined ? { removedLines: existingArtifact.removedLines } : {}),
          ...(existingArtifact ? {} : { ephemeral: true }),
          updatedAt: new Date().toISOString(),
        };
        set((s) => ({
          artifacts: { ...s.artifacts, [stableId]: nextDoc },
        }));
        get().openArtifact(stableId);
        return;
      }

      if (existingArtifact) {
        get().openArtifact(existingArtifact.id);
        return;
      }
      if (res.unsupportedPreview && window.quietAgent?.openLocalFile) {
        await get().openLocalFileWithSystem(res.resolvedPath ?? parsed.filePath, {
          revealInFolder: true,
        });
        return;
      }
      get().showToast(res.error ?? '无法在侧边栏预览该本地文件');
      return;
    }

    if (existingArtifact) {
      get().openArtifact(existingArtifact.id);
      return;
    }
    get().showToast('当前预览模式不支持读取本地文件系统');
  },

  openLocalFileWithSystem: async (filePath, options) => {
    const cleanPath = filePath.replace(/\s*·\s*L\d+(?:-L\d+)?$/i, '').trim();
    if (!cleanPath) return false;
    if (!window.quietAgent?.openLocalFile) {
      get().showToast('当前运行模式不支持使用系统默认方式打开本地文件');
      return false;
    }
    const state = get();
    const targetProjectId =
      state.conversations.find((c) => c.id === state.activeConvId)?.projectId ??
      state.activeProjectId;
    const res = await window.quietAgent.openLocalFile({
      projectId: targetProjectId,
      filePath: cleanPath,
      revealInFolder: options?.revealInFolder,
    });
    const fileName = cleanPath.split(/[\\/]/).pop() || cleanPath;
    if (res.ok) {
      get().showToast(
        res.action === 'revealed'
          ? `已在文件管理器中定位 ${fileName}`
          : `已使用系统默认方式打开 ${fileName}`
      );
      return true;
    }
    get().showToast(res.error ?? '无法使用系统默认方式打开该文件');
    return false;
  },

  setArtifactViewMode: (artifactId, mode) =>
    set((s) => ({
      artifactViewModeById: {
        ...s.artifactViewModeById,
        [artifactId]: mode,
      },
    })),

  closeArtifact: (artifactId) =>
    set((s) => {
      const idx = s.openArtifactIds.indexOf(artifactId);
      if (idx === -1) return s;
      const nextIds = s.openArtifactIds.filter((id) => id !== artifactId);
      const nextViewModes = { ...s.artifactViewModeById };
      delete nextViewModes[artifactId];
      let nextArtifacts = s.artifacts;
      if (isEphemeralArtifact(artifactId, s.artifacts[artifactId])) {
        nextArtifacts = { ...s.artifacts };
        delete nextArtifacts[artifactId];
      }
      if (nextIds.length === 0) {
        return {
          openArtifactIds: [],
          activeArtifactId: null,
          artifactPaneOpen: false,
          artifactViewModeById: nextViewModes,
          artifacts: nextArtifacts,
        };
      }
      const nextActive =
        s.activeArtifactId === artifactId ? (nextIds[Math.min(idx, nextIds.length - 1)] ?? null) : s.activeArtifactId;
      return {
        openArtifactIds: nextIds,
        activeArtifactId: nextActive,
        artifactViewModeById: nextViewModes,
        artifacts: nextArtifacts,
      };
    }),

  toggleArtifactPane: (force) =>
    set((s) => ({
      artifactPaneOpen: force !== undefined ? force : !s.artifactPaneOpen,
    })),

  setArtifactPaneWidth: (artifactPaneWidthPx) => set({ artifactPaneWidthPx }),

  setActivePopover: (activePopover) =>
    set({
      activePopover,
      modelSideDrilledId: activePopover === 'model' ? get().modelSideDrilledId : null,
    }),

  openSettings: (tab = 'appearance') => set({ settingsOpen: true, settingsTab: tab, activePopover: null }),
  closeSettings: () => set({ settingsOpen: false }),
  setSettingsTab: (settingsTab) => set({ settingsTab }),
  setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen, activePopover: null }),
  setConversationFindOpen: (conversationFindOpen) => set({ conversationFindOpen }),
  openConversationFind: () =>
    set((s) => ({
      conversationFindOpen: true,
      conversationFindFocusTick: s.conversationFindFocusTick + 1,
      activePopover: null,
      contextMenu: { ...s.contextMenu, open: false },
    })),

  openContextMenu: (x, y, convId, label, projectId = null) => {
    clearCapturedContextTarget();
    const clampedX = Math.min(x, window.innerWidth - 236);
    const clampedY = Math.min(y, window.innerHeight - 310);
    set({
      activePopover: null,
      contextMenu: {
        open: true,
        kind: 'sidebar',
        x: Math.max(8, clampedX),
        y: Math.max(8, clampedY),
        convId,
        projectId,
        label,
      },
    });
  },

  openAppContextMenu: (payload) => {
    const clampedX = Math.min(payload.x, window.innerWidth - 220);
    const clampedY = Math.min(payload.y, window.innerHeight - 280);
    set({
      activePopover: null,
      contextMenu: {
        ...payload,
        open: true,
        x: Math.max(8, clampedX),
        y: Math.max(8, clampedY),
        convId: null,
        projectId: null,
        label: '',
      },
    });
  },

  closeContextMenu: () => {
    clearCapturedContextTarget();
    set((s) => (s.contextMenu.open ? { contextMenu: { ...s.contextMenu, open: false } } : s));
  },

  closeAllOverlays: () => {
    clearCapturedContextTarget();
    set((s) => ({
      activePopover: null,
      modelSideDrilledId: null,
      contextMenu: { ...s.contextMenu, open: false },
    }));
  },

  showToast: (msg) => {
    if (toastTimer) clearTimeout(toastTimer);
    set((s) => ({ toastMessage: msg, toastId: s.toastId + 1 }));
    toastTimer = setTimeout(() => {
      toastTimer = null;
      set({ toastMessage: null });
    }, 2200);
  },
  dismissToast: () => {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    set({ toastMessage: null });
  },

  handleRunEvent: (ev) => {
    if (terminatedRunIds.has(ev.runId)) return;

    let meta = activeRunMeta.get(ev.runId);
    if (!meta && pendingStartRun) {
      const evConvId = 'conversationId' in ev ? ev.conversationId : undefined;
      if (!evConvId || evConvId === pendingStartRun.convId) {
        meta = { convId: pendingStartRun.convId, turnId: pendingStartRun.tempTurnId };
        activeRunMeta.set(ev.runId, meta);
      }
    }
    if (
      !meta &&
      (ev.type === 'run.cancelled' || ev.type === 'run.error' || ev.type === 'run.completed')
    ) {
      const curState = get();
      const fallbackConvId =
        ('conversationId' in ev && ev.conversationId) || curState.runningConvId || curState.activeConvId;
      if (fallbackConvId) {
        const list = curState.turnsByConv[fallbackConvId] ?? [];
        const streamingTurn = [...list].reverse().find((t) => t.status === 'streaming');
        if (streamingTurn) {
          meta = { convId: fallbackConvId, turnId: streamingTurn.id };
        }
      }
      if (!meta) {
        markRunTerminated(ev.runId);
        set((s) => ({
          runningId: s.runningId === ev.runId ? null : s.runningId,
          runningConvId: s.runningId === ev.runId ? null : s.runningConvId,
          pendingApprovalConvId:
            fallbackConvId && s.pendingApprovalConvId === fallbackConvId
              ? null
              : s.pendingApprovalConvId,
          pendingQuestionConvId:
            fallbackConvId && s.pendingQuestionConvId === fallbackConvId
              ? null
              : s.pendingQuestionConvId,
        }));
        return;
      }
    }
    if (!meta) return;

    const { convId, turnId } = meta;

    const patchTurn = (updater: (t: ChatTurn) => ChatTurn) => {
      set((s) => {
        const list = s.turnsByConv[convId];
        if (!list) return s;
        return {
          turnsByConv: {
            ...s.turnsByConv,
            [convId]: list.map((t) => (t.id === turnId ? updater(t) : t)),
          },
        };
      });
    };

    switch (ev.type) {
      case 'item.added':
        if (ev.item.type === 'tool_call') {
          pendingToolArgsByCallId.set(ev.item.callId, {
            runId: ev.runId,
            argsJson: ev.item.argumentsJson ?? '',
          });
        }
        break;
      case 'tool_call.arguments_delta': {
        const prev = pendingToolArgsByCallId.get(ev.callId);
        pendingToolArgsByCallId.set(ev.callId, {
          runId: ev.runId,
          argsJson: (prev?.argsJson ?? '') + ev.delta,
        });
        break;
      }
      case 'reasoning.delta':
        patchTurn((t) => {
          const prevBlocks = t.blocks ?? [];
          const existingStep = findTraceStepInBlocks(prevBlocks, ev.itemId);
          let nextBlocks: TurnBlock[];
          let nextActiveStepId = t.activeTraceStepId;
          if (existingStep) {
            nextBlocks = updateTraceStepInBlocks(prevBlocks, ev.itemId, (st) => ({
              ...st,
              detail: (st.detail ?? '') + ev.delta,
            }));
            if (!existingStep.detail && ev.delta.length > 0 && !nextActiveStepId) {
              nextActiveStepId = ev.itemId;
            }
          } else {
            const ensured = ensureOpenTraceGroup(prevBlocks, ev.itemId, {
              open: false,
              running: true,
              summary: '正在思考…',
              inheritFocus: t.currentFocus,
            });
            const grp = ensured.blocks[ensured.groupIndex] as TraceGroupBlock;
            const newStep: TraceStepItem = {
              id: ev.itemId,
              kind: 'reasoning',
              label: '思考过程',
              detail: ev.delta,
              status: 'running',
            };
            const nextGrpSteps = [...grp.steps, newStep];
            const effectiveFocus = grp.focus ?? t.currentFocus;
            const nextOpen = grp.userToggled
              ? grp.open
              : countRealTraceSteps(nextGrpSteps) <= AUTO_COLLAPSE_TRACE_STEP_LIMIT;
            ensured.blocks[ensured.groupIndex] = {
              ...grp,
              focus: effectiveFocus,
              open: nextOpen,
              running: true,
              summary: deriveSmartWorkDirection(nextGrpSteps, effectiveFocus) ?? '正在思考…',
              steps: nextGrpSteps,
            };
            nextBlocks = ensured.blocks;
            if (ev.delta.length > 0) {
              nextActiveStepId = ev.itemId;
            }
          }

          const prevSteps = t.traceSteps ?? [];
          const existingIdx = prevSteps.findIndex((st) => st.id === ev.itemId);
          let steps: typeof prevSteps;
          if (existingIdx >= 0) {
            const existing = prevSteps[existingIdx]!;
            steps = prevSteps.slice();
            steps[existingIdx] = {
              ...existing,
              detail: (existing.detail ?? '') + ev.delta,
            };
          } else {
            steps = [
              ...prevSteps,
              {
                id: ev.itemId,
                kind: 'reasoning',
                label: '思考过程',
                detail: ev.delta,
                status: 'running',
              },
            ];
          }
          return {
            ...t,
            traceRunning: true,
            traceOpen: false,
            traceSummary: deriveSmartWorkDirection(steps, t.currentFocus) ?? '正在思考…',
            traceSteps: steps,
            blocks: nextBlocks,
            activeTraceStepId: nextActiveStepId,
          };
        });
        break;
      case 'reasoning.completed':
        patchTurn((t) => ({
          ...t,
          traceSteps: (t.traceSteps ?? []).map((st) =>
            st.id === ev.itemId
              ? {
                  ...st,
                  kind: 'reasoning',
                  status: 'done',
                  durationMs: ev.durationMs,
                  durationLabel: formatCompactDuration(ev.durationMs),
                }
              : st
          ),
          blocks: updateTraceStepInBlocks(t.blocks ?? [], ev.itemId, (st) => ({
            ...st,
            kind: 'reasoning',
            status: 'done',
            durationMs: ev.durationMs,
            durationLabel: formatCompactDuration(ev.durationMs),
          })),
        }));
        break;
      case 'approval.evaluating':
        patchTurn((t) => {
          const list = t.approvals ? [...t.approvals] : [];
          const existingIdx = list.findIndex((a) => a.callId === ev.callId);
          const entry: ApprovalItemState = {
            id: `eval_${ev.callId}`,
            callId: ev.callId,
            runId: ev.runId,
            toolName: ev.toolName,
            riskLevel: 'command_sensitive',
            command: ev.commandOrTarget,
            phase: 'evaluating',
            evaluatingModelName: ev.modelName,
          };
          if (existingIdx >= 0) list[existingIdx] = entry;
          else list.push(entry);
          const evalSummary = `决策模型 (${ev.modelName}) 正在评估风险…`;
          const nextBlocks = upsertApprovalBlock(t.blocks ?? [], ev.callId).map((b) =>
            b.kind === 'trace' && b.running && b.steps.length === 0
              ? { ...b, summary: evalSummary }
              : b
          );
          return {
            ...t,
            traceRunning: true,
            traceSummary: evalSummary,
            approvals: list,
            blocks: nextBlocks,
          };
        });
        break;
      case 'approval.required':
        set({ pendingApprovalConvId: convId });
        patchTurn((t) => {
          const list = t.approvals ? [...t.approvals] : [];
          const existingIdx = list.findIndex((a) => a.callId === ev.approval.callId);
          const entry: ApprovalItemState = {
            id: ev.approval.approvalId,
            callId: ev.approval.callId,
            runId: ev.runId,
            toolName: ev.approval.toolName,
            riskLevel: ev.approval.riskLevel,
            command: ev.approval.commandOrTarget,
            reason: ev.approval.reason,
            args: ev.approval.args,
            workspaceRoot: ev.approval.workspaceRoot,
            suggestedRulePattern: ev.approval.suggestedRulePattern,
            riskFlags: ev.approval.riskFlags,
            sandboxPlanned: ev.approval.sandboxPlanned,
            sandboxBackend: ev.approval.sandboxBackend,
            sandboxNetworkAllowed: ev.approval.sandboxNetworkAllowed,
            canBypassSandbox: ev.approval.canBypassSandbox,
            bypassSandboxRequested: ev.approval.bypassSandboxRequested,
            bypassSandboxReason: ev.approval.bypassSandboxReason,
            decisionModel: ev.approval.decisionModel,
            phase: 'pending',
          };
          if (existingIdx >= 0) list[existingIdx] = entry;
          else list.push(entry);
          const waitSummary = ev.approval.bypassSandboxRequested
            ? '等待审批：申请沙盒外运行'
            : `等待审批：${ev.approval.toolName}`;
          const nextBlocks = upsertApprovalBlock(t.blocks ?? [], ev.approval.callId).map((b) =>
            b.kind === 'trace' && b.running && b.steps.length === 0
              ? { ...b, summary: waitSummary }
              : b
          );
          return {
            ...t,
            traceRunning: true,
            traceSummary: waitSummary,
            approvals: list,
            blocks: nextBlocks,
          };
        });
        break;
      case 'approval.resolved':
        patchTurn((t) => ({
          ...t,
          approvals: (t.approvals ?? []).map((a) =>
            a.id === ev.approvalId
              ? {
                  ...a,
                  phase: 'resolved',
                  decision: ev.decision,
                  resolutionSource: 'user',
                  feedback: ev.feedback ?? a.feedback,
                  bypassSandbox: ev.bypassSandbox ?? a.bypassSandbox,
                }
              : a
          ),
        }));
        set((s) => {
          const stillPending = (s.turnsByConv[convId] ?? []).some((t) =>
            (t.approvals ?? []).some((a) => a.phase === 'pending')
          );
          const nextRules =
            ev.ruleAdded && !s.settings.approvalRules.some((r) => r.id === ev.ruleAdded!.id)
              ? [ev.ruleAdded, ...s.settings.approvalRules]
              : s.settings.approvalRules;
          return {
            pendingApprovalConvId:
              s.pendingApprovalConvId === convId && !stillPending ? null : s.pendingApprovalConvId,
            settings:
              nextRules !== s.settings.approvalRules
                ? { ...s.settings, approvalRules: nextRules }
                : s.settings,
          };
        });
        if (ev.decision === 'allow_session' || ev.decision === 'allow_always') {
          void get().refreshSessionAllowRules(convId);
        }
        break;
      case 'approval.auto_resolved':
        patchTurn((t) => {
          const list = t.approvals ? [...t.approvals] : [];
          const existingIdx = list.findIndex((a) => a.callId === ev.callId);
          const existing = existingIdx >= 0 ? list[existingIdx] : undefined;
          const entry: ApprovalItemState = {
            ...existing,
            id: existing?.id ?? `auto_${ev.callId}`,
            callId: ev.callId,
            runId: ev.runId,
            toolName: ev.toolName,
            riskLevel: ev.riskLevel,
            command: ev.commandOrTarget,
            reason: ev.reason,
            sandboxPlanned: ev.sandboxPlanned,
            sandboxBackend: ev.sandboxBackend,
            decisionModel: ev.decisionModel ?? existing?.decisionModel,
            phase: 'auto_approved',
            decision: 'auto_approved',
            resolutionSource: ev.source,
          };
          if (existingIdx >= 0) list[existingIdx] = entry;
          else list.push(entry);
          return {
            ...t,
            approvals: list,
            blocks: upsertApprovalBlock(t.blocks ?? [], ev.callId),
          };
        });
        set((s) => {
          const stillPending = (s.turnsByConv[convId] ?? []).some((t) =>
            (t.approvals ?? []).some((a) => a.phase === 'pending')
          );
          return {
            pendingApprovalConvId:
              s.pendingApprovalConvId === convId && !stillPending ? null : s.pendingApprovalConvId,
          };
        });
        break;
      case 'question.required':
        set({ pendingQuestionConvId: convId });
        patchTurn((t) => {
          const list = t.questions ? [...t.questions] : [];
          const existingIdx = list.findIndex((q) => q.callId === ev.question.callId);
          const entry: QuestionItemState = {
            id: ev.question.questionId,
            callId: ev.question.callId,
            runId: ev.runId,
            spec: ev.question.spec,
            phase: 'pending',
          };
          if (existingIdx >= 0) list[existingIdx] = entry;
          else list.push(entry);
          return {
            ...t,
            traceRunning: true,
            traceSummary: ev.question.spec.title
              ? `等待回答：${ev.question.spec.title}`
              : '等待您的回答…',
            questions: list,
            blocks: upsertQuestionBlock(t.blocks ?? [], ev.question.callId),
          };
        });
        break;
      case 'question.resolved':
        patchTurn((t) => ({
          ...t,
          questions: (t.questions ?? []).map((q) =>
            q.id === ev.questionId
              ? {
                  ...q,
                  phase: 'resolved',
                  resolution: ev.resolution,
                }
              : q
          ),
        }));
        set((s) => {
          const stillPending = (s.turnsByConv[convId] ?? []).some((t) =>
            (t.questions ?? []).some((q) => q.phase === 'pending')
          );
          return {
            pendingQuestionConvId:
              s.pendingQuestionConvId === convId && !stillPending ? null : s.pendingQuestionConvId,
          };
        });
        break;
      case 'turn.focus_updated':
        patchTurn((t) => {
          const steps = t.traceSteps ? [...t.traceSteps] : [];
          const existingIdx = steps.findIndex((st) => st.id === ev.callId);
          const focusStep = {
            id: ev.callId,
            kind: 'focus' as const,
            toolName: 'update_focus',
            label: ev.focus,
            status: 'done' as const,
          };
          const nextSteps =
            existingIdx >= 0
              ? steps.map((st, idx) => (idx === existingIdx ? focusStep : st))
              : [...steps, focusStep];

          const isStreaming = t.status === 'streaming';
          const ensured = ensureOpenTraceGroup(t.blocks ?? [], ev.callId, {
            open: false,
            running: isStreaming,
          });
          const grp = ensured.blocks[ensured.groupIndex] as TraceGroupBlock;
          const grpExistingIdx = grp.steps.findIndex((st) => st.id === ev.callId);
          const nextGrpSteps =
            grpExistingIdx >= 0
              ? grp.steps.map((st, idx) => (idx === grpExistingIdx ? focusStep : st))
              : [...grp.steps, focusStep];
          const isLive = grp.running || isStreaming;
          ensured.blocks[ensured.groupIndex] = {
            ...grp,
            focus: ev.focus,
            running: isLive,
            steps: nextGrpSteps,
            summary: isLive ? ev.focus : grp.summary,
          };

          return {
            ...t,
            currentFocus: ev.focus,
            traceSteps: nextSteps,
            traceRunning: isStreaming ? true : t.traceRunning,
            traceSummary: isStreaming ? ev.focus : t.traceSummary,
            blocks: ensured.blocks,
          };
        });
        break;
      case 'turn.todos_updated':
        patchTurn((t) => ({
          ...t,
          todoList: ev.todoList,
          blocks: ensureTodoBlock(t.blocks ?? [], turnId),
        }));
        break;
      case 'tool_call.started': {
        if (ev.toolName === 'update_focus' || ev.toolName === 'update_todos') {
          break;
        }
        const runningHeadline =
          ev.toolName === 'ask_user_question'
            ? '等待您的回答…'
            : ev.toolName === 'render_chart'
              ? '正在绘制交互图表…'
              : ev.toolName === 'render_widget'
                ? '正在生成交互微件…'
                : ev.toolName === 'run_command'
                  ? '正在运行命令…'
                  : ev.toolName === 'list_background_tasks'
                    ? '正在查看后台任务列表…'
                    : ev.toolName === 'check_background_task'
                      ? '正在查看后台任务输出…'
                      : ev.toolName === 'stop_background_task'
                        ? '正在停止后台任务…'
                        : ev.toolName === 'read_file'
                          ? '正在读取文件…'
                          : ev.toolName === 'edit_file'
                            ? '正在编辑文件…'
                            : ev.toolName === 'write_file'
                              ? '正在写入文件…'
                              : ev.toolName === 'list_dir'
                                ? '正在查看目录…'
                                : ev.toolName === 'grep_search'
                                  ? '正在检索工作区…'
                                  : ev.toolName === 'search_web'
                                    ? '正在联网搜索…'
                                    : ev.toolName === 'scrape_web'
                                      ? '正在抓取网页…'
                                      : ev.toolName === 'read_attachment_pages'
                                        ? '正在阅读文档页面…'
                                        : ev.toolName === 'search_attachment_document'
                                          ? '正在检索文档内容…'
                                          : ev.summaryLabel;
        const rawArgs = pendingToolArgsByCallId.get(ev.callId)?.argsJson ?? '';
        const parsedArgs = parsePendingArgsSafe(rawArgs);
        const inputPreview = formatToolInputPreview(ev.toolName, parsedArgs);
        patchTurn((t) => {
          const cleanedTarget =
            ev.toolName === 'run_command'
              ? ev.fullCommand
              : ev.summaryLabel.replace(/^正在执行\s+/, '').trim();
          const newStep: TraceStepItem = {
            id: ev.callId,
            kind: 'tool',
            toolName: ev.toolName,
            targetLabel: cleanedTarget || undefined,
            label: ev.summaryLabel,
            fullCommand: ev.fullCommand,
            inputPreview,
            status: 'running',
            sandboxed: ev.sandboxed,
            sandboxBackend: ev.sandboxBackend,
            parallelGroupId: ev.parallelGroupId,
            parallelBatchSize: ev.parallelBatchSize,
            backgroundTaskId: ev.backgroundTaskId,
          };
          const nextSteps = [...(t.traceSteps ?? []), newStep];

          const ensured = ensureOpenTraceGroup(t.blocks ?? [], ev.callId, {
            open: false,
            running: true,
            inheritFocus: t.currentFocus,
          });
          const grp = ensured.blocks[ensured.groupIndex] as TraceGroupBlock;
          const existingGrpIdx = grp.steps.findIndex((st) => st.id === ev.callId);
          const nextGrpSteps =
            existingGrpIdx >= 0
              ? grp.steps.map((st, idx) => (idx === existingGrpIdx ? newStep : st))
              : [...grp.steps, newStep];
          const effectiveFocus = grp.focus ?? t.currentFocus;
          const nextOpen = grp.userToggled
            ? grp.open
            : countRealTraceSteps(nextGrpSteps) <= AUTO_COLLAPSE_TRACE_STEP_LIMIT;
          ensured.blocks[ensured.groupIndex] = {
            ...grp,
            focus: effectiveFocus,
            open: nextOpen,
            running: true,
            steps: nextGrpSteps,
            summary: deriveSmartWorkDirection(nextGrpSteps, effectiveFocus) ?? runningHeadline,
          };

          return {
            ...t,
            traceRunning: true,
            traceOpen: false,
            traceSummary:
              deriveSmartWorkDirection(nextSteps, t.currentFocus) ?? runningHeadline,
            traceSteps: nextSteps,
            blocks: ensured.blocks,
            activeTraceStepId: ev.callId,
          };
        });
        break;
      }
      case 'tool_call.completed':
        pendingToolArgsByCallId.delete(ev.callId);
        patchTurn((t) => {
          const prevBlocks = t.blocks ?? [];
          const isSilentMetaTool =
            ev.artifactId === undefined &&
            ev.fileChange === undefined &&
            !findTraceStepInBlocks(prevBlocks, ev.callId) &&
            (t.traceSteps?.every((st) => st.id !== ev.callId) ?? true);
          if (isSilentMetaTool) {
            return t;
          }
          const applyCompleted = (st: TraceStepItem): TraceStepItem => ({
            ...st,
            kind: 'tool',
            label: ev.summaryLabel ?? st.label.replace(/^正在执行\s*/, '已执行 '),
            status: 'done',
            detail: ev.outputPreview,
            durationMs: ev.durationMs,
            durationLabel: formatCompactDuration(ev.durationMs),
            sandboxed: ev.sandboxed ?? st.sandboxed,
            sandboxBackend: ev.sandboxBackend ?? st.sandboxBackend,
            parallelGroupId: ev.parallelGroupId ?? st.parallelGroupId,
            parallelBatchSize: ev.parallelBatchSize ?? st.parallelBatchSize,
            backgroundTaskId: ev.backgroundTaskId ?? st.backgroundTaskId,
            filePills: ev.artifactId
              ? [{ label: get().artifacts[ev.artifactId]?.title ?? ev.artifactId, artifactId: ev.artifactId }]
              : st.filePills,
          });
          const nextSteps = (t.traceSteps ?? []).map((st) =>
            st.id === ev.callId ? applyCompleted(st) : st
          );
          const nextBlocks = updateTraceStepInBlocks(prevBlocks, ev.callId, applyCompleted);
          const nextFileChanges = ev.fileChange
            ? upsertTurnFileChange(t.fileChanges, ev.fileChange, ev.diffPreview)
            : t.fileChanges;
          return {
            ...t,
            traceSteps: nextSteps,
            blocks: nextBlocks,
            fileChanges: nextFileChanges,
            traceSummary: t.traceRunning
              ? deriveSmartWorkDirection(nextSteps, t.currentFocus) ?? t.traceSummary
              : t.traceSummary,
          };
        });
        break;
      case 'tool_call.failed':
        pendingToolArgsByCallId.delete(ev.callId);
        patchTurn((t) => {
          const steps = t.traceSteps ? [...t.traceSteps] : [];
          const hasStep = steps.some((st) => st.id === ev.callId);
          const dur = formatCompactDuration(ev.durationMs);
          const applyFailed = (st: TraceStepItem): TraceStepItem => ({
            ...st,
            kind: 'tool',
            label: ev.summaryLabel ?? st.label.replace(/^正在执行\s*/, '执行失败 '),
            status: 'error',
            detail: ev.errorMessage,
            durationMs: ev.durationMs ?? st.durationMs,
            durationLabel: dur ?? st.durationLabel,
          });
          const newFailedStep: TraceStepItem = {
            id: ev.callId,
            kind: 'tool',
            label: ev.summaryLabel ?? '工具调用未执行',
            status: 'error',
            detail: ev.errorMessage,
            durationMs: ev.durationMs,
            durationLabel: dur,
          };
          const nextSteps = hasStep
            ? steps.map((st) => (st.id === ev.callId ? applyFailed(st) : st))
            : [...steps, newFailedStep];

          const prevBlocks = t.blocks ?? [];
          let nextBlocks: TurnBlock[];
          let nextActiveStepId = t.activeTraceStepId;
          if (findTraceStepInBlocks(prevBlocks, ev.callId)) {
            nextBlocks = updateTraceStepInBlocks(prevBlocks, ev.callId, applyFailed);
          } else {
            const ensured = ensureOpenTraceGroup(prevBlocks, ev.callId, {
              open: false,
              running: true,
              inheritFocus: t.currentFocus,
            });
            const grp = ensured.blocks[ensured.groupIndex] as TraceGroupBlock;
            const nextGrpSteps = [...grp.steps, newFailedStep];
            const effectiveFocus = grp.focus ?? t.currentFocus;
            const nextOpen = grp.userToggled
              ? grp.open
              : countRealTraceSteps(nextGrpSteps) <= AUTO_COLLAPSE_TRACE_STEP_LIMIT;
            ensured.blocks[ensured.groupIndex] = {
              ...grp,
              focus: effectiveFocus,
              open: nextOpen,
              running: true,
              steps: nextGrpSteps,
              summary: deriveSmartWorkDirection(nextGrpSteps, effectiveFocus) ?? grp.summary,
            };
            nextBlocks = ensured.blocks;
            nextActiveStepId = ev.callId;
          }

          return {
            ...t,
            traceSteps: nextSteps,
            blocks: nextBlocks,
            activeTraceStepId: nextActiveStepId,
            traceSummary: t.traceRunning
              ? deriveSmartWorkDirection(nextSteps, t.currentFocus) ?? t.traceSummary
              : t.traceSummary,
          };
        });
        break;
      case 'artifact.upserted': {
        const allowAutoOpen =
          ev.autoOpen === true ||
          (ev.autoOpen !== false &&
            Boolean(get().settings.autoOpenArtifactPane) &&
            ev.artifact.kind !== 'chart' &&
            ev.artifact.kind !== 'widget');
        set((s) => {
          const openArtifactIds = allowAutoOpen
            ? s.openArtifactIds.includes(ev.artifact.id)
              ? s.openArtifactIds
              : [...s.openArtifactIds, ev.artifact.id]
            : s.openArtifactIds;
          return {
            artifacts: { ...s.artifacts, [ev.artifact.id]: ev.artifact },
            openArtifactIds,
            ...(allowAutoOpen
              ? {
                  activeArtifactId: ev.artifact.id,
                  artifactPaneOpen: true,
                }
              : {}),
          };
        });
        if (ev.artifact.kind === 'chart' || ev.artifact.kind === 'widget') {
          try {
            const parsed = JSON.parse(ev.artifact.content) as ChartSpec | WidgetSpec;
            const surfaceKind = ev.artifact.kind;
            patchTurn((t) => {
              const hasProse = (t.streamChunks ?? []).join('').trim().length > 0;
              const existing = t.interactiveSurfaces ?? [];
              const idx = existing.findIndex((item) => item.id === ev.artifact.id);
              const nextItem: InteractiveSurfaceState = {
                id: ev.artifact.id,
                callId: ev.callId ?? (idx >= 0 ? existing[idx]!.callId : ev.artifact.id),
                kind: surfaceKind,
                placement: idx >= 0 ? existing[idx]!.placement : hasProse ? 'after_prose' : 'before_prose',
                ...(surfaceKind === 'chart'
                  ? { chartSpec: parsed as ChartSpec }
                  : { widgetSpec: parsed as WidgetSpec }),
              };
              const nextSurfaces =
                idx >= 0
                  ? existing.map((item, i) => (i === idx ? nextItem : item))
                  : [...existing, nextItem];
              return {
                ...t,
                interactiveSurfaces: nextSurfaces,
                blocks: upsertSurfaceBlock(t.blocks ?? [], ev.artifact.id),
              };
            });
          } catch {
            // Ignore malformed interactive artifact JSON
          }
        }
        break;
      }
      case 'text.delta':
        patchTurn((t) => {
          const prevBlocks = t.blocks ?? [];
          const endsWithProse =
            prevBlocks.length > 0 && prevBlocks[prevBlocks.length - 1]!.kind === 'prose';
          if (!endsWithProse && ev.delta.trim().length === 0) {
            return t;
          }
          const prevText = t.streamChunks && t.streamChunks.length > 0 ? t.streamChunks.join('') : '';
          let sep = '';
          if (t.lastTextItemId && t.lastTextItemId !== ev.itemId && prevText.length > 0) {
            const endsTwo = prevText.endsWith('\n\n');
            const endsOne = !endsTwo && prevText.endsWith('\n');
            const startsTwo = ev.delta.startsWith('\n\n');
            const startsOne = !startsTwo && ev.delta.startsWith('\n');
            sep =
              endsTwo || startsTwo
                ? ''
                : endsOne && startsOne
                  ? ''
                  : endsOne || startsOne
                    ? '\n'
                    : '\n\n';
          }
          const nextText = prevText + sep + ev.delta;
          const steps = t.traceSteps ?? [];
          return {
            ...t,
            // Auto-collapse active thinking timeline once prose starts appearing
            traceRunning: false,
            traceOpen: false,
            traceSummary: t.traceRunning ? summarizeTraceSteps(steps) : t.traceSummary,
            blocks: appendProseToBlocks(prevBlocks, ev.itemId, ev.delta),
            activeTraceStepId: undefined,
            streamChunks: [nextText],
            lastTextItemId: ev.itemId,
          };
        });
        break;
      case 'usage.updated':
        if (get().activeConvId === convId) {
          set((s) => ({
            contextUsage: {
              ...ev.usage,
              attachmentsTokens: s.contextUsage.attachmentsTokens,
            },
          }));
        }
        break;
      case 'context.compacted':
        set((s) => {
          const nextUsage =
            s.activeConvId === convId
              ? {
                  ...ev.usage,
                  attachmentsTokens: s.contextUsage.attachmentsTokens,
                }
              : s.contextUsage;
          if (!ev.items || ev.items.length === 0) {
            return { contextUsage: nextUsage };
          }
          const existingTurns = s.turnsByConv[convId] ?? [];
          const liveTurn = existingTurns.find((t) => t.id === turnId);
          const rebuilt = conversationItemsToTurns(ev.items);
          const mergedTurns =
            liveTurn && rebuilt.length > 0 && rebuilt[rebuilt.length - 1]?.id === turnId
              ? [
                  ...rebuilt.slice(0, -1),
                  {
                    ...liveTurn,
                    compactionsBefore:
                      rebuilt[rebuilt.length - 1]?.compactionsBefore ?? liveTurn.compactionsBefore,
                  },
                ]
              : rebuilt;
          return {
            contextUsage: nextUsage,
            turnsByConv: {
              ...s.turnsByConv,
              [convId]: mergedTurns,
            },
          };
        });
        break;
      case 'run.completed':
        markRunTerminated(ev.runId);
        patchTurn((t) => {
          let finalizedBlocks = finalizeRunningTraceGroups(t.blocks ?? [], {
            collapse: true,
            dropEmpty: true,
          });
          if (ev.finishReason === 'tool_limit') {
            const lastTraceIdx = [...finalizedBlocks].reverse().findIndex((b) => b.kind === 'trace');
            if (lastTraceIdx >= 0) {
              const realIdx = finalizedBlocks.length - 1 - lastTraceIdx;
              const grp = finalizedBlocks[realIdx] as TraceGroupBlock;
              finalizedBlocks = finalizedBlocks.slice();
              finalizedBlocks[realIdx] = {
                ...grp,
                summary: `${grp.summary ?? '已完成思考'} · 已达单轮工具上限`,
              };
            }
          }
          return {
            ...t,
            status: 'completed',
            finishReason: ev.finishReason,
            traceRunning: false,
            traceOpen: false,
            activeTraceStepId: undefined,
            blocks: finalizedBlocks,
            traceSummary:
              ev.finishReason === 'tool_limit'
                ? `${t.traceSummary ?? '已完成思考'} · 已达单轮工具上限`
                : t.traceSummary,
          };
        });
        set((s) => ({
          runningId: s.runningId === ev.runId ? null : s.runningId,
          runningConvId: s.runningId === ev.runId ? null : s.runningConvId,
          pendingApprovalConvId:
            s.pendingApprovalConvId === convId ? null : s.pendingApprovalConvId,
          pendingQuestionConvId:
            s.pendingQuestionConvId === convId ? null : s.pendingQuestionConvId,
        }));
        {
          const queued = get().queuedMessagesByConv[convId];
          if (queued && queued.length > 0 && !get().runningId) {
            const [nextItem, ...rest] = queued;
            set((s) => {
              const nextMap = { ...s.queuedMessagesByConv };
              if (rest.length > 0) {
                nextMap[convId] = rest;
              } else {
                delete nextMap[convId];
              }
              return { queuedMessagesByConv: nextMap };
            });
            setTimeout(() => {
              const cur = useAppStore.getState();
              const targetConv = cur.conversations.find((c) => c.id === convId);
              if (!targetConv || targetConv.archived) {
                return;
              }
              if (cur.runningId || isStartingRun) {
                // Restore item if another run started in the tiny gap
                useAppStore.setState((s) => ({
                  queuedMessagesByConv: {
                    ...s.queuedMessagesByConv,
                    [convId]: [nextItem!, ...(s.queuedMessagesByConv[convId] ?? [])],
                  },
                }));
                return;
              }
              void cur.sendMessage(nextItem!.text, nextItem!.attachments, {
                targetConvId: convId,
                quotedReply: nextItem!.quotedReply ?? null,
              });
            }, 40);
          }
        }
        break;
      case 'run.cancelled':
        markRunTerminated(ev.runId);
        patchTurn((t) => finalizeInterruptedTurn(t, 'cancelled'));
        set((s) => ({
          runningId: s.runningId === ev.runId || s.runningConvId === convId ? null : s.runningId,
          runningConvId:
            s.runningId === ev.runId || s.runningConvId === convId ? null : s.runningConvId,
          pendingApprovalConvId:
            s.pendingApprovalConvId === convId ? null : s.pendingApprovalConvId,
          pendingQuestionConvId:
            s.pendingQuestionConvId === convId ? null : s.pendingQuestionConvId,
        }));
        break;
      case 'run.retrying':
        patchTurn((t) => {
          const retryMsg = `${ev.reason}，正在自动重试（${ev.attempt}/${ev.maxAttempts}）…`;
          const prevBlocks = t.blocks ?? [];
          let nextBlocks = prevBlocks;
          const lastTraceIdx = [...prevBlocks].reverse().findIndex((b) => b.kind === 'trace');
          if (lastTraceIdx >= 0) {
            const realIdx = prevBlocks.length - 1 - lastTraceIdx;
            const grp = prevBlocks[realIdx] as TraceGroupBlock;
            if (grp.running) {
              nextBlocks = prevBlocks.slice();
              nextBlocks[realIdx] = {
                ...grp,
                summary: retryMsg,
              };
            }
          }
          return {
            ...t,
            traceSummary: retryMsg,
            blocks: nextBlocks,
          };
        });
        break;
      case 'run.error':
        markRunTerminated(ev.runId);
        patchTurn((t) => finalizeInterruptedTurn(t, 'error', ev.message));
        set((s) => ({
          runningId: s.runningId === ev.runId || s.runningConvId === convId ? null : s.runningId,
          runningConvId:
            s.runningId === ev.runId || s.runningConvId === convId ? null : s.runningConvId,
          pendingApprovalConvId:
            s.pendingApprovalConvId === convId ? null : s.pendingApprovalConvId,
          pendingQuestionConvId:
            s.pendingQuestionConvId === convId ? null : s.pendingQuestionConvId,
        }));
        break;
      default:
        break;
    }
  },

  setQuotedReply: (quotedReply, options) => {
    const s = get();
    if (quotedReply && s.activeEditingTurn && s.activeEditingTurn.convId === s.activeConvId) {
      const turns = s.activeConvId ? (s.turnsByConv[s.activeConvId] ?? []) : [];
      const editIdx = turns.findIndex((t) => t.id === s.activeEditingTurn!.turnId);
      const quoteIdx = turns.findIndex((t) => t.id === quotedReply.turnId);
      if (editIdx !== -1 && quoteIdx !== -1 && quoteIdx < editIdx) {
        set((prev) => ({
          editingQuotedReply: quotedReply,
          editingFocusNonce: prev.editingFocusNonce + 1,
        }));
        return;
      }
      s.showToast('编辑消息时只能引用该条消息之前的回答');
      return;
    }
    set((prev) => ({
      quotedReply,
      ...(quotedReply && options?.focusComposer !== false
        ? { composerFocusNonce: prev.composerFocusNonce + 1 }
        : {}),
    }));
  },

  clearQuotedReply: () => set({ quotedReply: null }),

  requestEditTurn: (pendingEditTurnId) => set({ pendingEditTurnId }),

  sendMessage: async (overridePrompt, overrideAttachments, options) => {
    const s = get();
    const usingOverride = overridePrompt !== undefined || overrideAttachments !== undefined;
    const pendingAttachments = overrideAttachments ? [...overrideAttachments] : [...s.attachments];
    const pendingQuotedReply =
      options?.quotedReply !== undefined
        ? options.quotedReply
        : usingOverride
          ? null
          : s.quotedReply;
    const rawPrompt = (overridePrompt ?? s.draft).trim();
    if ((!rawPrompt && pendingAttachments.length === 0) || s.runningId || isStartingRun) return;
    isStartingRun = true;

    const prevDraftKey = getDraftKey(s.activeConvId, s.activeProjectId);
    const prompt = rawPrompt;
    const effectiveTitleSeed =
      prompt ||
      (pendingAttachments.length === 1
        ? `附件：${pendingAttachments[0]!.name}`
        : `附件（${pendingAttachments.length} 项）`);

    let convId = options?.targetConvId ?? s.activeConvId;
    let newlyCreatedConv: Conversation | null = null;
    try {
      if (!convId) {
        const title = effectiveTitleSeed.slice(0, 18) + (effectiveTitleSeed.length > 18 ? '…' : '');
        if (window.quietAgent?.createConversation) {
          const created = await window.quietAgent.createConversation({
            projectId: s.activeProjectId,
            title,
            titleSource: 'placeholder',
          });
          convId = created.id;
          newlyCreatedConv = created;
        } else {
          convId = `conv_${Date.now()}`;
          const now = new Date().toISOString();
          newlyCreatedConv = {
            id: convId,
            projectId: s.activeProjectId,
            title,
            titleSource: 'placeholder',
            pinned: false,
            archived: false,
            modelId: s.settings.activeModelId,
            thinkingEffort: s.settings.activeThinkingEffort,
            createdAt: now,
            updatedAt: now,
          };
        }
      }

      const shouldAutoUnarchive = Boolean(
        !newlyCreatedConv &&
          convId &&
          s.conversations.find((c) => c.id === convId)?.archived
      );
      if (shouldAutoUnarchive && convId) {
        void window.quietAgent?.updateConversation?.(convId, { archived: false });
      }

      const tempTurnId = `turn_${Date.now()}`;
      const newTurn: ChatTurn = {
        id: tempTurnId,
        clientKey: tempTurnId,
        justSentAt: Date.now(),
        userText: prompt,
        attachments: pendingAttachments.length > 0 ? pendingAttachments : undefined,
        quotedReply: pendingQuotedReply ?? undefined,
        timestamp: '刚刚',
        traceRunning: true,
        traceOpen: false,
        traceSummary: '正在分析请求…',
        traceSteps: [],
        blocks: [
          {
            kind: 'trace',
            id: `tg_init_${tempTurnId}`,
            summary: '正在分析请求…',
            running: true,
            open: false,
            steps: [],
          },
        ],
        streamChunks: [],
        waterfall: s.settings.outputMode === 'waterfall',
        status: 'streaming',
      };

      touchRecentConv(convId!);
      set((prev) => {
        const userSwitchedDuringCreate =
          Boolean(newlyCreatedConv) && prev.activeConvId !== s.activeConvId;
        const shouldSwitchActive =
          (!options?.targetConvId || prev.activeConvId === convId) && !userSwitchedDuringCreate;
        const nextTurns = {
          ...prev.turnsByConv,
          [convId!]: [...(prev.turnsByConv[convId!] ?? []), newTurn],
        };
        const pruned = pruneRendererConversationCache({
          ...prev,
          activeConvId: shouldSwitchActive ? convId : prev.activeConvId,
          turnsByConv: nextTurns,
        });
        const nextDrafts = { ...prev.draftsByConv };
        const shouldClearActiveDraft = !usingOverride && !userSwitchedDuringCreate;
        if (!usingOverride) {
          delete nextDrafts[prevDraftKey];
          if (convId) delete nextDrafts[convId];
        }
        return {
          ...(shouldClearActiveDraft
            ? {
                draft: '',
                attachments: [],
                quotedReply: null,
                draftsByConv: nextDrafts,
                contextUsage: {
                  ...prev.contextUsage,
                  attachmentsTokens: 0,
                },
              }
            : usingOverride
              ? {}
              : { draftsByConv: nextDrafts }),
          ...(shouldSwitchActive ? { activeConvId: convId, loadingConvId: null } : {}),
          ...(shouldAutoUnarchive && prev.sidebarFilter === 'archived'
            ? { sidebarFilter: 'all' as const }
            : {}),
          turnsByConv: pruned.turnsByConv,
          artifacts: pruned.artifacts,
          artifactViewModeById: pruned.artifactViewModeById,
          sessionAllowRulesByConv: pruned.sessionAllowRulesByConv,
          conversations: newlyCreatedConv
            ? [newlyCreatedConv, ...prev.conversations]
            : prev.conversations.map((c) =>
                c.id === convId
                  ? {
                      ...c,
                      ...(shouldAutoUnarchive ? { archived: false } : {}),
                      updatedAt: new Date().toISOString(),
                    }
                  : c
              ),
        };
      });

      await launchTurnRun(
        convId,
        tempTurnId,
        prompt,
        pendingAttachments,
        true,
        pendingQuotedReply ?? undefined
      );
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : '发送消息失败');
    } finally {
      isStartingRun = false;
      if (pendingStartRun) pendingStartRun = null;
    }
  },

  enqueueMessage: (convId) => {
    const s = get();
    const text = s.draft.trim();
    const attachments = [...s.attachments];
    const quotedReply = s.quotedReply;
    if (!text && attachments.length === 0) return;
    const item: QueuedMessage = {
      id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      text,
      attachments,
      quotedReply,
      createdAt: Date.now(),
    };
    const prevDraftKey = getDraftKey(s.activeConvId, s.activeProjectId);
    set((prev) => {
      const nextDrafts = { ...prev.draftsByConv };
      delete nextDrafts[prevDraftKey];
      delete nextDrafts[convId];
      return {
        draft: '',
        attachments: [],
        quotedReply: null,
        draftsByConv: nextDrafts,
        contextUsage: { ...prev.contextUsage, attachmentsTokens: 0 },
        queuedMessagesByConv: {
          ...prev.queuedMessagesByConv,
          [convId]: [...(prev.queuedMessagesByConv[convId] ?? []), item],
        },
      };
    });
  },

  removeQueuedMessage: (convId, queueId) => {
    set((prev) => {
      const cur = prev.queuedMessagesByConv[convId];
      if (!cur) return prev;
      const filtered = cur.filter((q) => q.id !== queueId);
      const nextMap = { ...prev.queuedMessagesByConv };
      if (filtered.length > 0) {
        nextMap[convId] = filtered;
      } else {
        delete nextMap[convId];
      }
      return { queuedMessagesByConv: nextMap };
    });
  },

  editQueuedMessage: (convId, queueId) => {
    const s = get();
    const cur = s.queuedMessagesByConv[convId];
    if (!cur) return;
    const target = cur.find((q) => q.id === queueId);
    if (!target) return;
    const filtered = cur.filter((q) => q.id !== queueId);
    set((prev) => {
      const nextMap = { ...prev.queuedMessagesByConv };
      if (filtered.length > 0) {
        nextMap[convId] = filtered;
      } else {
        delete nextMap[convId];
      }
      if (prev.activeConvId === convId) {
        const mergedText = prev.draft.trim()
          ? target.text
            ? `${target.text}\n${prev.draft}`
            : prev.draft
          : target.text;
        const existingAttIds = new Set(prev.attachments.map((a) => a.id));
        const mergedAttachments = [
          ...prev.attachments,
          ...target.attachments.filter((a) => !existingAttIds.has(a.id)),
        ];
        const attachmentsTokens = mergedAttachments.reduce((sum, a) => sum + a.estimatedTokens, 0);
        return {
          queuedMessagesByConv: nextMap,
          draft: mergedText,
          attachments: mergedAttachments,
          quotedReply: target.quotedReply ?? prev.quotedReply,
          contextUsage: { ...prev.contextUsage, attachmentsTokens },
        };
      }
      const prevSnap = prev.draftsByConv[convId] ?? { text: '', attachments: [], quotedReply: null };
      const mergedText = prevSnap.text.trim()
        ? target.text
          ? `${target.text}\n${prevSnap.text}`
          : prevSnap.text
        : target.text;
      const existingAttIds = new Set(prevSnap.attachments.map((a) => a.id));
      const mergedAttachments = [
        ...prevSnap.attachments,
        ...target.attachments.filter((a) => !existingAttIds.has(a.id)),
      ];
      return {
        queuedMessagesByConv: nextMap,
        draftsByConv: {
          ...prev.draftsByConv,
          [convId]: {
            text: mergedText,
            attachments: mergedAttachments,
            quotedReply: target.quotedReply ?? prevSnap.quotedReply ?? null,
          },
        },
      };
    });
  },

  interruptAndSend: async (overridePrompt, overrideAttachments, options) => {
    const s = get();
    const usingOverride = overridePrompt !== undefined || overrideAttachments !== undefined;
    const capturedConvId = options?.targetConvId ?? s.activeConvId;
    const capturedText = (overridePrompt ?? s.draft).trim();
    const capturedAttachments = overrideAttachments ? [...overrideAttachments] : [...s.attachments];
    const capturedQuotedReply =
      options?.quotedReply !== undefined
        ? options.quotedReply
        : usingOverride
          ? null
          : s.quotedReply;
    if (!capturedText && capturedAttachments.length === 0) return;

    if (get().runningId) {
      await get().stopGeneration();
      const deadline = Date.now() + 600;
      while ((get().runningId !== null || isStartingRun) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (get().runningId !== null) {
        const stuckRunId = get().runningId!;
        const stuckConvId = get().runningConvId ?? '';
        get().handleRunEvent({
          type: 'run.cancelled',
          runId: stuckRunId,
          conversationId: stuckConvId,
        });
      }
    }

    if (isStartingRun) {
      get().showToast('上一轮请求仍在启动中，消息已保留，请稍后重试');
      return;
    }

    if (!usingOverride) {
      const prevDraftKey = getDraftKey(s.activeConvId, s.activeProjectId);
      set((prev) => {
        const nextDrafts = { ...prev.draftsByConv };
        delete nextDrafts[prevDraftKey];
        if (capturedConvId) delete nextDrafts[capturedConvId];
        return {
          draft: '',
          attachments: [],
          quotedReply: null,
          draftsByConv: nextDrafts,
          contextUsage: { ...prev.contextUsage, attachmentsTokens: 0 },
        };
      });
    }

    await get().sendMessage(capturedText, capturedAttachments, {
      targetConvId: capturedConvId ?? undefined,
      quotedReply: capturedQuotedReply,
    });
  },

  sendQueuedMessageNow: async (convId, queueId) => {
    const s = get();
    const cur = s.queuedMessagesByConv[convId];
    if (!cur) return;
    const item = cur.find((q) => q.id === queueId);
    if (!item) return;

    if (s.runningId && s.runningConvId && s.runningConvId !== convId) {
      const otherTitle = s.conversations.find((c) => c.id === s.runningConvId)?.title ?? '另一会话';
      get().showToast(`「${otherTitle}」正在运行，请先停止该会话`);
      return;
    }

    if (s.runningId) {
      await get().stopGeneration();
      const deadline = Date.now() + 600;
      while ((get().runningId !== null || isStartingRun) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (isStartingRun) {
        get().showToast('上一轮请求仍在启动中，待发消息已保留，请稍后重试');
        return;
      }
      if (get().runningId !== null) {
        const stuckRunId = get().runningId!;
        const stuckConvId = get().runningConvId ?? '';
        get().handleRunEvent({
          type: 'run.cancelled',
          runId: stuckRunId,
          conversationId: stuckConvId,
        });
      }
    }

    if (isStartingRun) {
      get().showToast('上一轮请求仍在启动中，待发消息已保留，请稍后重试');
      return;
    }

    get().removeQueuedMessage(convId, queueId);
    await get().sendMessage(item.text, item.attachments, {
      targetConvId: convId,
      quotedReply: item.quotedReply ?? null,
    });
  },

  regenerateTurn: async (convId, targetTurnId, overridePrompt, options) => {
    const s = get();
    if (s.runningId || isStartingRun) return;
    const convTurns = s.turnsByConv[convId] ?? [];
    const targetIdx = convTurns.findIndex((t) => t.id === targetTurnId);
    if (targetIdx === -1) return;
    const targetTurn = convTurns[targetIdx]!;
    const nextAttachments =
      options?.attachments !== undefined
        ? options.attachments
        : (targetTurn.attachments ?? []);
    const nextQuotedReply =
      options?.quotedReply !== undefined
        ? (options.quotedReply ?? undefined)
        : targetTurn.quotedReply;
    const nextPrompt = (overridePrompt ?? targetTurn.userText).trim();
    if (!nextPrompt && nextAttachments.length === 0) return;

    isStartingRun = true;
    try {
      // Roll back persisted backend history before this turn (removing its old reply & any later turns)
      if (window.quietAgent?.truncateConversationBeforeTurn) {
        await window.quietAgent.truncateConversationBeforeTurn(convId, targetTurnId);
      }

      const freshLocalId = `turn_${Date.now()}`;
      const initialRegenSummary =
        overridePrompt !== undefined ? '正在分析修改后的请求…' : '正在重新生成…';
      const resetTurn: ChatTurn = {
        id: freshLocalId,
        clientKey: freshLocalId,
        justSentAt: Date.now(),
        userText: nextPrompt,
        attachments: nextAttachments.length > 0 ? nextAttachments : undefined,
        quotedReply: nextQuotedReply,
        timestamp: '刚刚',
        traceRunning: true,
        traceOpen: false,
        traceSummary: initialRegenSummary,
        traceSteps: [],
        blocks: [
          {
            kind: 'trace',
            id: `tg_init_${freshLocalId}`,
            summary: initialRegenSummary,
            running: true,
            open: false,
            steps: [],
          },
        ],
        streamChunks: [],
        waterfall: s.settings.outputMode === 'waterfall',
        status: 'streaming',
      };

      // Keep turns before targetIdx, replace targetIdx in-place, drop turns after targetIdx
      set((prev) => ({
        activeEditingTurn: null,
        editingAttachments: [],
        editingQuotedReply: null,
        turnsByConv: {
          ...prev.turnsByConv,
          [convId]: [...convTurns.slice(0, targetIdx), resetTurn],
        },
        conversations: prev.conversations.map((c) =>
          c.id === convId ? { ...c, updatedAt: new Date().toISOString() } : c
        ),
      }));

      await launchTurnRun(
        convId,
        freshLocalId,
        nextPrompt,
        nextAttachments,
        false,
        nextQuotedReply
      );
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : '重新生成失败');
    } finally {
      isStartingRun = false;
      if (pendingStartRun) pendingStartRun = null;
    }
  },

  editTurnPrompt: async (convId, targetTurnId, nextPrompt, options) => {
    await get().regenerateTurn(convId, targetTurnId, nextPrompt, options);
  },

  stopGeneration: async () => {
    const { runningId, runningConvId } = get();
    if (!runningId) return;

    const forceFinalizeLocally = () => {
      if (get().runningId !== runningId) return;
      get().handleRunEvent({
        type: 'run.cancelled',
        runId: runningId,
        conversationId: runningConvId ?? '',
      });
    };

    if (window.quietAgent?.cancelRun) {
      clearCancelWatchdog();
      cancelWatchdogTimer = setTimeout(() => {
        cancelWatchdogTimer = null;
        forceFinalizeLocally();
      }, 1_600);
      try {
        const found = await window.quietAgent.cancelRun(runningId);
        if (found === false) {
          forceFinalizeLocally();
        }
      } catch {
        forceFinalizeLocally();
      }
    } else {
      activeBrowserAbort?.abort();
    }
  },
}));

async function launchTurnRun(
  convId: string,
  tempTurnId: string,
  prompt: string,
  attachments: AttachmentItem[],
  allowAutoTitle: boolean,
  quotedReply?: QuotedReplyRef
): Promise<void> {
  const s = useAppStore.getState();
  const launchMode = s.settings.activeAgentMode;
  pendingStartRun = { convId, tempTurnId };

  if (window.quietAgent?.startRun) {
    try {
      const res = await window.quietAgent.startRun({
        conversationId: convId,
        prompt,
        attachmentIds: attachments.map((a) => a.id),
        attachments: attachments.length > 0 ? attachments : undefined,
        quotedReply,
        modelId: s.settings.activeModelId,
        thinkingEffort: s.settings.activeThinkingEffort,
        permissionPreset: s.settings.permissionPreset,
        agentMode: launchMode,
        webSearchEnabled: s.settings.webSearch?.enabled ?? false,
      });
      pendingStartRun = null;

      // Guard against the conversation being deleted while `startRun` IPC was in flight
      if (!useAppStore.getState().conversations.some((c) => c.id === convId)) {
        markRunTerminated(res.runId);
        void window.quietAgent.cancelRun?.(res.runId);
        return;
      }

      if (terminatedRunIds.has(res.runId)) {
        // Fast `run.error` / `run.completed` / `run.cancelled` already arrived before IPC returned
        useAppStore.setState((prev) => ({
          turnsByConv: {
            ...prev.turnsByConv,
            [convId]: (prev.turnsByConv[convId] ?? []).map((t) =>
              t.id === tempTurnId ? { ...t, id: res.turnId } : t
            ),
          },
          ...(prev.runningId === res.runId ? { runningId: null, runningConvId: null } : {}),
        }));
        return;
      }

      activeRunMeta.set(res.runId, { convId, turnId: res.turnId });
      useAppStore.setState((prev) => ({
        runningId: res.runId,
        runningConvId: convId,
        turnsByConv: {
          ...prev.turnsByConv,
          [convId]: (prev.turnsByConv[convId] ?? []).map((t) =>
            t.id === tempTurnId ? { ...t, id: res.turnId } : t
          ),
        },
      }));

      // If the user switched mode while `startRun` IPC was in flight, immediately abort this run
      if (useAppStore.getState().settings.activeAgentMode !== launchMode) {
        await useAppStore.getState().stopGeneration();
      }
      return;
    } catch (err) {
      pendingStartRun = null;
      const msg = err instanceof Error ? err.message : '启动对话运行失败';
      useAppStore.setState((prev) => ({
        runningId: null,
        runningConvId: null,
        turnsByConv: {
          ...prev.turnsByConv,
          [convId]: (prev.turnsByConv[convId] ?? []).map((t) =>
            t.id === tempTurnId ? finalizeInterruptedTurn(t, 'error', msg) : t
          ),
        },
      }));
      return;
    }
  }

  // Browser preview fallback using @quiet-agent/core FixtureProviderAdapter
  pendingStartRun = null;
  const controller = new AbortController();
  activeBrowserAbort = controller;
  activeRunMeta.set(tempTurnId, { convId, turnId: tempTurnId });
  useAppStore.setState({ runningId: tempTurnId, runningConvId: convId });
  const model = s.models.find((m) => m.id === s.settings.activeModelId) ?? s.models[0]!;
  try {
    let browserCompleted = false;
    for await (const ev of browserFixture.stream({
      runId: tempTurnId,
      conversationId: convId,
      turnId: tempTurnId,
      provider: {
        id: 'fixture',
        name: '本地回放夹具',
        protocol: 'fixture',
        authMode: 'none',
        enabled: true,
        hasStoredSecret: true,
      },
      model,
      credentials: { mode: 'none' },
      systemPrompt: 'You are Quiet Agent.',
      items: [],
      tools: launchMode === 'task' ? [...MVP_WORKSPACE_TOOLS, ...INTERACTIVE_TOOLS] : INTERACTIVE_TOOLS,
      thinkingEffort: s.settings.activeThinkingEffort,
      signal: controller.signal,
    })) {
      if (ev.type === 'run.completed') browserCompleted = true;
      useAppStore.getState().handleRunEvent(ev);
    }
    if (allowAutoTitle && browserCompleted && !controller.signal.aborted) {
      void useAppStore.getState().generateConversationTitle(convId, { force: false, silent: true });
    }
  } catch {
    useAppStore.getState().handleRunEvent({
      type: 'run.cancelled',
      runId: tempTurnId,
      conversationId: convId,
    });
  } finally {
    activeBrowserAbort = null;
    markRunTerminated(tempTurnId);
    useAppStore.setState((prev) =>
      prev.runningId === tempTurnId ? { runningId: null, runningConvId: null } : prev
    );
  }
}
