import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent } from 'react';
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Globe,
  ImagePlus,
  KeyRound,
  Minus,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Search,
  Shield,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Trash2,
  Type,
  X,
} from 'lucide-react';
import {
  DEFAULT_CANVAS_BACKGROUND_SETTINGS,
  DEFAULT_DECISION_MODEL_CONFIG,
  DEFAULT_SANDBOX_POLICY,
  DEFAULT_TITLE_GENERATION_CONFIG,
  PERMISSION_PRESET_META,
  type CanvasBackgroundFilterMode,
  type DecisionModelMode,
  type LinkOpenPolicy,
  type ModelsDevProviderPreset,
  type OutputMode,
  type PermissionPresetId,
  type PlanReviewPolicy,
  type ProseFontId,
  type ProviderProtocol,
  type QueueBehavior,
  type ReadingMeasureId,
  type SandboxMode,
  type ThemeId,
  type TitleGenerationTiming,
} from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { useSmoothWheelScroll } from '../hooks/useQuietScroll';
import { useModalFocusTrap } from '../hooks/useModalFocusTrap';
import { GlisseSegmented } from './GlisseSegmented';
import { QuietSelect, type QuietSelectOption } from './QuietSelect';
import { ProviderBrandIcon } from './icons/BrandAndProviderIcons';
import { PaperBackgroundLayer } from './PaperBackgroundLayer';
import { SearchSettingsTab } from './SearchSettingsTab';
import { PromptsSettingsTab } from './PromptsSettingsTab';
import { SkillsSettingsTab } from './SkillsSettingsTab';
import { McpSettingsTab } from './McpSettingsTab';

const PAPER_SWATCHES: {
  id: ThemeId;
  label: string;
  pageBg: string;
  borderColor?: string;
  lineColor: string;
}[] = [
  { id: 'default', label: '默认', pageBg: '#fdfdfd', borderColor: '#c6d7e0', lineColor: '#25586e' },
  { id: 'warm', label: '暖米', pageBg: '#faf8f4', lineColor: '#3d342a' },
  { id: 'xuan', label: '宣纸', pageBg: '#f5efe1', lineColor: '#6c4a27' },
  { id: 'bamboo', label: '竹青', pageBg: '#f5faf7', lineColor: '#2c5b46' },
  { id: 'mist', label: '雾灰', pageBg: '#ffffff', lineColor: '#18181b' },
  { id: 'ink', label: '墨石', pageBg: '#1a1a18', borderColor: '#333', lineColor: '#e8e4da' },
];

const MEASURE_LABELS: Record<ReadingMeasureId, string> = {
  narrow: '窄栏 580px',
  standard: '标准栏宽',
  wide: '宽栏 800px',
};

const BG_FILTER_LABELS: Record<CanvasBackgroundFilterMode, string> = {
  none: '原图',
  harmony: '主题柔调',
  duotone: '主题单色',
};

const PROTOCOL_OPTIONS: QuietSelectOption<ProviderProtocol>[] = [
  {
    value: 'openai-responses',
    label: 'OpenAI Responses / Open Responses',
    desc: '最新 Item 化推理与工具流标准',
  },
  {
    value: 'anthropic-messages',
    label: 'Anthropic Messages (Adaptive)',
    desc: 'Claude 自适应思考与签名透传',
  },
  {
    value: 'google-gemini',
    label: 'Google Gemini API',
    desc: 'thinkingLevel 与长上下文',
  },
  {
    value: 'openai-chat-compat',
    label: 'OpenAI Chat Completions (兼容)',
    desc: 'DeepSeek / OpenRouter / 本地 Ollama 等兼容端点',
  },
];

function formatSyncErrorDisplay(message: string): string {
  const jsonStart = message.indexOf('{');
  if (jsonStart === -1) return message;
  const prefix = message.slice(0, jsonStart).trim().replace(/:$/, '');
  const jsonSlice = message.slice(jsonStart);
  try {
    const parsed = JSON.parse(jsonSlice) as {
      error?: { message?: string; status?: string; type?: string } | string;
      message?: string;
      detail?: string;
    };
    const errObj = typeof parsed.error === 'object' && parsed.error !== null ? parsed.error : undefined;
    const extracted =
      (typeof parsed.error === 'string' ? parsed.error : errObj?.message) ??
      parsed.message ??
      parsed.detail;
    if (extracted?.trim()) {
      return prefix ? `${prefix}: ${extracted.trim()}` : extracted.trim();
    }
  } catch {
    // Keep original string if JSON is incomplete
  }
  return message;
}

const PERMISSION_PRESET_OPTIONS: QuietSelectOption<PermissionPresetId>[] = (
  ['review', 'default', 'auto', 'turbo'] as PermissionPresetId[]
).map((id) => {
  const m = PERMISSION_PRESET_META[id];
  return {
    value: id,
    label: m.suffix ? `${m.label} (${m.suffix})` : m.label,
    desc: m.description,
  };
});

const RULE_ACTION_OPTIONS: QuietSelectOption<'allow' | 'deny'>[] = [
  { value: 'allow', label: '允许', desc: '自动放行匹配的调用' },
  { value: 'deny', label: '拒绝', desc: '直接拦截并阻止执行' },
];

const RULE_TOOL_OPTIONS: QuietSelectOption<string>[] = [
  { value: 'run_command', label: '终端命令', desc: 'run_command · 按命令前缀匹配，如 pnpm test' },
  { value: 'write_file', label: '写入文件', desc: 'write_file · 按路径前缀匹配，留空匹配全部' },
  { value: 'edit_file', label: '编辑文件', desc: 'edit_file · 按路径前缀匹配，留空匹配全部' },
  { value: 'read_file', label: '读取文件', desc: 'read_file · 按路径前缀匹配，留空匹配全部' },
  { value: 'search_web', label: '联网搜索', desc: 'search_web · 联网搜索 API 检索' },
  { value: 'scrape_web', label: '抓取网页', desc: 'scrape_web · 抓取指定网页正文' },
  { value: '*', label: '全部工具', desc: '* · 适用于所有工作区工具' },
];

type ModelFilter = 'all' | 'enabled' | 'vision' | 'reasoning' | 'tools';

export function SettingsModal() {
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const closeSettings = useAppStore((s) => s.closeSettings);
  const [mounted, setMounted] = useState(settingsOpen);

  useEffect(() => {
    if (settingsOpen) {
      setMounted(true);
      return;
    }
    const timer = setTimeout(() => setMounted(false), 260);
    return () => clearTimeout(timer);
  }, [settingsOpen]);

  return (
    <div
      className={`modal-backdrop${settingsOpen ? ' open' : ''}`}
      aria-hidden={!settingsOpen}
      inert={!settingsOpen || undefined}
      onClick={(e) => {
        if (e.target === e.currentTarget) closeSettings();
      }}
    >
      {mounted ? <SettingsModalContent settingsOpen={settingsOpen} /> : null}
    </div>
  );
}

function SettingsModalContent({ settingsOpen }: { settingsOpen: boolean }) {
  const settingsTab = useAppStore((s) => s.settingsTab);
  const settings = useAppStore((s) => s.settings);
  const canvasBackgroundObjectUrl = useAppStore((s) => s.canvasBackgroundObjectUrl);
  const canvasBg = settings.canvasBackground ?? DEFAULT_CANVAS_BACKGROUND_SETTINGS;
  const sandboxSettings = settings.sandbox ?? DEFAULT_SANDBOX_POLICY;
  const decisionModelSettings = settings.decisionModel ?? DEFAULT_DECISION_MODEL_CONFIG;
  const titleGenSettings = settings.titleGeneration ?? DEFAULT_TITLE_GENERATION_CONFIG;
  const approvalRules = settings.approvalRules ?? [];
  const linkOpenPolicy = settings.linkOpenPolicy ?? 'ask';
  const trustedLinkDomains = settings.trustedLinkDomains ?? [];
  const providers = useAppStore((s) => s.providers);
  const models = useAppStore((s) => s.models);
  const modelsDevPresets = useAppStore((s) => s.modelsDevPresets);
  const refreshModelsDevCatalog = useAppStore((s) => s.refreshModelsDevCatalog);

  const closeSettings = useAppStore((s) => s.closeSettings);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  const setTheme = useAppStore((s) => s.setTheme);
  const setProseFont = useAppStore((s) => s.setProseFont);
  const setReadingMeasure = useAppStore((s) => s.setReadingMeasure);
  const setStickyPromptMode = useAppStore((s) => s.setStickyPromptMode);
  const setAutoPanguSpacing = useAppStore((s) => s.setAutoPanguSpacing);
  const setCjkTextAutospace = useAppStore((s) => s.setCjkTextAutospace);
  const setAutoOpenArtifactPane = useAppStore((s) => s.setAutoOpenArtifactPane);
  const updateCanvasBackground = useAppStore((s) => s.updateCanvasBackground);
  const pickCanvasBackgroundImage = useAppStore((s) => s.pickCanvasBackgroundImage);
  const uploadCanvasBackgroundFile = useAppStore((s) => s.uploadCanvasBackgroundFile);
  const clearCanvasBackgroundImage = useAppStore((s) => s.clearCanvasBackgroundImage);
  const setOutputMode = useAppStore((s) => s.setOutputMode);
  const setPermissionPreset = useAppStore((s) => s.setPermissionPreset);
  const updateSandboxPolicy = useAppStore((s) => s.updateSandboxPolicy);
  const updateDecisionModelConfig = useAppStore((s) => s.updateDecisionModelConfig);
  const updateTitleGenerationConfig = useAppStore((s) => s.updateTitleGenerationConfig);
  const addApprovalRule = useAppStore((s) => s.addApprovalRule);
  const removeApprovalRule = useAppStore((s) => s.removeApprovalRule);
  const sandboxCapabilities = useAppStore((s) => s.sandboxCapabilities);
  const setPlanReviewPolicy = useAppStore((s) => s.setPlanReviewPolicy);
  const setQueueBehavior = useAppStore((s) => s.setQueueBehavior);
  const setShowEnvBar = useAppStore((s) => s.setShowEnvBar);
  const setLinkOpenPolicy = useAppStore((s) => s.setLinkOpenPolicy);
  const removeTrustedLinkDomain = useAppStore((s) => s.removeTrustedLinkDomain);
  const updateProviderDraft = useAppStore((s) => s.updateProviderDraft);
  const saveProviderToDesktop = useAppStore((s) => s.saveProviderToDesktop);
  const addCustomProvider = useAppStore((s) => s.addCustomProvider);
  const deleteProvider = useAppStore((s) => s.deleteProvider);
  const deleteProviderSecret = useAppStore((s) => s.deleteProviderSecret);
  const syncProviderModels = useAppStore((s) => s.syncProviderModels);
  const setModelEnabled = useAppStore((s) => s.setModelEnabled);
  const addManualModel = useAppStore((s) => s.addManualModel);
  const removeModel = useAppStore((s) => s.removeModel);

  const [selectedProviderId, setSelectedProviderId] = useState<string>(() => {
    const activeModel = models.find((m) => m.id === settings.activeModelId);
    if (activeModel && providers.some((p) => p.id === activeModel.providerId)) {
      return activeModel.providerId;
    }
    return providers.find((p) => p.enabled)?.id ?? providers[0]?.id ?? 'deepseek';
  });
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [showKeyText, setShowKeyText] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<Record<string, { ok: boolean; latencyMs: number; message: string }>>({});
  const [savedNoticeId, setSavedNoticeId] = useState<string | null>(null);

  const [modelSearch, setModelSearch] = useState('');
  const [modelFilter, setModelFilter] = useState<ModelFilter>('all');
  const [addingManualModel, setAddingManualModel] = useState(false);
  const [manualModelId, setManualModelId] = useState('');
  const [manualModelName, setManualModelName] = useState('');

  const [addingProvider, setAddingProvider] = useState(false);
  const [selectedPresetId, setSelectedPresetId] = useState<string>('openrouter');
  const [newProvName, setNewProvName] = useState('OpenRouter');
  const [newProvProtocol, setNewProvProtocol] = useState<ProviderProtocol>('openai-chat-compat');
  const [newProvUrl, setNewProvUrl] = useState('https://openrouter.ai/api/v1');
  const [newProvKey, setNewProvKey] = useState('');
  const [showNewProvKey, setShowNewProvKey] = useState(false);
  const [creatingProvider, setCreatingProvider] = useState(false);
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);
  const [catalogNotice, setCatalogNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmDangerKey, setConfirmDangerKey] = useState<string | null>(null);

  const prevSettingsTabRef = useRef(settingsTab);
  useEffect(() => {
    const enteringProviders = settingsTab === 'providers' && prevSettingsTabRef.current !== 'providers';
    prevSettingsTabRef.current = settingsTab;
    if (!enteringProviders || addingProvider) return;
    const activeModel = models.find((m) => m.id === settings.activeModelId);
    if (activeModel && providers.some((p) => p.id === activeModel.providerId)) {
      setSelectedProviderId(activeModel.providerId);
    }
  }, [settingsTab, addingProvider, settings.activeModelId, models, providers]);

  useEffect(() => {
    setConfirmDangerKey(null);
    setShowKeyText(false);
  }, [selectedProviderId, settingsTab]);

  useEffect(() => {
    if (!confirmDangerKey) return;
    const timer = setTimeout(() => setConfirmDangerKey(null), 4000);
    return () => clearTimeout(timer);
  }, [confirmDangerKey]);

  // Persistent approval rule draft inputs
  const [newRuleAction, setNewRuleAction] = useState<'allow' | 'deny'>('allow');
  const [newRuleTool, setNewRuleTool] = useState<string>('run_command');
  const [newRulePattern, setNewRulePattern] = useState('');

  // Custom paper canvas background upload state
  const [bgDragging, setBgDragging] = useState(false);
  const [bgBusy, setBgBusy] = useState(false);
  const [bgError, setBgError] = useState<string | null>(null);
  const bgFileInputRef = useRef<HTMLInputElement | null>(null);

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const pmListScrollRef = useRef<HTMLDivElement | null>(null);
  const pmDetailScrollRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (bodyRef.current) {
      bodyRef.current.scrollTop = 0;
    }
  }, [settingsTab]);

  useSmoothWheelScroll(bodyRef, {
    isSidebarFade: true,
    rebindKey: `${settingsTab}-${settingsOpen}`,
  });
  useSmoothWheelScroll(pmListScrollRef, {
    isSidebarFade: true,
    rebindKey: `${settingsTab}-${settingsOpen}-${providers.length}`,
  });
  useSmoothWheelScroll(pmDetailScrollRef, {
    isSidebarFade: true,
    rebindKey: `${settingsTab}-${settingsOpen}-${addingProvider}-${selectedProviderId}`,
  });

  const activeProvider =
    providers.find((p) => p.id === selectedProviderId) ?? providers[0] ?? null;

  const providerModels = useMemo(() => {
    if (!activeProvider) return [];
    return models.filter((m) => m.providerId === activeProvider.id);
  }, [models, activeProvider]);

  const enabledCountForProvider = useMemo(
    () => providerModels.filter((m) => m.enabled !== false).length,
    [providerModels]
  );

  const enabledCountByProvider = useMemo(() => {
    const map = new Map<string, number>();
    for (const m of models) {
      if (m.enabled !== false) {
        map.set(m.providerId, (map.get(m.providerId) ?? 0) + 1);
      }
    }
    return map;
  }, [models]);

  const filteredProviderModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    return providerModels.filter((m) => {
      if (q && !m.id.toLowerCase().includes(q) && !m.displayName.toLowerCase().includes(q)) {
        return false;
      }
      if (modelFilter === 'enabled') return m.enabled !== false;
      if (modelFilter === 'vision') return m.capabilities.vision;
      if (modelFilter === 'reasoning') return m.capabilities.reasoning;
      if (modelFilter === 'tools') return m.capabilities.tools;
      return true;
    });
  }, [providerModels, modelSearch, modelFilter]);

  const enabledProvidersCount = providers.filter((p) => p.enabled).length;

  const decisionModelOptions = useMemo<QuietSelectOption<string>[]>(() => {
    const enabledProviderMap = new Map(providers.filter((p) => p.enabled).map((p) => [p.id, p]));
    const modelOpts: QuietSelectOption<string>[] = models
      .filter((m) => m.enabled !== false && enabledProviderMap.has(m.providerId))
      .map((m) => {
        const prov = enabledProviderMap.get(m.providerId);
        return {
          value: m.id,
          label: m.displayName,
          desc: `${prov?.name ?? m.providerId} · ${m.capabilitiesSummary}`,
        };
      });
    return [
      {
        value: 'follow_active',
        label: '跟随当前对话模型',
        desc: '自动复用当前会话选中的推理模型（关闭深度思考以提速）',
      },
      ...modelOpts,
    ];
  }, [models, providers]);

  const handleAddRule = () => {
    if (newRuleTool === 'run_command' && !newRulePattern.trim()) return;
    addApprovalRule({
      action: newRuleAction,
      toolName: newRuleTool,
      pattern: newRulePattern.trim() || undefined,
    });
    setNewRulePattern('');
  };

  const headerTitle =
    settingsTab === 'appearance'
      ? '外观与排版'
      : settingsTab === 'general'
        ? 'Agent 与权限'
        : settingsTab === 'search'
          ? '联网搜索'
          : settingsTab === 'prompts'
            ? '系统提示词管理'
            : settingsTab === 'skills'
              ? 'Skills 技能管理'
              : settingsTab === 'mcp'
                ? 'MCP 服务器'
                : '模型提供方';

  const savedNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const catalogNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (savedNoticeTimerRef.current !== null) clearTimeout(savedNoticeTimerRef.current);
      if (catalogNoticeTimerRef.current !== null) clearTimeout(catalogNoticeTimerRef.current);
    };
  }, []);

  const handleSaveProvider = async () => {
    if (!activeProvider) return;
    const targetId = activeProvider.id;
    const entered = keyDrafts[targetId]?.trim();
    await saveProviderToDesktop(targetId, entered);
    if (entered) {
      setKeyDrafts((prev) => ({ ...prev, [targetId]: '' }));
    }
    if (savedNoticeTimerRef.current !== null) clearTimeout(savedNoticeTimerRef.current);
    setSavedNoticeId(targetId);
    savedNoticeTimerRef.current = setTimeout(() => {
      savedNoticeTimerRef.current = null;
      setSavedNoticeId((cur) => (cur === targetId ? null : cur));
    }, 1600);
  };

  const handleSyncModels = async () => {
    if (!activeProvider || syncingId) return;
    const targetId = activeProvider.id;
    setSyncingId(targetId);
    try {
      const entered = keyDrafts[targetId]?.trim();
      await saveProviderToDesktop(targetId, entered);
      if (entered) {
        setKeyDrafts((prev) => ({ ...prev, [targetId]: '' }));
      }
      const res = await syncProviderModels(targetId);
      setSyncStatus((prev) => ({ ...prev, [targetId]: res }));
    } finally {
      setSyncingId(null);
    }
  };

  const handleRefreshModelsDev = async () => {
    if (refreshingCatalog) return;
    setRefreshingCatalog(true);
    setCatalogNotice(null);
    if (catalogNoticeTimerRef.current !== null) {
      clearTimeout(catalogNoticeTimerRef.current);
      catalogNoticeTimerRef.current = null;
    }
    try {
      const res = await refreshModelsDevCatalog();
      setCatalogNotice({
        ok: res.ok,
        text: res.ok ? `已更新 ${res.providerCount} 个供应商预设` : res.message,
      });
      if (res.ok) {
        catalogNoticeTimerRef.current = setTimeout(() => {
          catalogNoticeTimerRef.current = null;
          setCatalogNotice((cur) => (cur?.ok ? null : cur));
        }, 2800);
      }
    } finally {
      setRefreshingCatalog(false);
    }
  };

  const openAddProviderView = () => {
    const preset = modelsDevPresets[0];
    if (preset) {
      setSelectedPresetId(preset.id);
      setNewProvName(preset.name);
      setNewProvUrl(preset.baseUrl);
      setNewProvProtocol(preset.protocol);
    } else {
      setSelectedPresetId('custom');
      setNewProvName('');
      setNewProvUrl('');
      setNewProvProtocol('openai-chat-compat');
    }
    setNewProvKey('');
    setShowNewProvKey(false);
    setAddingProvider(true);
  };

  const applyPreset = (preset: ModelsDevProviderPreset) => {
    setSelectedPresetId(preset.id);
    setNewProvName(preset.name);
    setNewProvUrl(preset.baseUrl);
    setNewProvProtocol(preset.protocol);
  };

  const handleCreateCustomProvider = async (syncAfterCreate = false) => {
    if (!newProvName.trim() || creatingProvider) return;
    setCreatingProvider(true);
    try {
      const created = await addCustomProvider({
        name: newProvName,
        protocol: newProvProtocol,
        baseUrl: newProvUrl,
        apiKey: newProvKey,
      });
      setSelectedProviderId(created.id);
      setAddingProvider(false);
      setNewProvName('');
      setNewProvUrl('');
      setNewProvKey('');
      setAdvancedOpen(false);
      if (syncAfterCreate) {
        setSyncingId(created.id);
        try {
          const res = await syncProviderModels(created.id);
          setSyncStatus((prev) => ({ ...prev, [created.id]: res }));
        } finally {
          setSyncingId(null);
        }
      }
    } finally {
      setCreatingProvider(false);
    }
  };

  const handleAddManualModel = async () => {
    if (!activeProvider || !manualModelId.trim()) return;
    await addManualModel({
      providerId: activeProvider.id,
      modelId: manualModelId,
      displayName: manualModelName,
    });
    setManualModelId('');
    setManualModelName('');
    setAddingManualModel(false);
  };

  const hasCustomBgImage = Boolean(canvasBg.imageFileName && canvasBackgroundObjectUrl);
  const isBgPreviewActive = Boolean(canvasBg.enabled && canvasBackgroundObjectUrl);
  const bgOpacityPct = Math.round(canvasBg.opacity * 100);
  const isBgParamsDefault =
    canvasBg.filterMode === DEFAULT_CANVAS_BACKGROUND_SETTINGS.filterMode &&
    Math.abs(canvasBg.opacity - DEFAULT_CANVAS_BACKGROUND_SETTINGS.opacity) < 0.005 &&
    canvasBg.blurPx === DEFAULT_CANVAS_BACKGROUND_SETTINGS.blurPx &&
    canvasBg.readabilityScrim === DEFAULT_CANVAS_BACKGROUND_SETTINGS.readabilityScrim;

  const handlePickBackground = async () => {
    if (bgBusy) return;
    setBgError(null);
    if (window.quietAgent?.pickCanvasBackgroundImage) {
      setBgBusy(true);
      try {
        const res = await pickCanvasBackgroundImage();
        if (!res.ok && !res.canceled && res.error) {
          setBgError(res.error);
        }
      } finally {
        setBgBusy(false);
      }
      return;
    }
    bgFileInputRef.current?.click();
  };

  const handleBackgroundFileSelected = async (file: File | undefined | null) => {
    if (!file || bgBusy) return;
    setBgError(null);
    setBgBusy(true);
    try {
      const res = await uploadCanvasBackgroundFile(file);
      if (!res.ok && res.error) {
        setBgError(res.error);
      }
    } finally {
      setBgBusy(false);
    }
  };

  const handleBackgroundDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
    if (!bgDragging) setBgDragging(true);
  };

  const handleBackgroundDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setBgDragging(false);
    }
  };

  const handleBackgroundDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setBgDragging(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      void handleBackgroundFileSelected(file);
    }
  };

  const handleResetBackgroundTuning = () => {
    setBgError(null);
    updateCanvasBackground({
      filterMode: DEFAULT_CANVAS_BACKGROUND_SETTINGS.filterMode,
      opacity: DEFAULT_CANVAS_BACKGROUND_SETTINGS.opacity,
      blurPx: DEFAULT_CANVAS_BACKGROUND_SETTINGS.blurPx,
      readabilityScrim: DEFAULT_CANVAS_BACKGROUND_SETTINGS.readabilityScrim,
    });
  };

  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap(settingsOpen, dialogRef, { autoFocus: true });

  useEffect(() => {
    if (!settingsOpen || !addingProvider) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        setAddingProvider(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [settingsOpen, addingProvider]);

  return (
      <div
        ref={dialogRef}
        className="settings-modal"
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        onClick={(e) => e.stopPropagation()}
      >
        <nav className="settings-nav">
          <div className="settings-nav-title">设置</div>
          <div className="settings-nav-group">偏好设置</div>
          <button
            type="button"
            className={`nav-item${settingsTab === 'appearance' ? ' active' : ''}`}
            onClick={() => setSettingsTab('appearance')}
          >
            <Type size={15} strokeWidth={1.6} />
            外观与排版
          </button>
          <button
            type="button"
            className={`nav-item${settingsTab === 'general' ? ' active' : ''}`}
            onClick={() => setSettingsTab('general')}
          >
            <Shield size={15} strokeWidth={1.5} />
            Agent 与权限
          </button>

          <div className="settings-nav-group">模型与联网</div>
          <button
            type="button"
            className={`nav-item${settingsTab === 'providers' ? ' active' : ''}`}
            onClick={() => setSettingsTab('providers')}
          >
            <KeyRound size={15} strokeWidth={1.5} />
            模型提供方
          </button>
          <button
            type="button"
            className={`nav-item${settingsTab === 'search' ? ' active' : ''}`}
            onClick={() => setSettingsTab('search')}
          >
            <Globe size={15} strokeWidth={1.5} />
            联网搜索
          </button>

          <div className="settings-nav-group">定制与扩展</div>
          <button
            type="button"
            className={`nav-item${settingsTab === 'prompts' ? ' active' : ''}`}
            onClick={() => setSettingsTab('prompts')}
          >
            <ScrollText size={15} strokeWidth={1.5} />
            提示词管理
          </button>
          <button
            type="button"
            className={`nav-item${settingsTab === 'skills' ? ' active' : ''}`}
            onClick={() => setSettingsTab('skills')}
          >
            <BookOpen size={15} strokeWidth={1.5} />
            Skills 技能
          </button>
          <button
            type="button"
            className={`nav-item${settingsTab === 'mcp' ? ' active' : ''}`}
            onClick={() => setSettingsTab('mcp')}
          >
            <Plug size={15} strokeWidth={1.5} />
            MCP 服务器
          </button>
        </nav>

        <div className="settings-content">
          <div className="settings-header">
            <span>{headerTitle}</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {settingsTab === 'providers' && (
                <>
                  {catalogNotice && (
                    <span className={`pm-status-pill${catalogNotice.ok ? ' ok' : ' err'}`}>
                      {catalogNotice.ok && <Check size={11.5} strokeWidth={2.2} />}
                      {catalogNotice.text}
                    </span>
                  )}
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={refreshingCatalog}
                    title="从 models.dev 拉取最新的预设模型参数与能力目录"
                    style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}
                    onClick={() => void handleRefreshModelsDev()}
                  >
                    <RefreshCw
                      size={12.5}
                      strokeWidth={1.7}
                      className={refreshingCatalog ? 'ctx-ico-spin' : undefined}
                    />
                    {refreshingCatalog ? '同步 models.dev…' : '同步 models.dev'}
                  </button>
                </>
              )}
              <button
                type="button"
                className="canvas-icon-btn"
                aria-label="关闭设置"
                onClick={closeSettings}
              >
                <X size={16} strokeWidth={1.6} />
              </button>
            </div>
          </div>

          <div className="settings-body-wrap">
            <div
              className={`settings-body${settingsTab === 'providers' || settingsTab === 'search' || settingsTab === 'prompts' || settingsTab === 'skills' || settingsTab === 'mcp' ? ' providers-body' : ''}`}
              ref={bodyRef}
            >
            {settingsTab === 'appearance' && (
              <>
                <div className="preview-frame">
                  <div
                    className={`preview-paper${isBgPreviewActive ? ' has-paper-bg' : ''}${isBgPreviewActive && canvasBg.readabilityScrim ? ' has-readability-scrim' : ''}`}
                  >
                    {isBgPreviewActive && (
                      <PaperBackgroundLayer
                        imageUrl={canvasBackgroundObjectUrl}
                        config={canvasBg}
                        variant="preview"
                      />
                    )}
                    <div className="preview-paper-content">
                      <div className="preview-meta">
                        <span>实时排版预览</span>
                        <span className="mono">
                          15.5 px · 1.75 · {MEASURE_LABELS[settings.readingMeasure]}
                          {isBgPreviewActive
                            ? ` · ${BG_FILTER_LABELS[canvasBg.filterMode]} ${bgOpacityPct}%`
                            : ''}
                        </span>
                      </div>
                      <h3 className="preview-heading">留一点空白</h3>
                      <p className="preview-body">
                        思考可以很安静。打开一页纸，把繁琐交给Agent，在2026年让文字和想法慢慢成为自己的形状。Quiet words,
                        written slowly.
                      </p>
                    </div>
                  </div>
                </div>

                <div style={{ fontSize: 13.5, fontWeight: 500 }}>纸面与墨韵配色</div>
                <div className="paper-swatches">
                  {PAPER_SWATCHES.map((sw) => (
                    <button
                      key={sw.id}
                      type="button"
                      className={`paper-swatch-btn${settings.theme === sw.id ? ' active' : ''}`}
                      onClick={() => setTheme(sw.id)}
                    >
                      <div
                        className="mini-page"
                        style={{ background: sw.pageBg, borderColor: sw.borderColor }}
                      >
                        <div className="mini-line-1" style={{ background: sw.lineColor }} />
                        <div className="mini-line-2" style={{ background: sw.lineColor }} />
                        <div className="mini-line-3" style={{ background: sw.lineColor }} />
                      </div>
                      <span className="paper-swatch-label">{sw.label}</span>
                    </button>
                  ))}
                </div>

                {/* Custom Paper Canvas Background Image & Theme-Matched Filters */}
                <div className="bg-section">
                  <div className="bg-section-head">
                    <div>
                      <div className="setting-row-title">主界面纸面背景图</div>
                      <div className="setting-row-desc">
                        自定义右侧对话纸面底图，支持主题配色滤镜与阅读区护眼衬底
                      </div>
                    </div>
                    {hasCustomBgImage && !isBgParamsDefault && (
                      <button
                        type="button"
                        className="btn-ghost bg-reset-btn"
                        onClick={handleResetBackgroundTuning}
                      >
                        <RotateCcw size={12} strokeWidth={1.6} />
                        恢复推荐参数
                      </button>
                    )}
                  </div>

                  <input
                    ref={bgFileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/avif,image/gif"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      void handleBackgroundFileSelected(file);
                    }}
                  />

                  <div
                    className={`bg-config-card${bgDragging ? ' is-dragging' : ''}`}
                    data-local-dropzone="true"
                    onDragEnter={handleBackgroundDragOver}
                    onDragOver={handleBackgroundDragOver}
                    onDragLeave={handleBackgroundDragLeave}
                    onDrop={handleBackgroundDrop}
                  >
                    {!hasCustomBgImage ? (
                      <div
                        className="bg-upload-dropzone"
                        role="button"
                        tabIndex={0}
                        onClick={() => void handlePickBackground()}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            void handlePickBackground();
                          }
                        }}
                      >
                        <div className="bg-upload-icon">
                          <ImagePlus size={18} strokeWidth={1.5} />
                        </div>
                        <div className="bg-upload-text">
                          <div className="bg-upload-title">
                            {bgDragging ? '松开以应用为纸面背景图' : '选择或拖入自定义背景图'}
                          </div>
                          <div className="bg-upload-sub">
                            支持 PNG、JPG、WebP、AVIF · 默认自动叠加主题柔调滤镜与阅读保护
                          </div>
                        </div>
                        <span className="bg-upload-cta">
                          {bgBusy ? '读取中…' : '选择图片'}
                        </span>
                      </div>
                    ) : (
                      <>
                        <div className="bg-card-head">
                          <div className="bg-card-head-left">
                            <div className="bg-thumb-box">
                              <PaperBackgroundLayer
                                imageUrl={canvasBackgroundObjectUrl}
                                config={canvasBg}
                                variant="thumb"
                              />
                            </div>
                            <div className="bg-card-meta">
                              <div className="bg-card-name truncate" title={canvasBg.imageLabel ?? ''}>
                                {canvasBg.imageLabel || '自定义背景图'}
                              </div>
                              <div className="bg-card-sub">
                                {canvasBg.enabled
                                  ? `${BG_FILTER_LABELS[canvasBg.filterMode]} · 显现度 ${bgOpacityPct}% · 柔焦 ${canvasBg.blurPx}px`
                                  : '已暂停显示，打开右侧开关即可恢复'}
                              </div>
                            </div>
                          </div>

                          <div className="bg-card-actions">
                            <button
                              type="button"
                              className="btn-ghost bg-replace-btn"
                              disabled={bgBusy}
                              onClick={() => void handlePickBackground()}
                            >
                              {bgBusy ? '读取中…' : '更换'}
                            </button>
                            <button
                              type="button"
                              className="canvas-icon-btn bg-remove-btn"
                              title="移除背景图"
                              onClick={() => {
                                setBgError(null);
                                void clearCanvasBackgroundImage();
                              }}
                            >
                              <Trash2 size={14} strokeWidth={1.55} />
                            </button>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={canvasBg.enabled}
                              aria-label="启用主界面背景图"
                              className={`quiet-switch${canvasBg.enabled ? ' on' : ''}`}
                              onClick={() =>
                                updateCanvasBackground({ enabled: !canvasBg.enabled })
                              }
                            />
                          </div>
                        </div>

                        <div className={`bg-controls${canvasBg.enabled ? '' : ' is-paused'}`}>
                          <div className="bg-control-row">
                            <div className="bg-control-copy">
                              <div className="bg-control-title">主题配色滤镜</div>
                              <div className="bg-control-desc">
                                按当前主题色板自动调和背景色调，避免色彩与纸面冲突
                              </div>
                            </div>
                            <GlisseSegmented<CanvasBackgroundFilterMode>
                              value={canvasBg.filterMode}
                              onChange={(filterMode) => updateCanvasBackground({ filterMode })}
                              options={[
                                { value: 'none', label: '原图' },
                                { value: 'harmony', label: '主题柔调' },
                                { value: 'duotone', label: '主题单色' },
                              ]}
                            />
                          </div>

                          <div className="bg-control-row bg-slider-row">
                            <div className="bg-slider-top">
                              <div>
                                <div className="bg-control-title">背景显现度</div>
                                <div
                                  className={`bg-control-desc${bgOpacityPct > 42 ? ' is-warn' : ''}`}
                                >
                                  {bgOpacityPct > 42
                                    ? '较高显现度可能降低弱字与思考轨迹对比度，建议保持护眼衬底开启'
                                    : '建议 15%–30%，在保留画面氛围的同时确保长文阅读舒适'}
                                </div>
                              </div>
                              <span className="bg-slider-val mono">{bgOpacityPct}%</span>
                            </div>
                            <input
                              type="range"
                              aria-label="背景不透明度"
                              className="quiet-range"
                              min={5}
                              max={60}
                              step={1}
                              value={bgOpacityPct}
                              style={
                                {
                                  '--range-pct': `${((bgOpacityPct - 5) / 55) * 100}%`,
                                } as CSSProperties
                              }
                              onChange={(e) =>
                                updateCanvasBackground({
                                  opacity: Number(e.target.value) / 100,
                                })
                              }
                            />
                          </div>

                          <div className="bg-control-row bg-slider-row">
                            <div className="bg-slider-top">
                              <div>
                                <div className="bg-control-title">背景柔焦</div>
                                <div className="bg-control-desc">
                                  轻微虚化高频纹理与锐利边缘，减少阅读时的视觉干扰
                                </div>
                              </div>
                              <span className="bg-slider-val mono">{canvasBg.blurPx} px</span>
                            </div>
                            <input
                              type="range"
                              aria-label="背景柔焦程度"
                              className="quiet-range"
                              min={0}
                              max={24}
                              step={1}
                              value={canvasBg.blurPx}
                              style={
                                {
                                  '--range-pct': `${(canvasBg.blurPx / 24) * 100}%`,
                                } as CSSProperties
                              }
                              onChange={(e) =>
                                updateCanvasBackground({
                                  blurPx: Number(e.target.value),
                                })
                              }
                            />
                          </div>

                          <div className="bg-control-row">
                            <div className="bg-control-copy">
                              <div className="bg-control-title">阅读区护眼衬底</div>
                              <div className="bg-control-desc">
                                在正文阅读栏叠加柔光纸雾并强化次要文字对比度，保障长文清晰可读
                              </div>
                            </div>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={canvasBg.readabilityScrim}
                              aria-label="开启阅读区护眼衬底"
                              className={`quiet-switch${canvasBg.readabilityScrim ? ' on' : ''}`}
                              onClick={() =>
                                updateCanvasBackground({
                                  readabilityScrim: !canvasBg.readabilityScrim,
                                })
                              }
                            />
                          </div>
                        </div>
                      </>
                    )}

                    {bgError && <div className="bg-inline-error">{bgError}</div>}
                  </div>
                </div>

                <div className="setting-row">
                  <div>
                    <div className="setting-row-title">正文字体</div>
                    <div className="setting-row-desc">作用于 Agent 回复与右侧文档预览</div>
                  </div>
                  <GlisseSegmented<ProseFontId>
                    value={settings.proseFont}
                    onChange={setProseFont}
                    options={[
                      { value: 'serif', label: '衬线' },
                      { value: 'sans', label: '无衬线' },
                      { value: 'mono', label: '等宽' },
                    ]}
                  />
                </div>

                <div className="setting-row">
                  <div>
                    <div className="setting-row-title">阅读栏宽</div>
                    <div className="setting-row-desc">控制对话正文与输入浮岛的最大宽度</div>
                  </div>
                  <GlisseSegmented<ReadingMeasureId>
                    value={settings.readingMeasure}
                    onChange={setReadingMeasure}
                    options={[
                      { value: 'narrow', label: '窄' },
                      { value: 'standard', label: '标准' },
                      { value: 'wide', label: '宽' },
                    ]}
                  />
                </div>

                <div className="setting-row">
                  <div>
                    <div className="setting-row-title">用户提问展示</div>
                    <div className="setting-row-desc">
                      「通栏挂顶」会吸附在顶栏正下方并自动收起顶部羽化以避免冲突
                    </div>
                  </div>
                  <GlisseSegmented<'off' | 'on'>
                    value={settings.stickyPromptMode ? 'on' : 'off'}
                    onChange={(v) => setStickyPromptMode(v === 'on')}
                    options={[
                      { value: 'off', label: '随流气泡' },
                      { value: 'on', label: '通栏挂顶' },
                    ]}
                  />
                </div>

                <div className="setting-row">
                  <div>
                    <div className="setting-row-title">中英文自动加空格</div>
                    <div className="setting-row-desc">
                      按 Pangu 排版规范自动在中文与英文、数字之间留白，代码、公式与输入框保持原样
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={settings.autoPanguSpacing ?? true}
                    aria-label="开启中英文自动加空格"
                    className={`quiet-switch${(settings.autoPanguSpacing ?? true) ? ' on' : ''}`}
                    onClick={() => setAutoPanguSpacing(!(settings.autoPanguSpacing ?? true))}
                  />
                </div>

                <div className="setting-row">
                  <div>
                    <div className="setting-row-title">中西文渲染间距保底</div>
                    <div className="setting-row-desc">
                      仅在视觉上为相邻中西文与数字自动拉开间距，不插入真实空格也不影响复制；即使关闭上方自动加空格，正文与输入框内依然生效
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={settings.cjkTextAutospace ?? true}
                    aria-label="开启中西文渲染间距保底"
                    className={`quiet-switch${(settings.cjkTextAutospace ?? true) ? ' on' : ''}`}
                    onClick={() => setCjkTextAutospace(!(settings.cjkTextAutospace ?? true))}
                  />
                </div>

                <div className="setting-row">
                  <div>
                    <div className="setting-row-title">有新产物时自动展开右侧预览</div>
                    <div className="setting-row-desc">
                      关闭后，Agent 创建或修改文件时不主动弹出右侧分屏，可通过点击文件链接或产出概览随时查看
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={settings.autoOpenArtifactPane ?? false}
                    aria-label="开启有新产物时自动展开右侧预览"
                    className={`quiet-switch${(settings.autoOpenArtifactPane ?? false) ? ' on' : ''}`}
                    onClick={() => setAutoOpenArtifactPane(!(settings.autoOpenArtifactPane ?? false))}
                  />
                </div>
              </>
            )}

            {settingsTab === 'general' && (
              <>
                {/* Section 1: Permission Preset & Sandbox */}
                <div className="settings-section-label">权限与沙盒隔离</div>

                <div className="setting-row" style={{ borderTop: 'none', paddingTop: 4 }}>
                  <div>
                    <div className="setting-row-title">全局权限预设</div>
                    <div className="setting-row-desc">决定 Agent 在文件写入、终端命令和本地工具上的自主程度</div>
                  </div>
                  <div style={{ width: 224, flexShrink: 0 }}>
                    <QuietSelect<PermissionPresetId>
                      value={settings.permissionPreset}
                      options={PERMISSION_PRESET_OPTIONS}
                      onChange={setPermissionPreset}
                    />
                  </div>
                </div>

                <div className="setting-row">
                  <div>
                    <div className="setting-row-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span>命令沙盒隔离</span>
                      <span
                        className={`pm-status-pill${
                          sandboxCapabilities?.available ? ' ok' : ''
                        }`}
                      >
                        {sandboxCapabilities?.available ? (
                          <ShieldCheck size={11} strokeWidth={1.8} />
                        ) : (
                          <ShieldOff size={11} strokeWidth={1.6} />
                        )}
                        {sandboxCapabilities
                          ? sandboxCapabilities.available
                            ? `${sandboxCapabilities.backend} 就绪`
                            : '仅路径约束'
                          : '浏览器预览'}
                      </span>
                    </div>
                    <div className="setting-row-desc">
                      {sandboxCapabilities?.detail ??
                        '使用系统级隔离（Linux bwrap / macOS Seatbelt / Windows AppContainer）将命令写权限限定在工作区与临时目录'}
                    </div>
                  </div>
                  <GlisseSegmented<SandboxMode>
                    value={sandboxSettings.mode}
                    onChange={(mode) => updateSandboxPolicy({ mode })}
                    options={[
                      { value: 'off', label: '关闭' },
                      { value: 'workspace', label: '工作区沙盒' },
                    ]}
                  />
                </div>

                {sandboxSettings.mode === 'workspace' && (
                  <>
                    <div className="setting-row">
                      <div>
                        <div className="setting-row-title">沙盒内网络访问</div>
                        <div className="setting-row-desc">
                          默认断网可防止不可信脚本外传工作区数据；需要装包时可在审批条勾选单次绕过
                        </div>
                      </div>
                      <GlisseSegmented<'off' | 'on'>
                        value={sandboxSettings.allowNetwork ? 'on' : 'off'}
                        onChange={(v) => updateSandboxPolicy({ allowNetwork: v === 'on' })}
                        options={[
                          { value: 'off', label: '禁止联网' },
                          { value: 'on', label: '允许联网' },
                        ]}
                      />
                    </div>

                    <div className="setting-row">
                      <div>
                        <div className="setting-row-title">允许审批时单次绕过沙盒</div>
                        <div className="setting-row-desc">
                          允许 Agent 申请或用户在行内审批卡片勾选「沙盒外执行」，便于临时运行依赖外网或宿主机的命令
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-label="允许审批时临时绕过沙盒"
                        aria-checked={sandboxSettings.allowBypassInApproval}
                        className={`quiet-switch${sandboxSettings.allowBypassInApproval ? ' on' : ''}`}
                        onClick={() =>
                          updateSandboxPolicy({
                            allowBypassInApproval: !sandboxSettings.allowBypassInApproval,
                          })
                        }
                      />
                    </div>

                    <div className="setting-row">
                      <div>
                        <div className="setting-row-title">隔离敏感环境变量</div>
                        <div className="setting-row-desc">
                          沙盒内自动剥离含 <code className="mono">API_KEY / SECRET / TOKEN</code> 字样的环境变量
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-label="隔离敏感环境变量"
                        aria-checked={sandboxSettings.stripSensitiveEnv}
                        className={`quiet-switch${sandboxSettings.stripSensitiveEnv ? ' on' : ''}`}
                        onClick={() =>
                          updateSandboxPolicy({
                            stripSensitiveEnv: !sandboxSettings.stripSensitiveEnv,
                          })
                        }
                      />
                    </div>
                  </>
                )}

                {/* Section 2: Decision Model Auto-Approval */}
                <div className="settings-section-label" style={{ marginTop: 22 }}>
                  <Sparkles size={12.5} strokeWidth={1.7} />
                  <span>决策模型自动审批</span>
                </div>

                <div className="setting-row" style={{ borderTop: 'none', paddingTop: 4 }}>
                  <div>
                    <div className="setting-row-title">决策模型评估模式</div>
                    <div className="setting-row-desc">
                      「智能自动放行」仅在「智能自动」预设下对非破坏性命令生效；「默认保护」下仅附带风险分析
                    </div>
                  </div>
                  <GlisseSegmented<DecisionModelMode>
                    value={decisionModelSettings.mode}
                    onChange={(mode) => updateDecisionModelConfig({ mode })}
                    options={[
                      { value: 'off', label: '关闭' },
                      { value: 'assist', label: '仅风险提示' },
                      { value: 'auto_approve', label: '智能放行' },
                    ]}
                  />
                </div>

                {decisionModelSettings.mode !== 'off' && (
                  <>
                    <div className="setting-row">
                      <div>
                        <div className="setting-row-title">评估所用模型</div>
                        <div className="setting-row-desc">
                          推荐选用轻量低延迟模型（如 Flash / Mini / Hydrogen）以缩短审批评估耗时
                        </div>
                      </div>
                      <div style={{ width: 224, flexShrink: 0 }}>
                        <QuietSelect<string>
                          value={decisionModelSettings.modelId}
                          options={decisionModelOptions}
                          onChange={(modelId) => updateDecisionModelConfig({ modelId })}
                        />
                      </div>
                    </div>

                    {decisionModelSettings.mode === 'auto_approve' && (
                      <div className="setting-row">
                        <div>
                          <div className="setting-row-title">自动放行置信度阈值</div>
                          <div className="setting-row-desc">
                            低于阈值、超时或命中破坏性指令（<code className="mono">rm -rf / del / reg add / curl | sh</code>）时始终安全回退人工审批
                          </div>
                        </div>
                        <GlisseSegmented<'0.9' | '0.8' | '0.7'>
                          value={
                            decisionModelSettings.minConfidence >= 0.88
                              ? '0.9'
                              : decisionModelSettings.minConfidence >= 0.75
                                ? '0.8'
                                : '0.7'
                          }
                          onChange={(v) => updateDecisionModelConfig({ minConfidence: Number(v) })}
                          options={[
                            { value: '0.9', label: '严格 90%' },
                            { value: '0.8', label: '均衡 80%' },
                            { value: '0.7', label: '宽松 70%' },
                          ]}
                        />
                      </div>
                    )}
                  </>
                )}

                {/* Section 3: Persistent Allowlist / Denylist Rules */}
                <div className="settings-section-label" style={{ marginTop: 22 }}>
                  持久化审批规则（白名单 / 黑名单）
                </div>

                <div className="rules-editor-box">
                  <div className="rules-add-row">
                    <div style={{ width: 82, flexShrink: 0 }}>
                      <QuietSelect<'allow' | 'deny'>
                        value={newRuleAction}
                        options={RULE_ACTION_OPTIONS}
                        onChange={setNewRuleAction}
                      />
                    </div>
                    <div style={{ width: 112, flexShrink: 0 }}>
                      <QuietSelect<string>
                        value={newRuleTool}
                        options={RULE_TOOL_OPTIONS}
                        onChange={setNewRuleTool}
                      />
                    </div>
                    <input
                      type="text"
                      className="provider-input mono rules-pattern-input"
                      placeholder={
                        newRuleTool === 'run_command'
                          ? '命令前缀，如 pnpm test 或 git commit'
                          : '可选路径前缀，如 src/（留空匹配全部）'
                      }
                      value={newRulePattern}
                      onChange={(e) => setNewRulePattern(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleAddRule();
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="btn-subtle rules-add-btn"
                      disabled={newRuleTool === 'run_command' && !newRulePattern.trim()}
                      onClick={handleAddRule}
                    >
                      <Plus size={13} strokeWidth={1.8} />
                      <span>添加</span>
                    </button>
                  </div>

                  {approvalRules.length === 0 ? (
                    <div className="rules-empty-hint">
                      暂无持久化规则。审批时点击「始终允许」，或在此手动添加白名单 / 黑名单前缀。
                    </div>
                  ) : (
                    <div className="rules-list">
                      {approvalRules.map((rule) => (
                        <div key={rule.id} className="rule-row">
                          <div className="rule-row-left">
                            <span className={`approval-pill ${rule.action === 'allow' ? 'ok' : 'danger'}`}>
                              {rule.action === 'allow' ? '允许' : '拒绝'}
                            </span>
                            <span className="mono rule-tool-name">{rule.toolName}</span>
                            {rule.pattern && (
                              <span className="approval-cmd truncate">{rule.pattern}</span>
                            )}
                          </div>
                          <button
                            type="button"
                            className="icon-btn"
                            style={{ width: 24, height: 24 }}
                            title="删除此规则"
                            onClick={() => removeApprovalRule(rule.id)}
                          >
                            <Trash2 size={13} strokeWidth={1.6} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Section 4: Automatic Conversation Title Generation */}
                <div className="settings-section-label" style={{ marginTop: 22 }}>
                  <Sparkles size={12.5} strokeWidth={1.7} />
                  <span>会话标题自动生成</span>
                </div>

                <div className="setting-row" style={{ borderTop: 'none', paddingTop: 4 }}>
                  <div>
                    <div className="setting-row-title">自动生成时机</div>
                    <div className="setting-row-desc">
                      手动重命名后的会话将被锁定，不再被自动覆盖（除非主动点击「AI 生成标题」或输入 <code className="mono">/title</code>）
                    </div>
                  </div>
                  <GlisseSegmented<TitleGenerationTiming>
                    value={titleGenSettings.timing}
                    onChange={(timing) => updateTitleGenerationConfig({ timing })}
                    options={[
                      { value: 'off', label: '关闭' },
                      { value: 'first_turn', label: '仅首轮' },
                      { value: 'every_n_turns', label: '每 N 轮' },
                      { value: 'every_turn', label: '每轮更新' },
                    ]}
                  />
                </div>

                {titleGenSettings.timing === 'every_n_turns' && (
                  <div className="setting-row">
                    <div>
                      <div className="setting-row-title">更新间隔轮数 (N)</div>
                      <div className="setting-row-desc">
                        首轮对话结束后先生成初始标题，之后每新增 {titleGenSettings.everyNTurns} 轮对话自动精炼一次
                      </div>
                    </div>
                    <div className="quiet-stepper" role="group" aria-label="每 N 轮更新间隔">
                      <button
                        type="button"
                        className="quiet-stepper-btn"
                        disabled={titleGenSettings.everyNTurns <= 2}
                        title="减少轮数"
                        onClick={() =>
                          updateTitleGenerationConfig({
                            everyNTurns: Math.max(2, titleGenSettings.everyNTurns - 1),
                          })
                        }
                      >
                        <Minus size={12.5} strokeWidth={1.8} />
                      </button>
                      <span className="quiet-stepper-value mono">
                        每 {titleGenSettings.everyNTurns} 轮
                      </span>
                      <button
                        type="button"
                        className="quiet-stepper-btn"
                        disabled={titleGenSettings.everyNTurns >= 20}
                        title="增加轮数"
                        onClick={() =>
                          updateTitleGenerationConfig({
                            everyNTurns: Math.min(20, titleGenSettings.everyNTurns + 1),
                          })
                        }
                      >
                        <Plus size={12.5} strokeWidth={1.8} />
                      </button>
                    </div>
                  </div>
                )}

                <div className="setting-row">
                  <div>
                    <div className="setting-row-title">标题生成模型</div>
                    <div className="setting-row-desc">
                      同时用于自动生成与手动触发「AI 生成标题」；推荐选用轻量低延迟模型（自动关闭深度思考）
                    </div>
                  </div>
                  <div style={{ width: 224, flexShrink: 0 }}>
                    <QuietSelect<string>
                      value={titleGenSettings.modelId}
                      options={decisionModelOptions}
                      onChange={(modelId) => updateTitleGenerationConfig({ modelId })}
                    />
                  </div>
                </div>

                <div className="setting-row">
                  <div>
                    <div className="setting-row-title">自定义系统提示词</div>
                    <div className="setting-row-desc">
                      集中管理自动标题生成、自主任务、自由对话、上下文压缩与安全决策提示词
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn-subtle"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}
                    onClick={() => setSettingsTab('prompts')}
                  >
                    <span>前往提示词管理</span>
                    <ChevronRight size={13.5} strokeWidth={1.6} />
                  </button>
                </div>

                {/* Section 5: Interaction & Display Preferences */}
                <div className="settings-section-label" style={{ marginTop: 22 }}>
                  对话与交互行为
                </div>

                <div className="setting-row" style={{ borderTop: 'none', paddingTop: 4 }}>
                  <div>
                    <div className="setting-row-title">回复呈现方式</div>
                    <div className="setting-row-desc">流式输出采用逐块去雾显现；非流式采用聚光灯瀑布逐段浮现</div>
                  </div>
                  <GlisseSegmented<OutputMode>
                    value={settings.outputMode}
                    onChange={setOutputMode}
                    options={[
                      { value: 'stream', label: '流式显现' },
                      { value: 'waterfall', label: '瀑布浮现' },
                    ]}
                  />
                </div>

                <div className="setting-row">
                  <div>
                    <div className="setting-row-title">方案审阅策略（Plan Review）</div>
                    <div className="setting-row-desc">
                      输入 <code className="mono">/plan</code> 生成实施计划后是否等待确认再执行
                    </div>
                  </div>
                  <GlisseSegmented<PlanReviewPolicy>
                    value={settings.planReviewPolicy}
                    onChange={setPlanReviewPolicy}
                    options={[
                      { value: 'always_ask', label: '始终询问' },
                      { value: 'auto_proceed', label: '自动推进' },
                    ]}
                  />
                </div>

                <div className="setting-row">
                  <div>
                    <div className="setting-row-title">排队消息行为</div>
                    <div className="setting-row-desc">Agent 执行期间追加消息时的投递时机</div>
                  </div>
                  <GlisseSegmented<QueueBehavior>
                    value={settings.queueBehavior}
                    onChange={setQueueBehavior}
                    options={[
                      { value: 'queue', label: '队列等待' },
                      { value: 'interrupt', label: '立即插队' },
                    ]}
                  />
                </div>

                <div className="setting-row">
                  <div>
                    <div className="setting-row-title">外部链接打开方式</div>
                    <div className="setting-row-desc">
                      始终调用系统默认浏览器打开；若检测到伪装域名或非安全协议，任何模式均会弹窗提醒
                    </div>
                  </div>
                  <GlisseSegmented<LinkOpenPolicy>
                    value={linkOpenPolicy}
                    onChange={setLinkOpenPolicy}
                    options={[
                      { value: 'ask', label: '安全提示' },
                      { value: 'direct', label: '直接打开' },
                    ]}
                  />
                </div>

                {trustedLinkDomains.length > 0 && (
                  <div className="setting-row">
                    <div>
                      <div className="setting-row-title">已信任的外部域名</div>
                      <div className="setting-row-desc">以下域名将直接通过系统浏览器打开，点击可移除</div>
                      <div className="trusted-domains-list">
                        {trustedLinkDomains.map((domain) => (
                          <button
                            key={domain}
                            type="button"
                            className="trusted-domain-chip mono"
                            title={`移除对 ${domain} 的信任`}
                            onClick={() => removeTrustedLinkDomain(domain)}
                          >
                            <span>{domain}</span>
                            <X size={11} strokeWidth={2} />
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                <div className="setting-row">
                  <div>
                    <div className="setting-row-title">底部本地工程条</div>
                    <div className="setting-row-desc">仅在绑定本地代码仓库时于输入浮岛底部显示分支、沙盒状态与上下文占比</div>
                  </div>
                  <GlisseSegmented<'show' | 'hide'>
                    value={settings.showEnvBar ? 'show' : 'hide'}
                    onChange={(v) => setShowEnvBar(v === 'show')}
                    options={[
                      { value: 'show', label: '显示' },
                      { value: 'hide', label: '隐藏' },
                    ]}
                  />
                </div>
              </>
            )}

            {settingsTab === 'providers' && (
              <div className="pm-layout">
                {/* Left Provider List Column */}
                <div className="pm-list-col">
                  <div className="pm-list-head">
                    <span>供应商</span>
                    <span className="mono">
                      {enabledProvidersCount}/{providers.length} 已启用
                    </span>
                  </div>

                  <div className="pm-list-scroll-wrap">
                    <div className="pm-list-scroll" ref={pmListScrollRef}>
                      {providers.map((p) => {
                        const active = !addingProvider && activeProvider?.id === p.id;
                        const count = enabledCountByProvider.get(p.id) ?? 0;
                        return (
                          <button
                            key={p.id}
                            type="button"
                            className={`pm-provider-item${active ? ' active' : ''}`}
                            onClick={() => {
                              setAddingProvider(false);
                              setSelectedProviderId(p.id);
                              setModelSearch('');
                              setModelFilter('all');
                              setAddingManualModel(false);
                              if (pmDetailScrollRef.current) {
                                pmDetailScrollRef.current.scrollTop = 0;
                              }
                            }}
                          >
                            <div className="pm-provider-left">
                              <ProviderBrandIcon
                                provider={p.id}
                                name={p.name}
                                colored={active || p.hasStoredSecret}
                              />
                              <div style={{ minWidth: 0, flex: 1 }}>
                                <div className="pm-provider-name truncate">{p.name}</div>
                                <div className="pm-provider-sub truncate">
                                  {p.authMode === 'none'
                                    ? `本地端点 · ${count} 模型`
                                    : p.hasStoredSecret
                                      ? `已配置 · ${count} 模型`
                                      : '待配置'}
                                </div>
                              </div>
                            </div>
                            <span className={`pm-status-dot${p.hasStoredSecret ? ' ready' : ''}`} />
                          </button>
                        );
                      })}
                    </div>
                    <div className="pm-scroll-fade top" aria-hidden="true" />
                    <div className="pm-scroll-fade bottom" aria-hidden="true" />
                  </div>

                  <div className="pm-add-footer">
                    <button
                      type="button"
                      className={`pm-add-provider-btn${addingProvider ? ' active' : ''}`}
                      onClick={openAddProviderView}
                    >
                      <Plus size={13.5} strokeWidth={1.7} />
                      添加供应商
                    </button>
                  </div>
                </div>

                {/* Right Column: Add Provider Workspace OR Active Provider Detail */}
                {addingProvider ? (
                  <div className="pm-detail-scroll-wrap">
                    <div className="pm-detail-col" ref={pmDetailScrollRef}>
                    <div className="pm-detail-header">
                      <div className="pm-detail-title">
                        <div className="pm-create-icon">
                          <Plus size={16} strokeWidth={1.8} />
                        </div>
                        <div style={{ minWidth: 0 }}>
                          <h4>添加供应商</h4>
                          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                            选择常用模板一键填充，或配置任意 OpenAI / Anthropic / Gemini 兼容端点
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() => setAddingProvider(false)}
                      >
                        返回
                      </button>
                    </div>

                    <section className="pm-section">
                      <div className="pm-section-head">
                        <span className="pm-step-title">
                          <span className="pm-step-badge">1</span>
                          快速选择模板
                        </span>
                      </div>
                      <div className="pm-preset-grid">
                        {modelsDevPresets.map((preset) => (
                          <button
                            key={preset.id}
                            type="button"
                            className={`pm-preset-chip${selectedPresetId === preset.id ? ' active' : ''}`}
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                            onClick={() => applyPreset(preset)}
                          >
                            {preset.id !== 'custom' && (
                              <ProviderBrandIcon
                                provider={preset.id}
                                name={preset.name}
                                colored={selectedPresetId === preset.id}
                              />
                            )}
                            <span>{preset.label}</span>
                            {preset.modelCount ? (
                              <span className="mono" style={{ fontSize: 10.5, opacity: 0.65 }}>
                                {preset.modelCount}
                              </span>
                            ) : null}
                          </button>
                        ))}
                      </div>
                    </section>

                    <section className="pm-section">
                      <div className="pm-section-head">
                        <span className="pm-step-title">
                          <span className="pm-step-badge">2</span>
                          端点与认证信息
                        </span>
                      </div>
                      <div className="pm-create-form">
                        <div className="provider-field-grid">
                          <div className="provider-field">
                            <label>供应商名称</label>
                            <input
                              className="provider-input"
                              type="text"
                              placeholder="如 OpenRouter / 公司内网网关"
                              value={newProvName}
                              onChange={(e) => {
                                setNewProvName(e.target.value);
                                setSelectedPresetId('custom');
                              }}
                            />
                          </div>
                          <div className="provider-field">
                            <label>接口协议</label>
                            <QuietSelect
                              value={newProvProtocol}
                              options={PROTOCOL_OPTIONS}
                              onChange={setNewProvProtocol}
                              ariaLabel="选择接口协议规范"
                            />
                          </div>
                        </div>

                        <div className="provider-field">
                          <label>API Base URL</label>
                          <input
                            className="provider-input mono"
                            type="text"
                            placeholder="https://openrouter.ai/api/v1"
                            value={newProvUrl}
                            onChange={(e) => setNewProvUrl(e.target.value)}
                          />
                        </div>

                        <div className="provider-field">
                          <label>
                            API Key
                            <span style={{ color: 'var(--text-muted)', marginLeft: 6 }}>
                              {selectedPresetId === 'ollama' ? '（本地服务可留空）' : '（可选，填后可直接拉取模型）'}
                            </span>
                          </label>
                          <div className="pm-key-input-wrap">
                            <input
                              className="provider-input mono"
                              type={showNewProvKey ? 'text' : 'password'}
                              placeholder="sk-..."
                              value={newProvKey}
                              onChange={(e) => setNewProvKey(e.target.value)}
                            />
                            <button
                              type="button"
                              className="pm-eye-btn"
                              title={showNewProvKey ? '隐藏密钥' : '显示密钥'}
                              onClick={() => setShowNewProvKey((v) => !v)}
                            >
                              {showNewProvKey ? <EyeOff size={13.5} strokeWidth={1.5} /> : <Eye size={13.5} strokeWidth={1.5} />}
                            </button>
                          </div>
                        </div>
                      </div>
                    </section>

                    <div className="pm-create-actions">
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() => setAddingProvider(false)}
                      >
                        取消
                      </button>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <button
                          type="button"
                          className="btn-subtle"
                          disabled={!newProvName.trim() || creatingProvider}
                          onClick={() => void handleCreateCustomProvider(false)}
                        >
                          仅添加
                        </button>
                        <button
                          type="button"
                          className="btn-primary"
                          disabled={!newProvName.trim() || !newProvUrl.trim() || creatingProvider}
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                          onClick={() => void handleCreateCustomProvider(true)}
                        >
                          <RefreshCw
                            size={13}
                            strokeWidth={1.8}
                            className={creatingProvider ? 'ctx-ico-spin' : undefined}
                          />
                          添加并拉取模型
                        </button>
                      </div>
                    </div>
                    </div>
                    <div className="pm-scroll-fade top detail" aria-hidden="true" />
                    <div className="pm-scroll-fade bottom detail" aria-hidden="true" />
                  </div>
                ) : (
                  activeProvider && (
                    <div className="pm-detail-scroll-wrap">
                      <div className="pm-detail-col" ref={pmDetailScrollRef}>
                    <div className="pm-detail-header">
                      <div className="pm-detail-title">
                        <ProviderBrandIcon provider={activeProvider.id} name={activeProvider.name} colored />
                        <div style={{ minWidth: 0 }}>
                          <h4 className="truncate">{activeProvider.name}</h4>
                          <span className="provider-protocol-tag">{activeProvider.protocol}</span>
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={activeProvider.enabled}
                          className={`quiet-switch${activeProvider.enabled ? ' on' : ''}`}
                          title={activeProvider.enabled ? '停用此供应商' : '启用此供应商'}
                          onClick={async () => {
                            updateProviderDraft(activeProvider.id, { enabled: !activeProvider.enabled });
                            await saveProviderToDesktop(activeProvider.id);
                          }}
                        />
                        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                          {activeProvider.enabled ? '已启用' : '已停用'}
                        </span>
                        {activeProvider.isCustom && (() => {
                          const key = `del-prov:${activeProvider.id}`;
                          const confirming = confirmDangerKey === key;
                          return (
                            <button
                              type="button"
                              className={confirming ? 'btn-danger-subtle' : 'canvas-icon-btn'}
                              style={confirming ? { height: 28, padding: '0 9px', fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 } : undefined}
                              title={confirming ? '再次点击确认删除自定义供应商' : '删除自定义供应商'}
                              onClick={async () => {
                                if (!confirming) {
                                  setConfirmDangerKey(key);
                                  return;
                                }
                                setConfirmDangerKey(null);
                                const id = activeProvider.id;
                                await deleteProvider(id);
                                setSelectedProviderId(providers.find((p) => p.id !== id)?.id ?? '');
                              }}
                            >
                              <Trash2 size={confirming ? 12.5 : 14} strokeWidth={1.6} />
                              {confirming && <span>确认删除</span>}
                            </button>
                          );
                        })()}
                      </div>
                    </div>

                    {/* Step 1: Connection & Key */}
                    <section className="pm-section">
                      <div className="pm-section-head">
                        <span className="pm-step-title">
                          <span className="pm-step-badge">1</span>
                          连接与密钥
                        </span>
                        {activeProvider.hasStoredSecret && (
                          <span className="pm-status-pill ok">
                            <Check size={11.5} strokeWidth={2.2} />
                            密钥已安全存储
                          </span>
                        )}
                      </div>

                      <div className="pm-key-row">
                        <div className="pm-key-input-wrap">
                          <input
                            className="provider-input mono"
                            type={showKeyText ? 'text' : 'password'}
                            value={keyDrafts[activeProvider.id] ?? ''}
                            placeholder={
                              activeProvider.hasStoredSecret
                                ? '已安全保存，输入新密钥可覆盖'
                                : '输入 API Key（sk-...）'
                            }
                            onChange={(e) =>
                              setKeyDrafts((prev) => ({ ...prev, [activeProvider.id]: e.target.value }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                                e.preventDefault();
                                void handleSaveProvider();
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="pm-eye-btn"
                            title={showKeyText ? '隐藏密钥' : '显示密钥'}
                            onClick={() => setShowKeyText((v) => !v)}
                          >
                            {showKeyText ? <EyeOff size={13.5} strokeWidth={1.5} /> : <Eye size={13.5} strokeWidth={1.5} />}
                          </button>
                        </div>

                        <button type="button" className="btn-subtle" onClick={() => void handleSaveProvider()}>
                          {savedNoticeId === activeProvider.id ? (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--status-success)' }}>
                              <Check size={12.5} strokeWidth={2.2} /> 已保存
                            </span>
                          ) : (
                            '保存连接'
                          )}
                        </button>

                        {activeProvider.hasStoredSecret && (() => {
                          const key = `clear-key:${activeProvider.id}`;
                          const confirming = confirmDangerKey === key;
                          return (
                            <button
                              type="button"
                              className={confirming ? 'btn-danger-subtle' : 'btn-ghost'}
                              onClick={async () => {
                                if (!confirming) {
                                  setConfirmDangerKey(key);
                                  return;
                                }
                                setConfirmDangerKey(null);
                                await deleteProviderSecret(activeProvider.id);
                                setSyncStatus((prev) => {
                                  const next = { ...prev };
                                  delete next[activeProvider.id];
                                  return next;
                                });
                              }}
                            >
                              {confirming ? '确认清除？' : '清除密钥'}
                            </button>
                          );
                        })()}
                      </div>

                      <button
                        type="button"
                        className="pm-adv-toggle"
                        onClick={() => setAdvancedOpen((v) => !v)}
                      >
                        {advancedOpen ? <ChevronDown size={13} strokeWidth={1.7} /> : <ChevronRight size={13} strokeWidth={1.7} />}
                        高级端点设置
                      </button>

                      {advancedOpen && (
                        <div className="provider-field-grid">
                          <div className="provider-field">
                            <label>API Base URL</label>
                            <input
                              className="provider-input mono"
                              type="text"
                              value={activeProvider.baseUrl ?? ''}
                              placeholder="https://api.example.com/v1"
                              onChange={(e) =>
                                updateProviderDraft(activeProvider.id, { baseUrl: e.target.value })
                              }
                              onBlur={() => {
                                void saveProviderToDesktop(activeProvider.id);
                              }}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                                  e.preventDefault();
                                  void handleSaveProvider();
                                }
                              }}
                            />
                          </div>
                          <div className="provider-field">
                            <label>协议规范</label>
                            <QuietSelect
                              value={activeProvider.protocol}
                              options={PROTOCOL_OPTIONS}
                              ariaLabel="选择接口协议规范"
                              onChange={(protocol) => {
                                updateProviderDraft(activeProvider.id, { protocol });
                                void saveProviderToDesktop(activeProvider.id);
                              }}
                            />
                          </div>
                        </div>
                      )}
                    </section>

                    {/* Step 2: Verify Connection & Fetch Cloud Models */}
                    <section className="pm-section">
                      <div className="pm-section-head">
                        <span className="pm-step-title">
                          <span className="pm-step-badge">2</span>
                          验证连接与拉取模型
                        </span>
                      </div>
                      <div className="pm-sync-row">
                        <button
                          type="button"
                          className="btn-primary"
                          disabled={Boolean(syncingId)}
                          title={
                            syncingId && syncingId !== activeProvider.id
                              ? '另一个供应商正在同步模型，请稍候'
                              : undefined
                          }
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                          onClick={() => void handleSyncModels()}
                        >
                          <RefreshCw
                            size={13}
                            strokeWidth={1.8}
                            className={syncingId === activeProvider.id ? 'ctx-ico-spin' : undefined}
                          />
                          {syncingId === activeProvider.id ? '正在拉取云端模型…' : '验证并拉取模型'}
                        </button>

                        {(syncStatus[activeProvider.id]?.latencyMs ?? activeProvider.lastLatencyMs) !== undefined && (
                          <span
                            className={`pm-status-pill${
                              syncStatus[activeProvider.id]?.ok === false ? ' err' : ' ok'
                            }`}
                          >
                            {syncStatus[activeProvider.id]?.latencyMs ?? activeProvider.lastLatencyMs} ms
                          </span>
                        )}

                        <span className="pm-status-pill">
                          共 {providerModels.length} 个 · 已启用 {enabledCountForProvider} 个
                        </span>
                      </div>
                      {syncStatus[activeProvider.id] && !syncStatus[activeProvider.id]!.ok && (
                        <div className="pm-sync-error" role="alert">
                          {formatSyncErrorDisplay(syncStatus[activeProvider.id]!.message)}
                        </div>
                      )}
                    </section>

                    {/* Step 3: Available Models */}
                    <section className="pm-section">
                      <div className="pm-section-head">
                        <span className="pm-step-title">
                          <span className="pm-step-badge">3</span>
                          可用模型
                        </span>
                        <button
                          type="button"
                          className="btn-ghost"
                          style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                          onClick={() => setAddingManualModel((v) => !v)}
                        >
                          <Plus size={12.5} strokeWidth={1.7} />
                          手动添加模型
                        </button>
                      </div>

                      {addingManualModel && (
                        <div className="pm-inline-form">
                          <div className="provider-field-grid">
                            <input
                              className="provider-input mono"
                              type="text"
                              placeholder="模型 ID（如 deepseek-reasoner）"
                              value={manualModelId}
                              onChange={(e) => setManualModelId(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                                  e.preventDefault();
                                  void handleAddManualModel();
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setAddingManualModel(false);
                                }
                              }}
                            />
                            <input
                              className="provider-input"
                              type="text"
                              placeholder="展示名称（可选）"
                              value={manualModelName}
                              onChange={(e) => setManualModelName(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                                  e.preventDefault();
                                  void handleAddManualModel();
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setAddingManualModel(false);
                                }
                              }}
                            />
                          </div>
                          <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                            <button type="button" className="btn-ghost" onClick={() => setAddingManualModel(false)}>
                              取消
                            </button>
                            <button
                              type="button"
                              className="btn-primary"
                              disabled={!manualModelId.trim()}
                              onClick={() => void handleAddManualModel()}
                            >
                              添加并启用
                            </button>
                          </div>
                        </div>
                      )}

                      <div className="pm-filter-bar">
                        <div className="pm-search-wrap">
                          <Search size={13} strokeWidth={1.6} />
                          <input
                            className="provider-input"
                            type="text"
                            placeholder="搜索模型名称或 ID…"
                            value={modelSearch}
                            onChange={(e) => setModelSearch(e.target.value)}
                          />
                        </div>
                        <div className="pm-filter-pills">
                          {(
                            [
                              ['all', '全部'],
                              ['enabled', `已启用 (${enabledCountForProvider})`],
                              ['vision', '视觉'],
                              ['reasoning', '思考'],
                              ['tools', '工具'],
                            ] as [ModelFilter, string][]
                          ).map(([fId, label]) => (
                            <button
                              key={fId}
                              type="button"
                              className={`pm-filter-pill${modelFilter === fId ? ' active' : ''}`}
                              onClick={() => setModelFilter(fId)}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="pm-model-list">
                        {filteredProviderModels.length === 0 ? (
                          <div style={{ padding: '16px 8px', textAlign: 'center', fontSize: 12.5, color: 'var(--text-muted)' }}>
                            暂无匹配模型，点击上方「验证并拉取模型」同步云端列表或手动添加
                          </div>
                        ) : (
                          filteredProviderModels.map((m) => {
                            const isEnabled = m.enabled !== false;
                            return (
                              <div key={m.id} className={`pm-model-row${isEnabled ? ' enabled' : ''}`}>
                                <div className="pm-model-main">
                                  <button
                                    type="button"
                                    role="switch"
                                    aria-checked={isEnabled}
                                    className={`quiet-switch${isEnabled ? ' on' : ''}`}
                                    onClick={() => void setModelEnabled(activeProvider.id, m.id, !isEnabled)}
                                  />
                                  <div className="pm-model-info">
                                    <span className="pm-model-title truncate">{m.displayName}</span>
                                    <span className="pm-model-id mono truncate">{m.id}</span>
                                  </div>
                                </div>
                                <div className="pm-model-tags">
                                  {m.capabilities.reasoning && <span className="provider-protocol-tag">思考</span>}
                                  {m.capabilities.vision && <span className="provider-protocol-tag">视觉</span>}
                                  <span className="provider-protocol-tag">{m.contextLabel}</span>
                                  {m.source === 'manual' && (() => {
                                    const key = `del-model:${activeProvider.id}:${m.id}`;
                                    const confirming = confirmDangerKey === key;
                                    return (
                                      <button
                                        type="button"
                                        className={confirming ? 'btn-danger-subtle' : 'canvas-icon-btn'}
                                        style={confirming ? { height: 24, padding: '0 7px', fontSize: 11 } : { width: 24, height: 24 }}
                                        title={confirming ? '再次点击确认删除该模型' : '删除手动添加的模型'}
                                        onClick={() => {
                                          if (!confirming) {
                                            setConfirmDangerKey(key);
                                            return;
                                          }
                                          setConfirmDangerKey(null);
                                          void removeModel(activeProvider.id, m.id);
                                        }}
                                      >
                                        {confirming ? '确认' : <Trash2 size={12.5} strokeWidth={1.5} />}
                                      </button>
                                    );
                                  })()}
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </section>
                      </div>
                      <div className="pm-scroll-fade top detail" aria-hidden="true" />
                      <div className="pm-scroll-fade bottom detail" aria-hidden="true" />
                    </div>
                  )
                )}
              </div>
            )}

            {settingsTab === 'search' && <SearchSettingsTab settingsOpen={settingsOpen} />}

            {settingsTab === 'prompts' && <PromptsSettingsTab settingsOpen={settingsOpen} />}

            {settingsTab === 'skills' && <SkillsSettingsTab settingsOpen={settingsOpen} />}

            {settingsTab === 'mcp' && <McpSettingsTab settingsOpen={settingsOpen} />}
            </div>
            <div className="pm-scroll-fade top body" aria-hidden="true" />
            <div className="pm-scroll-fade bottom body" aria-hidden="true" />
          </div>
        </div>
      </div>
  );
}
