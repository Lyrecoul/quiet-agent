import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  Braces,
  Code2,
  Download,
  ExternalLink,
  FileText,
  GitFork,
  Globe,
  Image as ImageIcon,
  PanelRightOpen,
  RefreshCw,
  SlidersHorizontal,
  Table2,
  X,
} from 'lucide-react';
import type { ArtifactDoc, ChartSpec, WidgetSpec } from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { useSmoothWheelScroll } from '../hooks/useQuietScroll';
import { useTransientFlag } from '../hooks/useTransientFlag';
import { MarkdownProse } from './MarkdownProse';
import { CopyIconMorph } from './CopyIconMorph';
import { HighlightedCode } from './HighlightedCode';
import { writeTextToClipboard } from '../utils/clipboard';
import { InteractiveChartCard } from './InteractiveChartCard';
import { InteractiveWidgetCard } from './InteractiveWidgetCard';
import { ErrorBoundary } from './ErrorBoundary';
import { UnifiedDiffView } from './TurnOutputsOverview';
import { GlisseSegmented } from './GlisseSegmented';
import {
  CsvTablePreview,
  detectArtifactPreviewKind,
  downloadArtifactDoc,
  HtmlLivePreview,
  isArtifactTsv,
  JsonTreePreview,
  VisualAssetPreview,
} from './ArtifactPreviewRenderers';

type ArtifactViewMode = 'preview' | 'source' | 'diff';

function renderDocFormatIcon(doc: ArtifactDoc, size = 12.5) {
  if (doc.kind === 'chart') return <BarChart3 size={size} strokeWidth={1.6} />;
  if (doc.kind === 'widget') return <SlidersHorizontal size={size} strokeWidth={1.6} />;
  const ext = (doc.filePath ?? doc.title ?? '').split('.').pop()?.toLowerCase() ?? '';
  const lang = (doc.language ?? '').toLowerCase();
  if (ext === 'html' || ext === 'htm' || lang === 'html') return <Globe size={size} strokeWidth={1.6} />;
  if (doc.kind === 'image' || ext === 'svg' || lang === 'svg' || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'bmp', 'ico'].includes(ext)) {
    return <ImageIcon size={size} strokeWidth={1.6} />;
  }
  if (ext === 'csv' || ext === 'tsv' || lang === 'csv' || lang === 'tsv') return <Table2 size={size} strokeWidth={1.6} />;
  if (ext === 'json' || lang === 'json') return <Braces size={size} strokeWidth={1.6} />;
  if (ext === 'mmd' || ext === 'mermaid' || lang === 'mermaid') return <GitFork size={size} strokeWidth={1.6} />;
  if (doc.kind === 'markdown' || ext === 'md' || ext === 'markdown' || ext === 'mdx' || lang === 'markdown') {
    return <FileText size={size} strokeWidth={1.6} />;
  }
  return <Code2 size={size} strokeWidth={1.6} />;
}

export const ArtifactPane = memo(function ArtifactPane() {
  const activeConvId = useAppStore((s) => s.activeConvId);
  const artifacts = useAppStore((s) => s.artifacts);
  const openArtifactIds = useAppStore((s) => s.openArtifactIds);
  const activeArtifactId = useAppStore((s) => s.activeArtifactId);
  const artifactPaneOpen = useAppStore((s) => s.artifactPaneOpen);
  const artifactPaneWidthPx = useAppStore((s) => s.artifactPaneWidthPx);
  const artifactViewModeById = useAppStore((s) => s.artifactViewModeById);
  const autoOpenArtifactPane = useAppStore((s) => s.settings.autoOpenArtifactPane ?? false);

  const openArtifact = useAppStore((s) => s.openArtifact);
  const openLocalFilePreview = useAppStore((s) => s.openLocalFilePreview);
  const openLocalFileWithSystem = useAppStore((s) => s.openLocalFileWithSystem);
  const setArtifactViewMode = useAppStore((s) => s.setArtifactViewMode);
  const setAutoOpenArtifactPane = useAppStore((s) => s.setAutoOpenArtifactPane);
  const closeArtifact = useAppStore((s) => s.closeArtifact);
  const toggleArtifactPane = useAppStore((s) => s.toggleArtifactPane);
  const setArtifactPaneWidth = useAppStore((s) => s.setArtifactPaneWidth);
  const showToast = useAppStore((s) => s.showToast);

  const [refreshing, setRefreshing] = useState(false);
  const [fadeLeft, setFadeLeft] = useState(false);
  const [fadeRight, setFadeRight] = useState(false);
  const [copiedDoc, triggerCopiedDoc] = useTransientFlag(1600);
  const [copiedPath, triggerCopiedPath] = useTransientFlag(1400);

  const resizerRef = useRef<HTMLDivElement | null>(null);
  const isDraggingRef = useRef(false);
  const paneRef = useRef<HTMLElement | null>(null);
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useSmoothWheelScroll(bodyRef);

  const activeDoc = activeArtifactId ? artifacts[activeArtifactId] : null;
  const parsedChartSpec = useMemo<ChartSpec | null>(() => {
    if (!activeDoc || activeDoc.kind !== 'chart') return null;
    try {
      return JSON.parse(activeDoc.content) as ChartSpec;
    } catch {
      return null;
    }
  }, [activeDoc]);
  const parsedWidgetSpec = useMemo<WidgetSpec | null>(() => {
    if (!activeDoc || activeDoc.kind !== 'widget') return null;
    try {
      return JSON.parse(activeDoc.content) as WidgetSpec;
    } catch {
      return null;
    }
  }, [activeDoc]);
  const activePreviewKind = useMemo(
    () => (activeDoc ? detectArtifactPreviewKind(activeDoc) : null),
    [activeDoc]
  );

  const modeOptions = useMemo<Array<{ value: ArtifactViewMode; label: string }>>(() => {
    if (!activeDoc) return [];
    if (activePreviewKind === 'image') return [];
    if (activePreviewKind !== null) {
      return [
        { value: 'preview', label: '预览' },
        { value: 'source', label: '源码' },
        ...(activeDoc.diff ? [{ value: 'diff' as const, label: '差异' }] : []),
      ];
    }
    if (activeDoc.diff) {
      return [
        { value: 'source', label: '原文' },
        { value: 'diff', label: '差异' },
      ];
    }
    return [];
  }, [activeDoc, activePreviewKind]);

  const resolvedViewMode: ArtifactViewMode = useMemo(() => {
    if (!activeDoc) return 'source';
    if (activePreviewKind === 'image') return 'preview';
    const saved = artifactViewModeById[activeDoc.id];
    if (saved && modeOptions.some((o) => o.value === saved)) {
      return saved;
    }
    return activePreviewKind !== null ? 'preview' : 'source';
  }, [activeDoc, activePreviewKind, artifactViewModeById, modeOptions]);

  const isFullHeightPreview =
    resolvedViewMode === 'preview' &&
    (activePreviewKind === 'html' || activePreviewKind === 'svg' || activePreviewKind === 'image');

  const convArtifacts = useMemo(() => {
    if (!activeConvId) return [];
    return Object.values(artifacts)
      .filter((a) => a.conversationId === activeConvId)
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
  }, [artifacts, activeConvId]);

  // Dynamic edge fade mask for overflowing tab bar
  useEffect(() => {
    const el = tabsRef.current;
    if (!el) return;
    const syncFade = () => {
      if (document.body.classList.contains('is-resizing')) return;
      setFadeLeft(el.scrollLeft > 4);
      setFadeRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
    };
    syncFade();
    el.addEventListener('scroll', syncFade, { passive: true });
    window.addEventListener('qa-split-resize-end', syncFade);
    const ro = new ResizeObserver(syncFade);
    ro.observe(el);
    return () => {
      el.removeEventListener('scroll', syncFade);
      window.removeEventListener('qa-split-resize-end', syncFade);
      ro.disconnect();
    };
  }, [openArtifactIds, artifactPaneOpen]);

  // Non-passive horizontal wheel scrolling on artifact tabs
  useEffect(() => {
    const el = tabsRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        el.scrollLeft += e.deltaY;
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
    };
  }, []);

  // Clean up any active pointer resize listeners & body class if unmounted mid-drag
  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);

  // Draggable split resizer with 280px right / 360px left safety clamping
  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!artifactPaneOpen || !paneRef.current) return;
    const sheet = paneRef.current.parentElement;
    if (!sheet) return;

    dragCleanupRef.current?.();
    e.preventDefault();

    const paneEl = paneRef.current;
    const resizerEl = resizerRef.current;
    const pointerId = e.pointerId;
    try {
      resizerEl?.setPointerCapture(pointerId);
    } catch {
      // ignore if capture is unavailable
    }

    isDraggingRef.current = true;
    resizerEl?.classList.add('dragging');
    paneEl.classList.add('resizing');
    document.body.classList.add('is-resizing');

    const startX = e.clientX;
    const startW = paneEl.getBoundingClientRect().width;
    const sheetW = sheet.getBoundingClientRect().width;
    const minRight = 280;
    const maxRight = Math.max(minRight, sheetW - 360);
    let latestW = Math.round(startW);
    let appliedW = latestW;
    let rafId = 0;

    const flushWidth = () => {
      rafId = 0;
      if (latestW === appliedW) return;
      appliedW = latestW;
      paneEl.style.width = `${appliedW}px`;
    };

    const onMove = (ev: PointerEvent) => {
      const dx = startX - ev.clientX;
      const nextW = Math.round(Math.max(minRight, Math.min(maxRight, startW + dx)));
      latestW = nextW;
      if (nextW === appliedW || rafId !== 0) return;
      rafId = requestAnimationFrame(flushWidth);
    };

    const cleanup = (commitWidth: boolean) => {
      dragCleanupRef.current = null;
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      try {
        if (resizerEl?.hasPointerCapture(pointerId)) {
          resizerEl.releasePointerCapture(pointerId);
        }
      } catch {
        // ignore if already released
      }
      isDraggingRef.current = false;
      resizerEl?.classList.remove('dragging');
      paneEl.classList.remove('resizing');
      document.body.classList.remove('is-resizing');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onCancel);
      if (commitWidth) {
        paneEl.style.setProperty('--artifact-open-width', `${latestW}px`);
        paneEl.style.removeProperty('width');
        setArtifactPaneWidth(latestW);
        window.dispatchEvent(new Event('qa-split-resize-end'));
      } else {
        paneEl.style.removeProperty('width');
      }
    };

    const onUp = () => cleanup(true);
    const onCancel = () => cleanup(true);

    dragCleanupRef.current = () => cleanup(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onCancel);
  };

  const handleCopyDoc = async () => {
    if (!activeDoc || activeDoc.kind === 'image') return;
    try {
      let textToCopy = activeDoc.content;
      if (activeDoc.kind === 'widget') {
        try {
          const parsed = JSON.parse(activeDoc.content) as Partial<WidgetSpec>;
          if (typeof parsed.html === 'string') {
            textToCopy = parsed.html;
          }
        } catch {
          // fallback to raw content
        }
      } else if (activeDoc.kind === 'chart') {
        try {
          textToCopy = JSON.stringify(JSON.parse(activeDoc.content), null, 2);
        } catch {
          // fallback to raw content
        }
      }
      await writeTextToClipboard(textToCopy);
      triggerCopiedDoc();
    } catch {
      showToast('复制失败');
    }
  };

  const handleCopyPath = async () => {
    if (!activeDoc?.filePath) return;
    try {
      await writeTextToClipboard(activeDoc.filePath);
      triggerCopiedPath();
    } catch {
      showToast('复制路径失败');
    }
  };

  const handleRefreshFile = async () => {
    if (!activeDoc?.filePath || refreshing) return;
    const cleanPath = activeDoc.filePath.replace(/\s*·\s*L\d+(?:-L\d+)?$/i, '').trim();
    if (!cleanPath) return;
    setRefreshing(true);
    try {
      await openLocalFilePreview(cleanPath, activeDoc.title);
    } finally {
      setRefreshing(false);
    }
  };

  const showMetaBar = Boolean(
    activeDoc && (activeDoc.filePath || activeDoc.diff || modeOptions.length > 1)
  );

  return (
    <>
      <div
        ref={resizerRef}
        role="separator"
        aria-orientation="vertical"
        aria-label="调整产物分屏宽度"
        className={`split-resizer${artifactPaneOpen ? '' : ' hidden'}`}
        title="左右拖动调整分屏宽度（双击重置比例）"
        onPointerDown={handleResizePointerDown}
        onDoubleClick={() => {
          paneRef.current?.style.removeProperty('width');
          paneRef.current?.style.removeProperty('--artifact-open-width');
          setArtifactPaneWidth(null);
          showToast('分屏宽度已重置为默认比例（42%）');
        }}
      />

      <aside
        ref={paneRef}
        aria-hidden={!artifactPaneOpen}
        inert={!artifactPaneOpen || undefined}
        className={`artifact-pane${artifactPaneOpen ? '' : ' hidden'}`}
        style={
          artifactPaneWidthPx
            ? ({ '--artifact-open-width': `${artifactPaneWidthPx}px` } as React.CSSProperties)
            : undefined
        }
      >
        <div className="artifact-inner">
          <div className="artifact-header">
            <div
              ref={tabsRef}
              className={`artifact-tabs${fadeLeft && fadeRight ? ' fade-both' : fadeLeft ? ' fade-left' : fadeRight ? ' fade-right' : ''}`}
              role="tablist"
            >
              {openArtifactIds.map((id) => {
                const doc = artifacts[id];
                if (!doc) return null;
                const isActive = id === activeArtifactId;
                return (
                  <div
                    key={id}
                    role="tab"
                    aria-selected={isActive}
                    className={`artifact-tab${isActive ? ' active' : ''}`}
                    onClick={() => openArtifact(id)}
                    onAuxClick={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        closeArtifact(id);
                      }
                    }}
                  >
                    {renderDocFormatIcon(doc, 12.5)}
                    <span className="truncate">{doc.title}</span>
                    <button
                      type="button"
                      className="tab-close"
                      title="关闭标签页"
                      onClick={(e) => {
                        e.stopPropagation();
                        closeArtifact(id);
                      }}
                    >
                      <X size={11} strokeWidth={2} />
                    </button>
                  </div>
                );
              })}
            </div>

            <div className="artifact-header-actions">
              {activeDoc?.filePath && window.quietAgent?.readLocalFilePreview && (
                <button
                  type="button"
                  className="canvas-icon-btn"
                  style={{ width: 26, height: 26 }}
                  disabled={refreshing}
                  title="从本地磁盘重新加载"
                  aria-label="重新加载本地文件"
                  onClick={() => void handleRefreshFile()}
                >
                  <RefreshCw
                    size={13}
                    strokeWidth={1.6}
                    className={refreshing ? 'artifact-spin' : undefined}
                  />
                </button>
              )}
              {activeDoc?.filePath && window.quietAgent?.openLocalFile && (
                <button
                  type="button"
                  className="canvas-icon-btn"
                  style={{ width: 26, height: 26 }}
                  title="使用系统默认方式打开"
                  aria-label="使用系统默认方式打开"
                  onClick={() => void openLocalFileWithSystem(activeDoc.filePath!)}
                >
                  <ExternalLink size={13} strokeWidth={1.6} />
                </button>
              )}
              {activeDoc && (
                <button
                  type="button"
                  className="canvas-icon-btn"
                  style={{ width: 26, height: 26 }}
                  title="下载当前产物"
                  aria-label="下载当前产物"
                  onClick={() => downloadArtifactDoc(activeDoc)}
                >
                  <Download size={13.5} strokeWidth={1.6} />
                </button>
              )}
              <button
                type="button"
                className={`canvas-icon-btn${autoOpenArtifactPane ? ' active' : ''}`}
                style={{ width: 26, height: 26 }}
                aria-pressed={autoOpenArtifactPane}
                title={
                  autoOpenArtifactPane
                    ? '自动弹出预览：已开启（生成或修改文件时自动展开分屏，点击关闭）'
                    : '自动弹出预览：已关闭（仅点击链接或概览时展开，点击开启）'
                }
                onClick={() => setAutoOpenArtifactPane(!autoOpenArtifactPane)}
              >
                <PanelRightOpen size={13.5} strokeWidth={1.6} />
              </button>
              <button
                type="button"
                className="canvas-icon-btn"
                style={{ width: 26, height: 26 }}
                disabled={!activeDoc || activeDoc.kind === 'image'}
                title={
                  copiedDoc
                    ? '已复制'
                    : !activeDoc
                      ? '当前无打开内容'
                      : activeDoc.kind === 'image'
                        ? '图片暂不支持复制文本，可点击下载按钮保存'
                        : '复制当前标签页内容'
                }
                onClick={() => void handleCopyDoc()}
              >
                <CopyIconMorph copied={copiedDoc} size={13.5} />
              </button>
              <button
                type="button"
                className="canvas-icon-btn"
                style={{ width: 26, height: 26 }}
                title="关闭右侧分屏"
                onClick={() => toggleArtifactPane(false)}
              >
                <X size={14} strokeWidth={1.6} />
              </button>
            </div>
          </div>

          <div
            className={`artifact-body${isFullHeightPreview ? ' is-full-height' : ''}`}
            ref={bodyRef}
          >
            {activeDoc ? (
              <div className={`artifact-doc${isFullHeightPreview ? ' is-full-height' : ''}`}>
                {showMetaBar && (
                  <div className="artifact-doc-meta-bar">
                    <div className="artifact-doc-path-group">
                      {activeDoc.filePath ? (
                        <>
                          <span className="artifact-doc-path mono truncate" title={activeDoc.filePath}>
                            {activeDoc.filePath}
                          </span>
                          <button
                            type="button"
                            className="artifact-path-copy-btn"
                            title={copiedPath ? '已复制路径' : '复制文件路径'}
                            aria-label="复制文件路径"
                            onClick={() => void handleCopyPath()}
                          >
                            <CopyIconMorph copied={copiedPath} size={11.5} />
                          </button>
                        </>
                      ) : (
                        <span className="artifact-doc-path mono truncate">{activeDoc.title}</span>
                      )}
                      {(activeDoc.addedLines !== undefined || activeDoc.removedLines !== undefined) &&
                        ((activeDoc.addedLines ?? 0) > 0 || (activeDoc.removedLines ?? 0) > 0) && (
                          <span className="artifact-doc-diff-stats mono">
                            <span className="diff-stat-add">+{activeDoc.addedLines ?? 0}</span>
                            <span className="diff-stat-del">-{activeDoc.removedLines ?? 0}</span>
                          </span>
                        )}
                    </div>
                    {modeOptions.length > 1 && (
                      <div className="artifact-mode-seg">
                        <GlisseSegmented<ArtifactViewMode>
                          variant="segmented"
                          value={resolvedViewMode}
                          onChange={(mode) => setArtifactViewMode(activeDoc.id, mode)}
                          options={modeOptions}
                        />
                      </div>
                    )}
                  </div>
                )}

                {activeDoc.diff && resolvedViewMode === 'diff' ? (
                  <div className="artifact-diff-card">
                    <UnifiedDiffView diff={activeDoc.diff} />
                  </div>
                ) : activeDoc.kind === 'chart' ? (
                  <ErrorBoundary variant="inline" resetKey={activeDoc.id} fallbackText={activeDoc.title}>
                    {parsedChartSpec ? (
                      <InteractiveChartCard
                        spec={parsedChartSpec}
                        artifactId={activeDoc.id}
                        inSplitPane
                      />
                    ) : (
                      <pre className="trace-tool-output mono">{activeDoc.content}</pre>
                    )}
                  </ErrorBoundary>
                ) : activeDoc.kind === 'widget' ? (
                  <ErrorBoundary variant="inline" resetKey={activeDoc.id} fallbackText={activeDoc.title}>
                    {parsedWidgetSpec ? (
                      <InteractiveWidgetCard
                        spec={parsedWidgetSpec}
                        artifactId={activeDoc.id}
                        inSplitPane
                      />
                    ) : (
                      <pre className="trace-tool-output mono">{activeDoc.content}</pre>
                    )}
                  </ErrorBoundary>
                ) : resolvedViewMode === 'preview' && activePreviewKind === 'html' ? (
                  <ErrorBoundary variant="inline" resetKey={activeDoc.id} fallbackText={activeDoc.title}>
                    <HtmlLivePreview content={activeDoc.content} title={activeDoc.title} />
                  </ErrorBoundary>
                ) : resolvedViewMode === 'preview' &&
                  (activePreviewKind === 'svg' || activePreviewKind === 'image') ? (
                  <ErrorBoundary variant="inline" resetKey={activeDoc.id} fallbackText={activeDoc.title}>
                    <VisualAssetPreview
                      mode={activePreviewKind}
                      content={activeDoc.content}
                      title={activeDoc.title}
                    />
                  </ErrorBoundary>
                ) : resolvedViewMode === 'preview' && activePreviewKind === 'mermaid' ? (
                  <ErrorBoundary variant="inline" resetKey={activeDoc.id} fallbackText={activeDoc.content}>
                    <div className="agent-prose">
                      <MarkdownProse content={`\`\`\`mermaid\n${activeDoc.content.trim()}\n\`\`\``} />
                    </div>
                  </ErrorBoundary>
                ) : resolvedViewMode === 'preview' && activePreviewKind === 'csv' ? (
                  <ErrorBoundary variant="inline" resetKey={activeDoc.id} fallbackText={activeDoc.content}>
                    <CsvTablePreview content={activeDoc.content} isTsv={isArtifactTsv(activeDoc)} />
                  </ErrorBoundary>
                ) : resolvedViewMode === 'preview' && activePreviewKind === 'json' ? (
                  <ErrorBoundary variant="inline" resetKey={activeDoc.id} fallbackText={activeDoc.content}>
                    <JsonTreePreview content={activeDoc.content} />
                  </ErrorBoundary>
                ) : resolvedViewMode === 'preview' && activePreviewKind === 'markdown' ? (
                  <div className="agent-prose">
                    <ErrorBoundary variant="inline" resetKey={activeDoc.id} fallbackText={activeDoc.content}>
                      <MarkdownProse content={activeDoc.content} />
                    </ErrorBoundary>
                  </div>
                ) : (
                  <div className="code-card" style={{ marginTop: 0 }}>
                    <div className="code-header">
                      <span className="mono">{activeDoc.title}</span>
                      <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                        {activeDoc.language ?? 'text'}
                      </span>
                    </div>
                    <ErrorBoundary variant="inline" resetKey={activeDoc.id} fallbackText={activeDoc.content}>
                      <HighlightedCode code={activeDoc.content} language={activeDoc.language ?? ''} />
                    </ErrorBoundary>
                  </div>
                )}
              </div>
            ) : (
              <div className="artifact-empty-state">
                {convArtifacts.length > 0 ? (
                  <>
                    <div className="artifact-empty-head">
                      <span>当前会话的产物 ({convArtifacts.length})</span>
                    </div>
                    <div className="artifact-empty-list">
                      {convArtifacts.map((doc) => {
                        const hasStats =
                          (doc.addedLines !== undefined && doc.addedLines > 0) ||
                          (doc.removedLines !== undefined && doc.removedLines > 0);
                        return (
                          <button
                            key={doc.id}
                            type="button"
                            className="artifact-empty-item"
                            onClick={() => openArtifact(doc.id)}
                          >
                            <span className="artifact-empty-item-ico" aria-hidden="true">
                              {renderDocFormatIcon(doc, 13.5)}
                            </span>
                            <span className="artifact-empty-item-body">
                              <span className="artifact-empty-item-title truncate">{doc.title}</span>
                              {doc.filePath && (
                                <span className="artifact-empty-item-path mono truncate">
                                  {doc.filePath}
                                </span>
                              )}
                            </span>
                            {hasStats && (
                              <span className="artifact-doc-diff-stats mono">
                                <span className="diff-stat-add">+{doc.addedLines ?? 0}</span>
                                <span className="diff-stat-del">-{doc.removedLines ?? 0}</span>
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </>
                ) : (
                  <div className="artifact-empty-blank">
                    <div className="artifact-empty-blank-ico" aria-hidden="true">
                      <FileText size={20} strokeWidth={1.4} />
                    </div>
                    <p className="artifact-empty-desc">
                      支持实时预览 HTML、SVG、图片、Markdown、Mermaid、CSV 表格与 JSON 结构，也可对比文件 Diff。
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </aside>
    </>
  );
});
