import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  Play,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import {
  DEFAULT_GROK_SEARCH_MODEL,
  DEFAULT_GROK_SEARCH_URL,
  DEFAULT_GROK_SYSTEM_PROMPT,
  DEFAULT_JINA_SCRAPE_URL,
  DEFAULT_JINA_SEARCH_URL,
  DEFAULT_KIMI_SEARCH_BASE_URL,
  DEFAULT_SEARCH_COMMON_OPTIONS,
  DEFAULT_WEB_SEARCH_SETTINGS,
  GLOBAL_KIMI_SEARCH_BASE_URL,
  isSearchProviderReady,
  SEARCH_PROVIDER_META,
  type DoubaoSearchMode,
  type SearchTestResult,
} from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { useSmoothWheelScroll } from '../hooks/useQuietScroll';
import { GlisseSegmented } from './GlisseSegmented';
import { ProviderBrandIcon } from './icons/BrandAndProviderIcons';

const RESULT_SIZE_OPTIONS = [
  { value: '5', label: '5 条' },
  { value: '8', label: '8 条' },
  { value: '10', label: '10 条' },
  { value: '15', label: '15 条' },
] as const;

export function SearchSettingsTab({ settingsOpen }: { settingsOpen: boolean }) {
  const settings = useAppStore((s) => s.settings);
  const webSearch = settings.webSearch ?? DEFAULT_WEB_SEARCH_SETTINGS;
  const commonOptions = webSearch.commonOptions ?? DEFAULT_SEARCH_COMMON_OPTIONS;
  const searchProviders = useAppStore((s) => s.searchProviders);
  const setWebSearchEnabled = useAppStore((s) => s.setWebSearchEnabled);
  const setActiveSearchProvider = useAppStore((s) => s.setActiveSearchProvider);
  const updateSearchCommonOptions = useAppStore((s) => s.updateSearchCommonOptions);
  const updateSearchProviderDraft = useAppStore((s) => s.updateSearchProviderDraft);
  const saveSearchProviderToDesktop = useAppStore((s) => s.saveSearchProviderToDesktop);
  const deleteSearchProviderSecret = useAppStore((s) => s.deleteSearchProviderSecret);
  const testSearchProvider = useAppStore((s) => s.testSearchProvider);
  const requestOpenExternalLink = useAppStore((s) => s.requestOpenExternalLink);

  const [selectedId, setSelectedId] = useState<string>(
    webSearch.activeProviderId || searchProviders[0]?.id || 'tavily'
  );
  const [filterText, setFilterText] = useState('');
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [passwordDrafts, setPasswordDrafts] = useState<Record<string, string>>({});
  const [showKeyText, setShowKeyText] = useState(false);
  const [showPasswordText, setShowPasswordText] = useState(false);
  const [savedNoticeId, setSavedNoticeId] = useState<string | null>(null);
  const [confirmClearKeyId, setConfirmClearKeyId] = useState<string | null>(null);

  useEffect(() => {
    setConfirmClearKeyId(null);
  }, [selectedId]);

  useEffect(() => {
    if (!confirmClearKeyId) return;
    const timer = setTimeout(() => setConfirmClearKeyId(null), 4000);
    return () => clearTimeout(timer);
  }, [confirmClearKeyId]);

  const [testQuery, setTestQuery] = useState('TypeScript 5.8 release');
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, SearchTestResult>>({});

  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const detailScrollRef = useRef<HTMLDivElement | null>(null);

  useSmoothWheelScroll(listScrollRef, {
    isSidebarFade: true,
    rebindKey: `search-${settingsOpen}-${searchProviders.length}-${filterText}`,
  });
  useSmoothWheelScroll(detailScrollRef, {
    isSidebarFade: true,
    rebindKey: `search-detail-${settingsOpen}-${selectedId}`,
  });

  const filteredProviders = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return searchProviders;
    return searchProviders.filter((p) => {
      const meta = SEARCH_PROVIDER_META[p.type];
      return (
        p.name.toLowerCase().includes(q) ||
        p.type.toLowerCase().includes(q) ||
        (meta?.tagline.toLowerCase().includes(q) ?? false)
      );
    });
  }, [searchProviders, filterText]);

  const activeProvider =
    searchProviders.find((p) => p.id === selectedId) ?? searchProviders[0] ?? null;
  const activeMeta = activeProvider ? SEARCH_PROVIDER_META[activeProvider.type] : null;
  const readyCount = useMemo(
    () => searchProviders.filter((p) => isSearchProviderReady(p)).length,
    [searchProviders]
  );

  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) {
        clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

  const handleSave = async () => {
    if (!activeProvider) return;
    const enteredKey = keyDrafts[activeProvider.id]?.trim();
    const enteredPwd =
      activeProvider.type === 'searxng' ? passwordDrafts[activeProvider.id] : undefined;
    await saveSearchProviderToDesktop(activeProvider.id, {
      apiKey: enteredKey || undefined,
      password: enteredPwd !== undefined && enteredPwd.trim() ? enteredPwd.trim() : undefined,
    });
    if (enteredKey) {
      setKeyDrafts((prev) => ({ ...prev, [activeProvider.id]: '' }));
    }
    if (enteredPwd) {
      setPasswordDrafts((prev) => ({ ...prev, [activeProvider.id]: '' }));
    }
    const targetId = activeProvider.id;
    setSavedNoticeId(targetId);
    if (savedTimerRef.current !== null) clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => {
      savedTimerRef.current = null;
      setSavedNoticeId((cur) => (cur === targetId ? null : cur));
    }, 1600);
  };

  const handleTest = async () => {
    if (!activeProvider || testingId) return;
    const enteredKey = keyDrafts[activeProvider.id]?.trim();
    const enteredPwd =
      activeProvider.type === 'searxng' ? passwordDrafts[activeProvider.id]?.trim() : undefined;
    if (enteredKey || enteredPwd) {
      await handleSave();
    }
    setTestingId(activeProvider.id);
    try {
      const res = await testSearchProvider(activeProvider.id, testQuery);
      setTestResults((prev) => ({ ...prev, [activeProvider.id]: res }));
    } finally {
      setTestingId(null);
    }
  };

  const activeReady = isSearchProviderReady(activeProvider);
  const isDefaultSelected = activeProvider?.id === webSearch.activeProviderId;
  const activeTestResult = activeProvider ? testResults[activeProvider.id] : undefined;

  const resultSizeStr = RESULT_SIZE_OPTIONS.some((o) => o.value === String(commonOptions.resultSize))
    ? String(commonOptions.resultSize)
    : '8';

  return (
    <div className="pm-layout">
      {/* Left Search Provider List */}
      <div className="pm-list-col">
        <div className="pm-list-head">
          <span>搜索 API</span>
          <span className="mono">
            {readyCount}/{searchProviders.length} 已配置
          </span>
        </div>

        <div className="search-list-filter">
          <Search size={12.5} strokeWidth={1.6} />
          <input
            type="text"
            className="provider-input"
            placeholder="筛选搜索服务…"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
          />
        </div>

        <div className="pm-list-scroll-wrap">
          <div className="pm-list-scroll" ref={listScrollRef}>
            {filteredProviders.map((p) => {
              const selected = activeProvider?.id === p.id;
              const ready = isSearchProviderReady(p);
              const isDefault = p.id === webSearch.activeProviderId;
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`pm-provider-item${selected ? ' active' : ''}`}
                  onClick={() => {
                    setSelectedId(p.id);
                    setShowKeyText(false);
                    setShowPasswordText(false);
                    if (detailScrollRef.current) {
                      detailScrollRef.current.scrollTop = 0;
                    }
                  }}
                >
                  <div className="pm-provider-left">
                    <ProviderBrandIcon provider={p.type} name={p.name} colored={selected || ready} />
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="pm-provider-name truncate">{p.name}</div>
                      <div className="pm-provider-sub truncate">
                        {isDefault
                          ? ready
                            ? '当前默认 · 就绪'
                            : '当前默认 · 待配置'
                          : ready
                            ? p.supportsScrape
                              ? '已配置 · 含抓取'
                              : '已配置'
                            : p.supportsScrape
                              ? '搜索 · 抓取'
                              : '网页搜索'}
                      </div>
                    </div>
                  </div>
                  <span className={`pm-status-dot${ready ? ' ready' : ''}`} />
                </button>
              );
            })}
          </div>
          <div className="pm-scroll-fade top" aria-hidden="true" />
          <div className="pm-scroll-fade bottom" aria-hidden="true" />
        </div>
      </div>

      {/* Right Search Provider Detail */}
      {activeProvider && activeMeta && (
        <div className="pm-detail-scroll-wrap">
          <div className="pm-detail-col" ref={detailScrollRef}>
          <div className="pm-detail-header">
            <div className="pm-detail-title">
              <ProviderBrandIcon provider={activeProvider.type} name={activeProvider.name} colored />
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <h4>{activeProvider.name}</h4>
                  <span className="provider-protocol-tag">搜索</span>
                  {activeProvider.supportsScrape && (
                    <span className="provider-protocol-tag">网页抓取</span>
                  )}
                  {!activeProvider.requiresApiKey && (
                    <span className="provider-protocol-tag">自托管</span>
                  )}
                </div>
                <span style={{ fontSize: 12, color: 'var(--text-muted)', display: 'block', marginTop: 2 }}>
                  {activeMeta.tagline}
                </span>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
              {isDefaultSelected ? (
                <span className="pm-status-pill ok">
                  <Check size={11.5} strokeWidth={2.2} />
                  当前默认
                </span>
              ) : (
                <button
                  type="button"
                  className="btn-ghost"
                  style={{ fontSize: 12 }}
                  onClick={() => {
                    setActiveSearchProvider(activeProvider.id);
                    if (activeReady && !webSearch.enabled) {
                      setWebSearchEnabled(true);
                    }
                  }}
                >
                  设为默认搜索
                </button>
              )}
            </div>
          </div>

          {/* Step 1: Credentials & Provider Options */}
          <section className="pm-section">
            <div className="pm-section-head">
              <span className="pm-step-title">
                <span className="pm-step-badge">1</span>
                凭据与服务参数
              </span>
              <button
                type="button"
                className="btn-ghost"
                style={{ fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                onClick={() => requestOpenExternalLink(activeMeta.docsUrl, activeMeta.docsLabel)}
              >
                <ExternalLink size={11.5} strokeWidth={1.6} />
                {activeMeta.docsLabel}
              </button>
            </div>

            {activeProvider.requiresApiKey && (
              <div className="pm-field-block">
                <label className="pm-field-label">API Key（经系统钥匙串加密存储）</label>
                <div className="pm-key-row">
                  <div className="pm-key-input-wrap">
                    <input
                      className="provider-input mono"
                      type={showKeyText ? 'text' : 'password'}
                      autoComplete="off"
                      placeholder={
                        activeProvider.hasStoredSecret
                          ? '已加密保存至系统钥匙串（留空保持不变）'
                          : `粘贴 ${activeProvider.name} API Key（支持逗号分隔多 Key）…`
                      }
                      value={keyDrafts[activeProvider.id] ?? ''}
                      onChange={(e) =>
                        setKeyDrafts((prev) => ({ ...prev, [activeProvider.id]: e.target.value }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          void handleSave();
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="pm-key-eye"
                      title={showKeyText ? '隐藏密钥' : '显示密钥'}
                      onClick={() => setShowKeyText((v) => !v)}
                    >
                      {showKeyText ? <EyeOff size={13.5} strokeWidth={1.6} /> : <Eye size={13.5} strokeWidth={1.6} />}
                    </button>
                  </div>
                  {activeProvider.hasStoredSecret && (() => {
                    const confirming = confirmClearKeyId === activeProvider.id;
                    return (
                      <button
                        type="button"
                        className={confirming ? 'btn-danger-subtle' : 'btn-ghost'}
                        style={confirming ? { fontSize: 11.5, padding: '0 8px', height: 28, whiteSpace: 'nowrap' } : undefined}
                        title={confirming ? '再次点击确认清除已保存的密钥' : '清除已保存的密钥'}
                        onClick={() => {
                          if (!confirming) {
                            setConfirmClearKeyId(activeProvider.id);
                            return;
                          }
                          setConfirmClearKeyId(null);
                          void deleteSearchProviderSecret(activeProvider.id);
                        }}
                      >
                        {confirming ? '确认清除？' : <Trash2 size={13.5} strokeWidth={1.6} />}
                      </button>
                    );
                  })()}
                </div>
              </div>
            )}

            {/* Provider-specific fields matching Rikkahub */}
            {activeProvider.type === 'tavily' && (
              <div className="search-opts-grid">
                <div className="search-opt-row">
                  <div>
                    <div className="pm-field-label" style={{ marginBottom: 0 }}>搜索深度</div>
                    <div className="setting-row-desc">Advanced 模式返回更完整上下文片段</div>
                  </div>
                  <GlisseSegmented<'basic' | 'advanced'>
                    value={activeProvider.options.depth === 'basic' ? 'basic' : 'advanced'}
                    onChange={(depth) =>
                      updateSearchProviderDraft(activeProvider.id, { options: { depth } })
                    }
                    options={[
                      { value: 'basic', label: 'Basic' },
                      { value: 'advanced', label: 'Advanced' },
                    ]}
                  />
                </div>
                <div className="search-opt-row">
                  <div>
                    <div className="pm-field-label" style={{ marginBottom: 0 }}>附带 AI 摘要回答</div>
                    <div className="setting-row-desc">请求 Tavily 同时生成综合答案（include_answer）</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={activeProvider.options.includeAnswer ?? true}
                    className={`quiet-switch${(activeProvider.options.includeAnswer ?? true) ? ' on' : ''}`}
                    onClick={() =>
                      updateSearchProviderDraft(activeProvider.id, {
                        options: { includeAnswer: !(activeProvider.options.includeAnswer ?? true) },
                      })
                    }
                  />
                </div>
              </div>
            )}

            {activeProvider.type === 'doubao' && (
              <div className="search-opt-row">
                <div>
                  <div className="pm-field-label" style={{ marginBottom: 0 }}>搜索模式</div>
                  <div className="setting-row-desc">Custom（web_search）适合常规网页检索；Global（global_search）支持图文片段</div>
                </div>
                <GlisseSegmented<DoubaoSearchMode>
                  value={activeProvider.options.mode === 'global' ? 'global' : 'custom'}
                  onChange={(mode) =>
                    updateSearchProviderDraft(activeProvider.id, { options: { mode } })
                  }
                  options={[
                    { value: 'custom', label: 'Custom' },
                    { value: 'global', label: 'Global' },
                  ]}
                />
              </div>
            )}

            {activeProvider.type === 'linkup' && (
              <div className="search-opt-row">
                <div>
                  <div className="pm-field-label" style={{ marginBottom: 0 }}>搜索深度</div>
                  <div className="setting-row-desc">Standard 更快，Deep 适合复杂多跳查证</div>
                </div>
                <GlisseSegmented<'standard' | 'deep'>
                  value={activeProvider.options.depth === 'deep' ? 'deep' : 'standard'}
                  onChange={(depth) =>
                    updateSearchProviderDraft(activeProvider.id, { options: { depth } })
                  }
                  options={[
                    { value: 'standard', label: 'Standard' },
                    { value: 'deep', label: 'Deep' },
                  ]}
                />
              </div>
            )}

            {activeProvider.type === 'bocha' && (
              <div className="search-opt-row">
                <div>
                  <div className="pm-field-label" style={{ marginBottom: 0 }}>返回正文摘要</div>
                  <div className="setting-row-desc">开启后返回更详尽的网页 summary，减少二次抓取</div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={activeProvider.options.summary ?? true}
                  className={`quiet-switch${(activeProvider.options.summary ?? true) ? ' on' : ''}`}
                  onClick={() =>
                    updateSearchProviderDraft(activeProvider.id, {
                      options: { summary: !(activeProvider.options.summary ?? true) },
                    })
                  }
                />
              </div>
            )}

            {activeProvider.type === 'perplexity' && (
              <div className="search-two-col">
                <div className="pm-field-block">
                  <label className="pm-field-label">总 Token 上限（可选）</label>
                  <input
                    className="provider-input mono"
                    type="number"
                    min={0}
                    placeholder="默认由服务端决定"
                    value={activeProvider.options.maxTokens ?? ''}
                    onChange={(e) => {
                      const val = e.target.value ? Number.parseInt(e.target.value, 10) : undefined;
                      updateSearchProviderDraft(activeProvider.id, {
                        options: { maxTokens: Number.isFinite(val) ? val : undefined },
                      });
                    }}
                  />
                </div>
                <div className="pm-field-block">
                  <label className="pm-field-label">单页 Token 上限（可选）</label>
                  <input
                    className="provider-input mono"
                    type="number"
                    min={0}
                    placeholder="默认由服务端决定"
                    value={activeProvider.options.maxTokensPerPage ?? ''}
                    onChange={(e) => {
                      const val = e.target.value ? Number.parseInt(e.target.value, 10) : undefined;
                      updateSearchProviderDraft(activeProvider.id, {
                        options: { maxTokensPerPage: Number.isFinite(val) ? val : undefined },
                      });
                    }}
                  />
                </div>
              </div>
            )}

            {activeProvider.type === 'jina' && (
              <div className="search-two-col">
                <div className="pm-field-block">
                  <label className="pm-field-label">Search Endpoint</label>
                  <input
                    className="provider-input mono"
                    type="text"
                    placeholder={DEFAULT_JINA_SEARCH_URL}
                    value={activeProvider.options.searchUrl ?? DEFAULT_JINA_SEARCH_URL}
                    onChange={(e) =>
                      updateSearchProviderDraft(activeProvider.id, {
                        options: { searchUrl: e.target.value },
                      })
                    }
                  />
                </div>
                <div className="pm-field-block">
                  <label className="pm-field-label">Scrape Endpoint</label>
                  <input
                    className="provider-input mono"
                    type="text"
                    placeholder={DEFAULT_JINA_SCRAPE_URL}
                    value={activeProvider.options.scrapeUrl ?? DEFAULT_JINA_SCRAPE_URL}
                    onChange={(e) =>
                      updateSearchProviderDraft(activeProvider.id, {
                        options: { scrapeUrl: e.target.value },
                      })
                    }
                  />
                </div>
              </div>
            )}

            {activeProvider.type === 'kimi' && (
              <div className="pm-field-block">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 5 }}>
                  <label className="pm-field-label" style={{ marginBottom: 0 }}>API Base URL</label>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="pm-filter-pill"
                      onClick={() =>
                        updateSearchProviderDraft(activeProvider.id, {
                          options: { baseUrl: DEFAULT_KIMI_SEARCH_BASE_URL },
                        })
                      }
                    >
                      中国区 (.cn)
                    </button>
                    <button
                      type="button"
                      className="pm-filter-pill"
                      onClick={() =>
                        updateSearchProviderDraft(activeProvider.id, {
                          options: { baseUrl: GLOBAL_KIMI_SEARCH_BASE_URL },
                        })
                      }
                    >
                      国际区 (.ai)
                    </button>
                  </div>
                </div>
                <input
                  className="provider-input mono"
                  type="text"
                  placeholder={DEFAULT_KIMI_SEARCH_BASE_URL}
                  value={activeProvider.options.baseUrl ?? DEFAULT_KIMI_SEARCH_BASE_URL}
                  onChange={(e) =>
                    updateSearchProviderDraft(activeProvider.id, {
                      options: { baseUrl: e.target.value.trim() },
                    })
                  }
                />
              </div>
            )}

            {activeProvider.type === 'searxng' && (
              <div className="search-opts-grid">
                <div className="pm-field-block">
                  <label className="pm-field-label">SearXNG 实例地址（需开启 JSON 格式输出）</label>
                  <input
                    className="provider-input mono"
                    type="text"
                    placeholder="https://searx.example.com"
                    value={activeProvider.options.url ?? ''}
                    onChange={(e) =>
                      updateSearchProviderDraft(activeProvider.id, {
                        options: { url: e.target.value },
                      })
                    }
                  />
                </div>
                <div className="search-two-col">
                  <div className="pm-field-block">
                    <label className="pm-field-label">指定搜索引擎（可选）</label>
                    <input
                      className="provider-input mono"
                      type="text"
                      placeholder="google,bing,duckduckgo"
                      value={activeProvider.options.engines ?? ''}
                      onChange={(e) =>
                        updateSearchProviderDraft(activeProvider.id, {
                          options: { engines: e.target.value },
                        })
                      }
                    />
                  </div>
                  <div className="pm-field-block">
                    <label className="pm-field-label">语言（可选）</label>
                    <input
                      className="provider-input mono"
                      type="text"
                      placeholder="zh-CN / en / auto"
                      value={activeProvider.options.language ?? ''}
                      onChange={(e) =>
                        updateSearchProviderDraft(activeProvider.id, {
                          options: { language: e.target.value },
                        })
                      }
                    />
                  </div>
                </div>
                <div className="search-two-col">
                  <div className="pm-field-block">
                    <label className="pm-field-label">Basic Auth 用户名（可选）</label>
                    <input
                      className="provider-input mono"
                      type="text"
                      placeholder="username"
                      value={activeProvider.options.username ?? ''}
                      onChange={(e) =>
                        updateSearchProviderDraft(activeProvider.id, {
                          options: { username: e.target.value },
                        })
                      }
                    />
                  </div>
                  <div className="pm-field-block">
                    <label className="pm-field-label">Basic Auth 密码（加密存储）</label>
                    <div className="pm-key-input-wrap">
                      <input
                        className="provider-input mono"
                        type={showPasswordText ? 'text' : 'password'}
                        autoComplete="off"
                        placeholder={
                          activeProvider.hasStoredPassword
                            ? '已加密保存（留空保持不变）'
                            : 'password'
                        }
                        value={passwordDrafts[activeProvider.id] ?? ''}
                        onChange={(e) =>
                          setPasswordDrafts((prev) => ({
                            ...prev,
                            [activeProvider.id]: e.target.value,
                          }))
                        }
                      />
                      <button
                        type="button"
                        className="pm-key-eye"
                        onClick={() => setShowPasswordText((v) => !v)}
                      >
                        {showPasswordText ? (
                          <EyeOff size={13.5} strokeWidth={1.6} />
                        ) : (
                          <Eye size={13.5} strokeWidth={1.6} />
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {activeProvider.type === 'grok' && (
              <div className="search-opts-grid">
                <div className="search-two-col">
                  <div className="pm-field-block">
                    <label className="pm-field-label">检索模型</label>
                    <input
                      className="provider-input mono"
                      type="text"
                      placeholder={DEFAULT_GROK_SEARCH_MODEL}
                      value={activeProvider.options.model ?? DEFAULT_GROK_SEARCH_MODEL}
                      onChange={(e) =>
                        updateSearchProviderDraft(activeProvider.id, {
                          options: { model: e.target.value },
                        })
                      }
                    />
                  </div>
                  <div className="pm-field-block">
                    <label className="pm-field-label">Responses Endpoint</label>
                    <input
                      className="provider-input mono"
                      type="text"
                      placeholder={DEFAULT_GROK_SEARCH_URL}
                      value={activeProvider.options.customUrl ?? DEFAULT_GROK_SEARCH_URL}
                      onChange={(e) =>
                        updateSearchProviderDraft(activeProvider.id, {
                          options: { customUrl: e.target.value },
                        })
                      }
                    />
                  </div>
                </div>
                <div className="pm-field-block">
                  <label className="pm-field-label">系统提示词</label>
                  <textarea
                    className="provider-input search-textarea"
                    rows={2}
                    placeholder={DEFAULT_GROK_SYSTEM_PROMPT}
                    value={activeProvider.options.systemPrompt ?? DEFAULT_GROK_SYSTEM_PROMPT}
                    onChange={(e) =>
                      updateSearchProviderDraft(activeProvider.id, {
                        options: { systemPrompt: e.target.value },
                      })
                    }
                  />
                </div>
              </div>
            )}

            <div className="pm-action-bar">
              <button type="button" className="btn-primary" onClick={() => void handleSave()}>
                {savedNoticeId === activeProvider.id ? (
                  <>
                    <Check size={13.5} strokeWidth={2.2} />
                    已保存配置
                  </>
                ) : (
                  '保存配置'
                )}
              </button>
              {activeReady && !isDefaultSelected && (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => {
                    setActiveSearchProvider(activeProvider.id);
                    setWebSearchEnabled(true);
                  }}
                >
                  设为默认并开启联网
                </button>
              )}
            </div>
          </section>

          {/* Step 2: Global Search Behavior */}
          <section className="pm-section">
            <div className="pm-section-head">
              <span className="pm-step-title">
                <span className="pm-step-badge">2</span>
                通用检索策略
              </span>
            </div>

            <div className="search-opts-grid">
              <div className="search-opt-row">
                <div>
                  <div className="pm-field-label" style={{ marginBottom: 0 }}>每次返回条数</div>
                  <div className="setting-row-desc">适用于所有搜索 API 的默认单次检索上限</div>
                </div>
                <GlisseSegmented<'5' | '8' | '10' | '15'>
                  value={resultSizeStr as '5' | '8' | '10' | '15'}
                  onChange={(v) => updateSearchCommonOptions({ resultSize: Number.parseInt(v, 10) })}
                  options={[...RESULT_SIZE_OPTIONS]}
                />
              </div>

              <div className="search-opt-row">
                <div>
                  <div className="pm-field-label" style={{ marginBottom: 0 }}>自动挂载网页抓取（scrape_web）</div>
                  <div className="setting-row-desc">
                    当当前搜索服务支持正文抓取时，允许模型按需读取完整页面 Markdown
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={commonOptions.enableScrape}
                  className={`quiet-switch${commonOptions.enableScrape ? ' on' : ''}`}
                  onClick={() =>
                    updateSearchCommonOptions({ enableScrape: !commonOptions.enableScrape })
                  }
                />
              </div>
            </div>
          </section>

          {/* Step 3: Connectivity & Live Search Smoke Test */}
          <section className="pm-section">
            <div className="pm-section-head">
              <span className="pm-step-title">
                <span className="pm-step-badge">3</span>
                连通性测试
              </span>
              {activeTestResult && (
                <span className={`pm-status-pill${activeTestResult.ok ? ' ok' : ' err'}`}>
                  {activeTestResult.ok && <Check size={11.5} strokeWidth={2.2} />}
                  {activeTestResult.message}
                </span>
              )}
            </div>

            <div className="search-test-bar">
              <input
                className="provider-input"
                type="text"
                placeholder="输入测试关键词…"
                value={testQuery}
                onChange={(e) => setTestQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleTest();
                }}
              />
              <button
                type="button"
                className="btn-primary"
                disabled={testingId === activeProvider.id || !testQuery.trim()}
                onClick={() => void handleTest()}
              >
                {testingId === activeProvider.id ? (
                  <>
                    <RefreshCw size={13} strokeWidth={1.8} className="ctx-ico-spin" />
                    测试中…
                  </>
                ) : (
                  <>
                    <Play size={12.5} strokeWidth={1.9} />
                    运行测试
                  </>
                )}
              </button>
            </div>

            {activeTestResult?.ok && activeTestResult.result && (
              <div className="search-test-results">
                {activeTestResult.result.answer && (
                  <div className="search-test-answer">
                    <Globe size={12.5} strokeWidth={1.6} style={{ flexShrink: 0, marginTop: 2 }} />
                    <span>{activeTestResult.result.answer}</span>
                  </div>
                )}
                {activeTestResult.result.items.slice(0, 4).map((item, idx) => (
                  <div key={`${item.url}-${idx}`} className="search-test-item">
                    <button
                      type="button"
                      className="search-test-item-title"
                      onClick={() => requestOpenExternalLink(item.url, item.title)}
                    >
                      <span>{idx + 1}. {item.title || item.url}</span>
                      <ExternalLink size={11} strokeWidth={1.6} />
                    </button>
                    <div className="search-test-item-url mono truncate">{item.url}</div>
                    {item.text && (
                      <div className="search-test-item-snippet">
                        {item.text.slice(0, 180)}
                        {item.text.length > 180 ? '…' : ''}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
          </div>
          <div className="pm-scroll-fade top detail" aria-hidden="true" />
          <div className="pm-scroll-fade bottom detail" aria-hidden="true" />
        </div>
      )}
    </div>
  );
}
