import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowDown,
  ArrowUp,
  FileCode2,
  GitBranch,
  Monitor,
  Plus,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { DEFAULT_SANDBOX_POLICY } from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { useOfficeCaret } from '../hooks/useOfficeCaret';
import { ModelSelector } from './ModelSelector';
import { PermissionSelector } from './PermissionSelector';
import { ContextHoverCard, ContextMeterTrigger } from './ContextMeter';

interface ComposerIslandProps {
  centered?: boolean;
  showScrollDown: boolean;
  onScrollToLatest: () => void;
}

interface SlashCommandDef {
  cmd: string;
  label: string;
  desc: string;
}

const SLASH_COMMANDS: SlashCommandDef[] = [
  { cmd: '/plan', label: '/plan', desc: '先输出分步实施计划，确认后再动手修改' },
  { cmd: '/compact', label: '/compact', desc: '立即压缩当前会话的历史上下文' },
  { cmd: '/clear', label: '/clear', desc: '开启新的空白对话' },
];

function getExtBadgeClass(ext: string): string {
  const lower = ext.toLowerCase();
  if (lower === 'pdf') return 'attach-badge pdf';
  if (lower === 'pptx' || lower === 'ppt') return 'attach-badge pptx';
  if (lower === 'md' || lower === 'markdown') return 'attach-badge md';
  if (lower === 'css' || lower === 'scss') return 'attach-badge css';
  if (lower === 'png' || lower === 'jpg' || lower === 'jpeg' || lower === 'webp' || lower === 'svg') {
    return 'attach-badge img';
  }
  return 'attach-badge md';
}

export function ComposerIsland({ centered = false, showScrollDown, onScrollToLatest }: ComposerIslandProps) {
  const draft = useAppStore((s) => s.draft);
  const setDraft = useAppStore((s) => s.setDraft);
  const attachments = useAppStore((s) => s.attachments);
  const addAttachment = useAppStore((s) => s.addAttachment);
  const removeAttachment = useAppStore((s) => s.removeAttachment);
  const showEnvBar = useAppStore((s) => s.settings.showEnvBar);
  const sandboxPolicy = useAppStore((s) => s.settings.sandbox) ?? DEFAULT_SANDBOX_POLICY;
  const sandboxCaps = useAppStore((s) => s.sandboxCapabilities);
  const setShowEnvBar = useAppStore((s) => s.setShowEnvBar);
  const openSettings = useAppStore((s) => s.openSettings);
  const projects = useAppStore((s) => s.projects);
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const runningId = useAppStore((s) => s.runningId);
  const sendMessage = useAppStore((s) => s.sendMessage);
  const stopGeneration = useAppStore((s) => s.stopGeneration);
  const compactContext = useAppStore((s) => s.compactContext);
  const startNewConversation = useAppStore((s) => s.startNewConversation);
  const showToast = useAppStore((s) => s.showToast);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const caretStageRef = useRef<HTMLDivElement | null>(null);
  const caretRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const attachShellRef = useRef<HTMLDivElement | null>(null);
  const attachInnerRef = useRef<HTMLDivElement | null>(null);

  const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
  const [suggestIdx, setSuggestIdx] = useState(0);
  const [ctxCardOpen, setCtxCardOpen] = useState(false);
  const ctxCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ctxLoadingRef = useRef(false);

  useOfficeCaret(textareaRef, caretStageRef, caretRef, draft);

  // Exact Expo-Out height sync for `.composer-attachments-shell` (fixes chips overflowing upward!)
  useLayoutEffect(() => {
    const shell = attachShellRef.current;
    const inner = attachInnerRef.current;
    if (!shell || !inner) return;

    const syncHeight = () => {
      const targetH = attachments.length === 0 ? 0 : inner.scrollHeight;
      shell.style.height = `${targetH}px`;
    };
    syncHeight();

    const ro = new ResizeObserver(syncHeight);
    ro.observe(inner);
    return () => ro.disconnect();
  }, [attachments]);

  const openCtxCard = () => {
    if (ctxCloseTimerRef.current) clearTimeout(ctxCloseTimerRef.current);
    setCtxCardOpen(true);
  };

  const scheduleCloseCtxCard = () => {
    if (ctxLoadingRef.current) return;
    if (ctxCloseTimerRef.current) clearTimeout(ctxCloseTimerRef.current);
    ctxCloseTimerRef.current = setTimeout(() => setCtxCardOpen(false), 180);
  };

  // Detect active `/` slash command or `@` file mention trigger
  const suggestTrigger = useMemo(() => {
    const slashMatch = /^\/([a-zA-Z0-9_-]*)$/.exec(draft);
    if (slashMatch) {
      return { kind: 'slash' as const, query: slashMatch[1]!.toLowerCase(), tokenStart: 0 };
    }
    const atMatch = /(?:^|\s)@([^\s@]*)$/.exec(draft);
    if (atMatch) {
      const tokenStart = draft.lastIndexOf('@');
      return { kind: 'mention' as const, query: atMatch[1]!.toLowerCase(), tokenStart };
    }
    return null;
  }, [draft]);

  useEffect(() => {
    if (suggestTrigger?.kind !== 'mention') return;
    let cancelled = false;
    if (window.quietAgent?.listWorkspaceFiles) {
      void window.quietAgent
        .listWorkspaceFiles(activeProjectId, suggestTrigger.query)
        .then((files) => {
          if (!cancelled) {
            setWorkspaceFiles(files);
          }
        });
    } else {
      setWorkspaceFiles([]);
    }
    return () => {
      cancelled = true;
    };
  }, [suggestTrigger?.kind, suggestTrigger?.query, activeProjectId]);

  const suggestItems = useMemo(() => {
    if (!suggestTrigger) return [];
    if (suggestTrigger.kind === 'slash') {
      return SLASH_COMMANDS.filter(
        (c) => c.cmd.slice(1).includes(suggestTrigger.query) || c.desc.includes(suggestTrigger.query)
      ).map((c) => ({ key: c.cmd, title: c.label, meta: c.desc, kind: 'slash' as const }));
    }
    return workspaceFiles
      .filter((f) => !suggestTrigger.query || f.toLowerCase().includes(suggestTrigger.query))
      .slice(0, 8)
      .map((f) => ({ key: f, title: f, meta: '工作区文件', kind: 'mention' as const }));
  }, [suggestTrigger, workspaceFiles]);

  useEffect(() => {
    setSuggestIdx(0);
  }, [suggestTrigger?.kind, suggestTrigger?.query]);

  // Auto-grow textarea up to 160px
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(160, Math.max(26, ta.scrollHeight))}px`;
  }, [draft]);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? projects[0]!;

  const applySuggestion = async (item: { key: string; kind: 'slash' | 'mention' }) => {
    if (item.kind === 'slash') {
      if (item.key === '/compact') {
        setDraft('');
        const res = await compactContext();
        showToast(res === 'ok' ? '已压缩当前会话上下文' : '上下文已处于精简状态');
        return;
      }
      if (item.key === '/clear') {
        setDraft('');
        startNewConversation();
        return;
      }
      setDraft(`${item.key} `);
      textareaRef.current?.focus();
      return;
    }

    if (suggestTrigger) {
      const next = `${draft.slice(0, suggestTrigger.tokenStart)}@${item.key} `;
      setDraft(next);
      textareaRef.current?.focus();
    }
  };

  const ingestFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    Array.from(files).forEach((file) => {
      const ext = file.name.includes('.') ? file.name.split('.').pop()!.toUpperCase().slice(0, 4) : 'FILE';
      addAttachment({
        id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name: file.name,
        mimeType: file.type || 'application/octet-stream',
        extLabel: ext,
        sizeBytes: file.size,
        estimatedTokens: Math.max(800, Math.round(file.size / 18)),
      });
    });
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    ingestFiles(e.target.files);
    e.target.value = '';
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    ingestFiles(e.dataTransfer.files);
  };

  const canSend = Boolean(draft.trim()) && !runningId;

  return (
    <div className={`composer-dock${centered ? ' centered-empty' : ''}`} id="composerDock">
      <div className="dock-progressive-blur" aria-hidden="true" />

      {!centered && (
        <button
          type="button"
          className={`scroll-down-btn${showScrollDown ? ' visible' : ''}`}
          title="回到底部查看最新内容"
          onClick={onScrollToLatest}
        >
          <ArrowDown size={15} strokeWidth={1.8} />
        </button>
      )}

      <div
        className="composer-island glass-island"
        id="composerIsland"
        onDragOver={(e) => e.preventDefault()}
        onDrop={handleDrop}
      >
        {/* Elevated Paper Popover for @ File Mentions & / Slash Commands */}
        {suggestTrigger && suggestItems.length > 0 && (
          <div className="composer-suggest-popover elevated-popover" onClick={(e) => e.stopPropagation()}>
            <div className="composer-suggest-head">
              <span>{suggestTrigger.kind === 'slash' ? '快捷指令' : '引用工作区文件'}</span>
              <span className="mono">↑↓ 选择 · Enter 确认</span>
            </div>
            {suggestItems.map((item, idx) => (
              <button
                key={item.key}
                type="button"
                className={`composer-suggest-item${idx === suggestIdx ? ' selected' : ''}`}
                onMouseEnter={() => setSuggestIdx(idx)}
                onClick={() => void applySuggestion(item)}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  {item.kind === 'slash' ? (
                    <Sparkles size={13.5} strokeWidth={1.6} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                  ) : (
                    <FileCode2 size={13.5} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                  )}
                  <span className={item.kind === 'mention' ? 'mono truncate' : 'mono'}>{item.title}</span>
                </span>
                <span className="composer-suggest-meta truncate">{item.meta}</span>
              </button>
            ))}
          </div>
        )}

        <input
          ref={fileInputRef}
          type="file"
          multiple
          style={{ display: 'none' }}
          onChange={handleFileChange}
        />

        {/* Attachments row (Exact Expo-Out Height Shell + Dive-In Q-Bounce & FLIP Chips) */}
        <div className="composer-attachments-shell" ref={attachShellRef}>
          <div
            className={`composer-attachments${attachments.length === 0 ? ' is-empty' : ''}`}
            ref={attachInnerRef}
          >
            <AnimatePresence mode="popLayout">
              {attachments.map((att) => (
                <motion.div
                  key={att.id}
                  layout
                  initial={{ opacity: 0, y: -22, scale: 0.86, rotate: -3 }}
                  animate={{ opacity: 1, y: 0, scale: 1, rotate: 0 }}
                  exit={{ opacity: 0, y: -8, scale: 0.92, rotateX: 80 }}
                  transition={{
                    layout: { type: 'spring', stiffness: 420, damping: 28 },
                    duration: 0.36,
                    ease: [0.22, 1, 0.36, 1],
                  }}
                  className="attach-chip"
                >
                  <span className={getExtBadgeClass(att.extLabel)}>{att.extLabel}</span>
                  <span className="truncate">{att.name}</span>
                  <button
                    type="button"
                    className="attach-remove"
                    title="移除"
                    onClick={() => removeAttachment(att.id)}
                  >
                    <X size={12} strokeWidth={2} />
                  </button>
                </motion.div>
              ))}
            </AnimatePresence>
          </div>
        </div>

        {/* Input Area with MS Office Smooth Caret */}
        <div className="composer-input-wrap">
          <div className="composer-caret-stage" ref={caretStageRef}>
            <textarea
              ref={textareaRef}
              className="composer-textarea"
              rows={1}
              value={draft}
              placeholder="输入任何内容，@ 引用文件或工作区，/ 唤起快捷指令…"
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (suggestTrigger && suggestItems.length > 0) {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setSuggestIdx((i) => (i + 1) % suggestItems.length);
                    return;
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setSuggestIdx((i) => (i - 1 + suggestItems.length) % suggestItems.length);
                    return;
                  }
                  if ((e.key === 'Enter' || e.key === 'Tab') && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    const picked = suggestItems[suggestIdx];
                    if (picked) void applySuggestion(picked);
                    return;
                  }
                }
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void sendMessage();
                }
              }}
            />
            <div className="office-caret-clip" aria-hidden="true">
              <div className="office-caret" ref={caretRef}>
                <div className="office-caret-bar" />
              </div>
            </div>
          </div>
        </div>

        {/* Main Controls Row */}
        <div className="composer-toolbar">
          <div className="composer-toolbar-left">
            <button
              type="button"
              className="canvas-icon-btn"
              title="添加本地文件附件（也支持直接拖拽到输入岛）"
              onClick={() => fileInputRef.current?.click()}
            >
              <Plus size={16} strokeWidth={1.6} />
            </button>

            <ModelSelector />
          </div>

          <div className="composer-toolbar-right">
            <PermissionSelector />

            <button
              type="button"
              className={`canvas-icon-btn${showEnvBar ? ' active' : ''}`}
              title="显示/隐藏底部工程环境条"
              onClick={() => setShowEnvBar(!showEnvBar)}
            >
              <Terminal size={15} strokeWidth={1.5} />
            </button>

            {runningId ? (
              <button
                type="button"
                className="send-btn generating"
                title="停止生成"
                onClick={() => void stopGeneration()}
              >
                <Square size={11} fill="currentColor" strokeWidth={0} />
              </button>
            ) : (
              <button
                type="button"
                className={`send-btn${canSend ? '' : ' idle'}`}
                title="发送消息 (Enter)"
                disabled={!canSend}
                onClick={() => void sendMessage()}
              >
                <ArrowUp size={15} strokeWidth={2} />
              </button>
            )}
          </div>
        </div>

        {/* Optional Collapsible Workspace/Branch Footer Strip */}
        <div className={`composer-env-shell${showEnvBar ? '' : ' hidden'}`}>
          <div className="composer-env-inner">
            <div className="composer-env-bar">
              <div className="env-items">
                <span className="env-item">
                  <Monitor size={13} strokeWidth={1.5} />
                  <span>本地 · {activeProject.shortName}</span>
                </span>
                {activeProject.gitBranch && (
                  <span className="env-item">
                    <GitBranch size={13} strokeWidth={1.5} />
                    <span>{activeProject.gitBranch}</span>
                  </span>
                )}
                <button
                  type="button"
                  className="env-item env-item-btn"
                  title={
                    sandboxPolicy.mode === 'off'
                      ? '命令沙盒已关闭，点击配置'
                      : sandboxCaps?.available
                        ? `${sandboxCaps.detail}（点击配置）`
                        : `${sandboxCaps?.detail ?? '点击配置命令沙盒与审批策略'}`
                  }
                  onClick={() => openSettings('general')}
                >
                  {sandboxPolicy.mode === 'workspace' && sandboxCaps?.available ? (
                    <ShieldCheck size={12.5} strokeWidth={1.6} style={{ color: 'var(--status-success)' }} />
                  ) : (
                    <ShieldOff size={12.5} strokeWidth={1.5} />
                  )}
                  <span>
                    {sandboxPolicy.mode === 'off'
                      ? '无沙盒'
                      : sandboxCaps?.available
                        ? `沙盒 · ${sandboxPolicy.allowNetwork ? '联网' : '断网'}`
                        : '路径约束'}
                  </span>
                </button>
              </div>
              <div className="env-right">
                <ContextMeterTrigger
                  onOpen={openCtxCard}
                  onScheduleClose={scheduleCloseCtxCard}
                  onToggle={() => setCtxCardOpen((v) => !v)}
                />
                <span className="env-sep" aria-hidden="true" />
                <button
                  type="button"
                  className="btn-ghost"
                  style={{ height: 20, fontSize: 11, padding: '0 6px' }}
                  onClick={() => setShowEnvBar(false)}
                >
                  隐藏工程条
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Mounted directly inside `.composer-island` so it is NEVER clipped by `.composer-env-shell`! */}
        <ContextHoverCard
          open={ctxCardOpen}
          onOpen={openCtxCard}
          onScheduleClose={scheduleCloseCtxCard}
          onLoadingChange={(loading) => {
            ctxLoadingRef.current = loading;
          }}
        />
      </div>
    </div>
  );
}
