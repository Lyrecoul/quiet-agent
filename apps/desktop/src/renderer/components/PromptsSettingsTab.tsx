import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bookmark,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  Layers,
  MessageSquare,
  Plus,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  countCustomizedSystemPrompts,
  estimateTextTokens,
  getDefaultSystemPrompt,
  isSystemPromptCustomized,
  normalizeSystemPromptSettings,
  resolveSystemPrompt,
  SYSTEM_PROMPT_SLOT_MAP,
  SYSTEM_PROMPT_SLOTS,
  type PromptPreset,
  type SystemPromptSlotId,
} from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { useSmoothWheelScroll } from '../hooks/useQuietScroll';
import { useTransientFlag } from '../hooks/useTransientFlag';
import { QuietSelect, type QuietSelectOption } from './QuietSelect';
import { formatModShortcut } from '../utils/platform';
import { writeTextToClipboard } from '../utils/clipboard';

type PromptSelection =
  | { kind: 'slot'; slotId: SystemPromptSlotId }
  | { kind: 'global' }
  | { kind: 'preset'; presetId: string }
  | { kind: 'new_preset' };

function renderSlotIcon(slotId: SystemPromptSlotId) {
  switch (slotId) {
    case 'agentTask':
      return <Bot size={14} strokeWidth={1.5} />;
    case 'agentChat':
      return <MessageSquare size={14} strokeWidth={1.5} />;
    case 'titleGeneration':
      return <Sparkles size={14} strokeWidth={1.5} />;
    case 'contextCompaction':
      return <Layers size={14} strokeWidth={1.5} />;
    case 'decisionModel':
      return <ShieldCheck size={14} strokeWidth={1.5} />;
  }
}

export function PromptsSettingsTab({ settingsOpen }: { settingsOpen: boolean }) {
  const rawSystemPrompts = useAppStore((s) => s.settings.systemPrompts);
  const setSystemPromptOverride = useAppStore((s) => s.setSystemPromptOverride);
  const resetSystemPrompt = useAppStore((s) => s.resetSystemPrompt);
  const setGlobalPromptAppend = useAppStore((s) => s.setGlobalPromptAppend);
  const savePromptPreset = useAppStore((s) => s.savePromptPreset);
  const deletePromptPreset = useAppStore((s) => s.deletePromptPreset);

  const promptSettings = useMemo(
    () => normalizeSystemPromptSettings(rawSystemPrompts),
    [rawSystemPrompts]
  );

  const [selection, setSelection] = useState<PromptSelection>({ kind: 'slot', slotId: 'agentTask' });
  const [slotDraft, setSlotDraft] = useState<string>('');
  const [globalDraft, setGlobalDraft] = useState<string>('');
  const [presetNameDraft, setPresetNameDraft] = useState<string>('');
  const [presetDescDraft, setPresetDescDraft] = useState<string>('');
  const [presetContentDraft, setPresetContentDraft] = useState<string>('');
  const [showDefaultRef, setShowDefaultRef] = useState<boolean>(false);
  const [savedTag, setSavedTag] = useState<string | null>(null);
  const [copiedDefault, triggerCopiedDefault] = useTransientFlag(1500);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const detailScrollRef = useRef<HTMLDivElement | null>(null);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) {
        clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

  useSmoothWheelScroll(listScrollRef, {
    isSidebarFade: true,
    rebindKey: `prompts-list-${settingsOpen}-${promptSettings.presets.length}`,
  });
  useSmoothWheelScroll(detailScrollRef, {
    isSidebarFade: true,
    rebindKey: `prompts-detail-${settingsOpen}-${selection.kind}-${selection.kind === 'slot' ? selection.slotId : selection.kind === 'preset' ? selection.presetId : 'other'}`,
  });

  const customizedCount = useMemo(
    () => countCustomizedSystemPrompts(promptSettings),
    [promptSettings]
  );

  const activePreset: PromptPreset | null = useMemo(() => {
    if (selection.kind !== 'preset') return null;
    return promptSettings.presets.find((p) => p.id === selection.presetId) ?? null;
  }, [selection, promptSettings.presets]);

  const selectedPersistedSlotValue =
    selection.kind === 'slot' ? resolveSystemPrompt(promptSettings, selection.slotId) : null;

  // Keep draft synced only when selection or the specific selected persisted field changes
  // (so saving a new preset never wipes unsaved slot/global edits).
  useEffect(() => {
    setShowDefaultRef(false);
    setConfirmDeleteId(null);
    if (selection.kind === 'slot' && selectedPersistedSlotValue !== null) {
      setSlotDraft(selectedPersistedSlotValue);
    } else if (selection.kind === 'global') {
      setGlobalDraft(promptSettings.globalAppend);
    } else if (selection.kind === 'preset') {
      if (activePreset) {
        setPresetNameDraft(activePreset.name);
        setPresetDescDraft(activePreset.description ?? '');
        setPresetContentDraft(activePreset.content);
      } else {
        setSelection({ kind: 'slot', slotId: 'agentTask' });
      }
    } else if (selection.kind === 'new_preset') {
      setPresetNameDraft('');
      setPresetDescDraft('');
      setPresetContentDraft('');
    }
  }, [
    selection,
    selectedPersistedSlotValue,
    promptSettings.globalAppend,
    activePreset?.id,
    activePreset?.name,
    activePreset?.description,
    activePreset?.content,
  ]);

  const flashSaved = (label = '已保存') => {
    if (savedTimerRef.current !== null) {
      clearTimeout(savedTimerRef.current);
    }
    setSavedTag(label);
    savedTimerRef.current = setTimeout(() => {
      savedTimerRef.current = null;
      setSavedTag((cur) => (cur === label ? null : cur));
    }, 1800);
  };

  const handleSaveSlot = () => {
    if (selection.kind !== 'slot') return;
    const defaultVal = getDefaultSystemPrompt(selection.slotId).trim();
    const trimmed = slotDraft.trim();
    if (!trimmed || trimmed === defaultVal) {
      resetSystemPrompt(selection.slotId);
      setSlotDraft(defaultVal);
      flashSaved('已恢复默认');
    } else {
      setSystemPromptOverride(selection.slotId, slotDraft);
      flashSaved('已保存');
    }
  };

  const handleResetSlot = () => {
    if (selection.kind !== 'slot') return;
    resetSystemPrompt(selection.slotId);
    setSlotDraft(getDefaultSystemPrompt(selection.slotId));
    flashSaved('已恢复默认');
  };

  const handleSaveGlobal = () => {
    setGlobalPromptAppend(globalDraft);
    flashSaved('已保存');
  };

  const handleSavePreset = () => {
    if (!presetNameDraft.trim() || !presetContentDraft.trim()) return;
    const saved = savePromptPreset({
      id: selection.kind === 'preset' ? selection.presetId : undefined,
      name: presetNameDraft,
      description: presetDescDraft,
      content: presetContentDraft,
    });
    setSelection({ kind: 'preset', presetId: saved.id });
    flashSaved('预设已保存');
  };

  const handleApplyPresetTo = (target: 'agentTask' | 'agentChat' | 'global') => {
    const content = presetContentDraft.trim();
    if (!content) return;
    if (target === 'global') {
      setGlobalPromptAppend(content);
      flashSaved('已设为全局指令');
    } else {
      setSystemPromptOverride(target, content);
      flashSaved(target === 'agentTask' ? '已应用到自主任务' : '已应用到自由对话');
    }
  };

  const presetApplyOptions = useMemo<QuietSelectOption<string>[]>(
    () => [
      { value: '', label: '从我的预设载入…', desc: '选择后填充到下方编辑框，保存后生效' },
      ...promptSettings.presets.map((p) => ({
        value: p.id,
        label: p.name,
        desc: p.description || `${p.content.slice(0, 48).replace(/\s+/g, ' ')}…`,
      })),
    ],
    [promptSettings.presets]
  );

  const activeSlotMeta =
    selection.kind === 'slot' ? SYSTEM_PROMPT_SLOT_MAP[selection.slotId] : null;
  const activeSlotCustomized =
    selection.kind === 'slot' ? isSystemPromptCustomized(promptSettings, selection.slotId) : false;
  const activeSlotDirty =
    selection.kind === 'slot'
      ? slotDraft.trim() !== resolveSystemPrompt(promptSettings, selection.slotId).trim()
      : false;

  const globalDirty = globalDraft !== promptSettings.globalAppend;
  const globalCustomized = promptSettings.globalAppend.trim().length > 0;

  return (
    <div className="pm-layout">
      {/* Left Column: Built-in Prompt Slots & User Presets */}
      <div className="pm-list-col">
        <div className="pm-list-head">
          <span>系统提示词</span>
          <span className="mono">{customizedCount} 项自定义</span>
        </div>

        <div className="pm-list-scroll-wrap">
          <div className="pm-list-scroll" ref={listScrollRef}>
            {SYSTEM_PROMPT_SLOTS.map((slot) => {
              const selected = selection.kind === 'slot' && selection.slotId === slot.id;
              const customized = isSystemPromptCustomized(promptSettings, slot.id);
              return (
                <button
                  key={slot.id}
                  type="button"
                  className={`pm-provider-item${selected ? ' active' : ''}`}
                  onClick={() => {
                    setSelection({ kind: 'slot', slotId: slot.id });
                    if (detailScrollRef.current) detailScrollRef.current.scrollTop = 0;
                  }}
                >
                  <div className="pm-provider-left">
                    <span className="ext-list-icon">{renderSlotIcon(slot.id)}</span>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="pm-provider-name truncate">{slot.shortLabel}</div>
                      <div className="pm-provider-sub truncate">
                        {customized ? '已自定义' : '内置默认'}
                      </div>
                    </div>
                  </div>
                  <span className={`pm-status-dot${customized ? ' ready' : ''}`} />
                </button>
              );
            })}

            <button
              type="button"
              className={`pm-provider-item${selection.kind === 'global' ? ' active' : ''}`}
              onClick={() => {
                setSelection({ kind: 'global' });
                if (detailScrollRef.current) detailScrollRef.current.scrollTop = 0;
              }}
            >
              <div className="pm-provider-left">
                <span className="ext-list-icon">
                  <FileText size={14} strokeWidth={1.5} />
                </span>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="pm-provider-name truncate">全局补充指令</div>
                  <div className="pm-provider-sub truncate">
                    {globalCustomized ? '已附加至 Agent' : '未配置'}
                  </div>
                </div>
              </div>
              <span className={`pm-status-dot${globalCustomized ? ' ready' : ''}`} />
            </button>

            {promptSettings.presets.length > 0 && (
              <>
                <div className="ext-list-divider">
                  <span>我的预设</span>
                  <span className="mono">{promptSettings.presets.length}</span>
                </div>
                {promptSettings.presets.map((preset) => {
                  const selected =
                    selection.kind === 'preset' && selection.presetId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      className={`pm-provider-item${selected ? ' active' : ''}`}
                      onClick={() => {
                        setSelection({ kind: 'preset', presetId: preset.id });
                        if (detailScrollRef.current) detailScrollRef.current.scrollTop = 0;
                      }}
                    >
                      <div className="pm-provider-left">
                        <span className="ext-list-icon">
                          <Bookmark size={13.5} strokeWidth={1.5} />
                        </span>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div className="pm-provider-name truncate">{preset.name}</div>
                          <div className="pm-provider-sub truncate">
                            {preset.description || `${preset.content.length} 字符`}
                          </div>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </>
            )}
          </div>
          <div className="pm-scroll-fade top" aria-hidden="true" />
          <div className="pm-scroll-fade bottom" aria-hidden="true" />
        </div>

        <div className="pm-list-footer">
          <button
            type="button"
            className="btn-subtle pm-add-btn"
            onClick={() => setSelection({ kind: 'new_preset' })}
          >
            <Plus size={13.5} strokeWidth={1.8} />
            <span>新建提示词预设</span>
          </button>
        </div>
      </div>

      {/* Right Column: Prompt Editor & Details */}
      <div className="pm-detail-scroll-wrap">
        <div className="pm-detail-col" ref={detailScrollRef}>
        {selection.kind === 'slot' && activeSlotMeta && (
          <>
            <div className="pm-detail-header">
              <div className="pm-detail-title">
                <span className="ext-detail-icon">{renderSlotIcon(activeSlotMeta.id)}</span>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <h4>{activeSlotMeta.label}</h4>
                    <span className="provider-protocol-tag">{activeSlotMeta.badge}</span>
                    {activeSlotCustomized && (
                      <span className="pm-status-pill ok">已自定义</span>
                    )}
                  </div>
                  <span className="ext-detail-sub">{activeSlotMeta.description}</span>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                {savedTag && (
                  <span className="pm-status-pill ok">
                    <Check size={11.5} strokeWidth={2.2} />
                    {savedTag}
                  </span>
                )}
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={!activeSlotCustomized && !activeSlotDirty}
                  title="恢复为 Quiet Agent 内置默认提示词"
                  style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                  onClick={handleResetSlot}
                >
                  <RotateCcw size={12.5} strokeWidth={1.6} />
                  <span>恢复默认</span>
                </button>
              </div>
            </div>

            {activeSlotMeta.warningNote && (
              <div className="ext-callout warn">
                <AlertTriangle size={14} strokeWidth={1.6} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{activeSlotMeta.warningNote}</span>
              </div>
            )}

            {activeSlotMeta.guidanceNote && (
              <div className="ext-callout info">
                <span>{activeSlotMeta.guidanceNote}</span>
              </div>
            )}

            <section className="pm-section">
              <div className="pm-section-head">
                <span className="pm-step-title">系统提示词正文</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {promptSettings.presets.length > 0 && (
                    <div style={{ width: 172 }}>
                      <QuietSelect<string>
                        value=""
                        options={presetApplyOptions}
                        onChange={(presetId) => {
                          const found = promptSettings.presets.find((p) => p.id === presetId);
                          if (found) setSlotDraft(found.content);
                        }}
                      />
                    </div>
                  )}
                  <span className="mono ext-token-count">
                    {slotDraft.length} 字 · ~{estimateTextTokens(slotDraft)} tokens
                  </span>
                </div>
              </div>

              <textarea
                className="quiet-prompt-editor mono"
                rows={11}
                value={slotDraft}
                placeholder="留空保存将自动回退至内置默认提示词…"
                onChange={(e) => setSlotDraft(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                    e.preventDefault();
                    handleSaveSlot();
                  }
                }}
              />

              <div className="ext-editor-actions">
                <span className="ext-editor-hint">
                  留空保存会自动恢复内置默认；快捷键 <code className="mono">{formatModShortcut('S')}</code> 保存
                </span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <button
                    type="button"
                    className="btn-subtle"
                    disabled={!slotDraft.trim()}
                    onClick={() => {
                      const saved = savePromptPreset({
                        name: `${activeSlotMeta.shortLabel} 备份`,
                        description: `来自「${activeSlotMeta.label}」`,
                        content: slotDraft,
                      });
                      flashSaved(`已另存为「${saved.name}」`);
                    }}
                  >
                    另存为预设
                  </button>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={!activeSlotDirty}
                    onClick={handleSaveSlot}
                  >
                    保存更改
                  </button>
                </div>
              </div>
            </section>

            {/* Built-in default reference */}
            <section className="pm-section">
              <button
                type="button"
                className="ext-collapse-toggle"
                onClick={() => setShowDefaultRef((v) => !v)}
              >
                {showDefaultRef ? (
                  <ChevronDown size={13.5} strokeWidth={1.6} />
                ) : (
                  <ChevronRight size={13.5} strokeWidth={1.6} />
                )}
                <span>查看内置默认提示词原文</span>
              </button>

              {showDefaultRef && (
                <div className="ext-default-ref">
                  <div className="ext-default-ref-head">
                    <span className="mono">Built-in Default · {activeSlotMeta.id}</span>
                    <button
                      type="button"
                      className={`btn-ghost${copiedDefault ? ' is-copied' : ''}`}
                      style={{ fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                      onClick={() => {
                        void writeTextToClipboard(activeSlotMeta.defaultPrompt)
                          .then(() => {
                            triggerCopiedDefault();
                          })
                          .catch(() => {
                            useAppStore.getState().showToast('复制失败，请检查剪贴板权限');
                          });
                      }}
                    >
                      {copiedDefault ? <Check size={12} strokeWidth={2} /> : <Copy size={12} strokeWidth={1.5} />}
                      <span>{copiedDefault ? '已复制' : '复制'}</span>
                    </button>
                  </div>
                  <pre className="ext-default-ref-pre mono">{activeSlotMeta.defaultPrompt}</pre>
                </div>
              )}
            </section>
          </>
        )}

        {selection.kind === 'global' && (
          <>
            <div className="pm-detail-header">
              <div className="pm-detail-title">
                <span className="ext-detail-icon">
                  <FileText size={15} strokeWidth={1.5} />
                </span>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <h4>全局补充指令</h4>
                    <span className="provider-protocol-tag">Global Append</span>
                    {globalCustomized && <span className="pm-status-pill ok">生效中</span>}
                  </div>
                  <span className="ext-detail-sub">
                    附加在「自主任务」与「自由对话」系统提示词末尾，适合个人语言风格、编码规范与回答习惯。
                  </span>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                {savedTag && (
                  <span className="pm-status-pill ok">
                    <Check size={11.5} strokeWidth={2.2} />
                    {savedTag}
                  </span>
                )}
                {globalCustomized && (
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ fontSize: 12 }}
                    onClick={() => {
                      setGlobalDraft('');
                      setGlobalPromptAppend('');
                      flashSaved('已清空');
                    }}
                  >
                    清空
                  </button>
                )}
              </div>
            </div>

            <section className="pm-section">
              <div className="pm-section-head">
                <span className="pm-step-title">自定义补充规则</span>
                <span className="mono ext-token-count">
                  {globalDraft.length} 字 · ~{estimateTextTokens(globalDraft)} tokens
                </span>
              </div>

              <textarea
                className="quiet-prompt-editor mono"
                rows={12}
                value={globalDraft}
                placeholder={`例如：\n- 默认使用简体中文回答，专有名词保留英文原文\n- 给出代码改动时优先简洁清晰，避免不必要的抽象\n- 不确定的事实先查证，不要编造`}
                onChange={(e) => setGlobalDraft(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                    e.preventDefault();
                    handleSaveGlobal();
                  }
                }}
              />

              <div className="ext-editor-actions">
                <span className="ext-editor-hint">
                  不影响标题生成、上下文压缩与决策模型评估提示词
                </span>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={!globalDirty}
                  onClick={handleSaveGlobal}
                >
                  保存指令
                </button>
              </div>
            </section>
          </>
        )}

        {(selection.kind === 'preset' || selection.kind === 'new_preset') && (
          <>
            <div className="pm-detail-header">
              <div className="pm-detail-title">
                <span className="ext-detail-icon">
                  <Bookmark size={15} strokeWidth={1.5} />
                </span>
                <div style={{ minWidth: 0 }}>
                  <h4>
                    {selection.kind === 'new_preset'
                      ? '新建提示词预设'
                      : activePreset?.name || '编辑预设'}
                  </h4>
                  <span className="ext-detail-sub">
                    保存常用角色或工作流提示词模板，可随时一键应用到任意 Agent 模式。
                  </span>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                {savedTag && (
                  <span className="pm-status-pill ok">
                    <Check size={11.5} strokeWidth={2.2} />
                    {savedTag}
                  </span>
                )}
                {selection.kind === 'preset' && activePreset && (
                  confirmDeleteId === activePreset.id ? (
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <button
                        type="button"
                        className="btn-danger-subtle"
                        onClick={() => {
                          deletePromptPreset(activePreset.id);
                          setSelection({ kind: 'slot', slotId: 'agentTask' });
                        }}
                      >
                        确认删除
                      </button>
                      <button
                        type="button"
                        className="btn-ghost"
                        style={{ fontSize: 12 }}
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="btn-ghost"
                      title="删除此预设"
                      style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                      onClick={() => setConfirmDeleteId(activePreset.id)}
                    >
                      <Trash2 size={12.5} strokeWidth={1.5} />
                      <span>删除</span>
                    </button>
                  )
                )}
              </div>
            </div>

            <section className="pm-section">
              <div className="provider-field-grid">
                <div className="provider-field">
                  <label>预设名称</label>
                  <input
                    type="text"
                    className="provider-input"
                    placeholder="例如：严谨架构师 / 英文润色"
                    value={presetNameDraft}
                    onChange={(e) => setPresetNameDraft(e.target.value)}
                  />
                </div>
                <div className="provider-field">
                  <label>简短说明（可选）</label>
                  <input
                    type="text"
                    className="provider-input"
                    placeholder="用于列表快速辨识用途"
                    value={presetDescDraft}
                    onChange={(e) => setPresetDescDraft(e.target.value)}
                  />
                </div>
              </div>

              <div className="pm-section-head" style={{ marginTop: 4 }}>
                <span className="pm-step-title">提示词内容</span>
                <span className="mono ext-token-count">
                  {presetContentDraft.length} 字 · ~{estimateTextTokens(presetContentDraft)} tokens
                </span>
              </div>

              <textarea
                className="quiet-prompt-editor mono"
                rows={10}
                placeholder="输入完整的系统提示词或补充指令…"
                value={presetContentDraft}
                onChange={(e) => setPresetContentDraft(e.target.value)}
              />

              <div className="ext-editor-actions">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn-subtle"
                    disabled={!presetContentDraft.trim()}
                    onClick={() => handleApplyPresetTo('agentTask')}
                  >
                    应用到自主任务
                  </button>
                  <button
                    type="button"
                    className="btn-subtle"
                    disabled={!presetContentDraft.trim()}
                    onClick={() => handleApplyPresetTo('agentChat')}
                  >
                    应用到自由对话
                  </button>
                  <button
                    type="button"
                    className="btn-subtle"
                    disabled={!presetContentDraft.trim()}
                    onClick={() => handleApplyPresetTo('global')}
                  >
                    设为全局指令
                  </button>
                </div>

                <button
                  type="button"
                  className="btn-primary"
                  disabled={!presetNameDraft.trim() || !presetContentDraft.trim()}
                  onClick={handleSavePreset}
                >
                  {selection.kind === 'new_preset' ? '创建预设' : '保存预设'}
                </button>
              </div>
            </section>
          </>
        )}
        </div>
        <div className="pm-scroll-fade top detail" aria-hidden="true" />
        <div className="pm-scroll-fade bottom detail" aria-hidden="true" />
      </div>
    </div>
  );
}
