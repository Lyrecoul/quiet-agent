import { useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  KeyRound,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Trash2,
  Type,
  X,
} from 'lucide-react';
import {
  PERMISSION_PRESET_META,
  type ModelsDevProviderPreset,
  type OutputMode,
  type PlanReviewPolicy,
  type ProseFontId,
  type ProviderProtocol,
  type QueueBehavior,
  type ReadingMeasureId,
  type ThemeId,
} from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { useSmoothWheelScroll } from '../hooks/useQuietScroll';
import { GlisseSegmented } from './GlisseSegmented';
import { QuietSelect, type QuietSelectOption } from './QuietSelect';
import { ProviderBrandIcon } from './icons/BrandAndProviderIcons';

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

type ModelFilter = 'all' | 'enabled' | 'vision' | 'reasoning' | 'tools';

export function SettingsModal() {
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const settingsTab = useAppStore((s) => s.settingsTab);
  const settings = useAppStore((s) => s.settings);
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
  const setOutputMode = useAppStore((s) => s.setOutputMode);
  const setPlanReviewPolicy = useAppStore((s) => s.setPlanReviewPolicy);
  const setQueueBehavior = useAppStore((s) => s.setQueueBehavior);
  const setShowEnvBar = useAppStore((s) => s.setShowEnvBar);
  const setActivePopover = useAppStore((s) => s.setActivePopover);
  const updateProviderDraft = useAppStore((s) => s.updateProviderDraft);
  const saveProviderToDesktop = useAppStore((s) => s.saveProviderToDesktop);
  const addCustomProvider = useAppStore((s) => s.addCustomProvider);
  const deleteProvider = useAppStore((s) => s.deleteProvider);
  const deleteProviderSecret = useAppStore((s) => s.deleteProviderSecret);
  const syncProviderModels = useAppStore((s) => s.syncProviderModels);
  const setModelEnabled = useAppStore((s) => s.setModelEnabled);
  const addManualModel = useAppStore((s) => s.addManualModel);
  const removeModel = useAppStore((s) => s.removeModel);

  const [selectedProviderId, setSelectedProviderId] = useState<string>('deepseek');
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

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const pmListScrollRef = useRef<HTMLDivElement | null>(null);
  const pmDetailScrollRef = useRef<HTMLDivElement | null>(null);
  useSmoothWheelScroll(bodyRef, { rebindKey: settingsTab });
  useSmoothWheelScroll(pmListScrollRef, {
    isSidebarFade: true,
    rebindKey: `${settingsTab}-${settingsOpen}-${providers.length}`,
  });
  useSmoothWheelScroll(pmDetailScrollRef, { rebindKey: `${settingsTab}-${settingsOpen}-${addingProvider}` });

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

  const headerTitle =
    settingsTab === 'appearance'
      ? '外观与排版'
      : settingsTab === 'general'
        ? 'Agent 与权限'
        : '模型提供方';

  const handleSaveProvider = async () => {
    if (!activeProvider) return;
    const entered = keyDrafts[activeProvider.id]?.trim();
    await saveProviderToDesktop(activeProvider.id, entered);
    if (entered) {
      setKeyDrafts((prev) => ({ ...prev, [activeProvider.id]: '' }));
    }
    setSavedNoticeId(activeProvider.id);
    setTimeout(() => setSavedNoticeId((cur) => (cur === activeProvider.id ? null : cur)), 1600);
  };

  const handleSyncModels = async () => {
    if (!activeProvider || syncingId) return;
    setSyncingId(activeProvider.id);
    const entered = keyDrafts[activeProvider.id]?.trim();
    await saveProviderToDesktop(activeProvider.id, entered);
    if (entered) {
      setKeyDrafts((prev) => ({ ...prev, [activeProvider.id]: '' }));
    }
    const res = await syncProviderModels(activeProvider.id);
    setSyncStatus((prev) => ({ ...prev, [activeProvider.id]: res }));
    setSyncingId(null);
  };

  const handleRefreshModelsDev = async () => {
    if (refreshingCatalog) return;
    setRefreshingCatalog(true);
    setCatalogNotice(null);
    try {
      const res = await refreshModelsDevCatalog();
      setCatalogNotice({
        ok: res.ok,
        text: res.ok ? `已更新 ${res.providerCount} 个供应商预设` : res.message,
      });
      if (res.ok) {
        setTimeout(() => setCatalogNotice((cur) => (cur?.ok ? null : cur)), 2800);
      }
    } finally {
      setRefreshingCatalog(false);
    }
  };

  const openAddProviderView = () => {
    const preset = modelsDevPresets[0]!;
    setSelectedPresetId(preset.id);
    setNewProvName(preset.name);
    setNewProvUrl(preset.baseUrl);
    setNewProvProtocol(preset.protocol);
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
        const res = await syncProviderModels(created.id);
        setSyncStatus((prev) => ({ ...prev, [created.id]: res }));
        setSyncingId(null);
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

  return (
    <div
      className={`modal-backdrop${settingsOpen ? ' open' : ''}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) closeSettings();
      }}
    >
      <div
        className="settings-modal"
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

          <div className="settings-nav-group">模型接入</div>
          <button
            type="button"
            className={`nav-item${settingsTab === 'providers' ? ' active' : ''}`}
            onClick={() => setSettingsTab('providers')}
          >
            <KeyRound size={15} strokeWidth={1.5} />
            模型提供方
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
              <button type="button" className="canvas-icon-btn" onClick={closeSettings}>
                <X size={16} strokeWidth={1.6} />
              </button>
            </div>
          </div>

          <div
            className={`settings-body${settingsTab === 'providers' ? ' providers-body' : ''}`}
            ref={bodyRef}
          >
            {settingsTab === 'appearance' && (
              <>
                <div className="preview-frame">
                  <div className="preview-paper">
                    <div className="preview-meta">
                      <span>实时排版预览</span>
                      <span className="mono">15.5 px · 1.75 · {MEASURE_LABELS[settings.readingMeasure]}</span>
                    </div>
                    <h3 className="preview-heading">留一点空白</h3>
                    <p className="preview-body">
                      思考可以很安静。打开一页纸，把繁琐交给 Agent，让文字和想法慢慢成为自己的形状。Quiet words,
                      written slowly.
                    </p>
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
              </>
            )}

            {settingsTab === 'general' && (
              <>
                <div className="setting-row" style={{ borderTop: 'none', paddingTop: 4 }}>
                  <div>
                    <div className="setting-row-title">全局权限预设</div>
                    <div className="setting-row-desc">决定 Agent 在文件写入、终端命令和本地工具上的自主程度</div>
                  </div>
                  <button
                    type="button"
                    className="btn-subtle"
                    onClick={() => {
                      closeSettings();
                      setTimeout(() => setActivePopover('permission'), 180);
                    }}
                  >
                    {PERMISSION_PRESET_META[settings.permissionPreset].label} ⌄
                  </button>
                </div>

                <div className="setting-row">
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
                    <div className="setting-row-title">底部本地工程条</div>
                    <div className="setting-row-desc">仅在绑定本地代码仓库时于输入浮岛底部显示分支与上下文占比</div>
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
                        const count = models.filter((m) => m.providerId === p.id && m.enabled !== false).length;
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
                ) : (
                  activeProvider && (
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
                        {activeProvider.isCustom && (
                          <button
                            type="button"
                            className="canvas-icon-btn"
                            title="删除自定义供应商"
                            onClick={async () => {
                              const id = activeProvider.id;
                              await deleteProvider(id);
                              setSelectedProviderId(providers.find((p) => p.id !== id)?.id ?? '');
                            }}
                          >
                            <Trash2 size={14} strokeWidth={1.5} />
                          </button>
                        )}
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

                        {activeProvider.hasStoredSecret && (
                          <button
                            type="button"
                            className="btn-ghost"
                            onClick={async () => {
                              await deleteProviderSecret(activeProvider.id);
                              setSyncStatus((prev) => {
                                const next = { ...prev };
                                delete next[activeProvider.id];
                                return next;
                              });
                            }}
                          >
                            清除密钥
                          </button>
                        )}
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
                          disabled={syncingId === activeProvider.id}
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
                            />
                            <input
                              className="provider-input"
                              type="text"
                              placeholder="展示名称（可选）"
                              value={manualModelName}
                              onChange={(e) => setManualModelName(e.target.value)}
                            />
                          </div>
                          <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                            <button type="button" className="btn-ghost" onClick={() => setAddingManualModel(false)}>
                              取消
                            </button>
                            <button type="button" className="btn-primary" onClick={() => void handleAddManualModel()}>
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
                                  {m.source === 'manual' && (
                                    <button
                                      type="button"
                                      className="canvas-icon-btn"
                                      style={{ width: 24, height: 24 }}
                                      title="删除手动添加的模型"
                                      onClick={() => void removeModel(activeProvider.id, m.id)}
                                    >
                                      <Trash2 size={12.5} strokeWidth={1.5} />
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </section>
                  </div>
                  )
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
