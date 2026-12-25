import { useEffect, useMemo, useRef, useState } from 'react';
import { BarChart3, Code2, FileText, PanelRightOpen, Plus, SlidersHorizontal, X } from 'lucide-react';
import type { ChartSpec, WidgetSpec } from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { useSmoothWheelScroll } from '../hooks/useQuietScroll';
import { useTransientFlag } from '../hooks/useTransientFlag';
import { MarkdownProse } from './MarkdownProse';
import { CopyIconMorph } from './CopyIconMorph';
import { HighlightedCode } from './HighlightedCode';
import { InteractiveChartCard } from './InteractiveChartCard';
import { InteractiveWidgetCard } from './InteractiveWidgetCard';
import { ErrorBoundary } from './ErrorBoundary';
import { UnifiedDiffView } from './TurnOutputsOverview';
import { GlisseSegmented } from './GlisseSegmented';

export function ArtifactPane() {
  const activeConvId = useAppStore((s) => s.activeConvId);
  const artifacts = useAppStore((s) => s.artifacts);
  const openArtifactIds = useAppStore((s) => s.openArtifactIds);
  const activeArtifactId = useAppStore((s) => s.activeArtifactId);
  const artifactPaneOpen = useAppStore((s) => s.artifactPaneOpen);
  const artifactPaneWidthPx = useAppStore((s) => s.artifactPaneWidthPx);
  const artifactViewModeById = useAppStore((s) => s.artifactViewModeById);
  const autoOpenArtifactPane = useAppStore((s) => s.settings.autoOpenArtifactPane ?? false);

  const openArtifact = useAppStore((s) => s.openArtifact);
  const createScratchArtifact = useAppStore((s) => s.createScratchArtifact);
  const setArtifactViewMode = useAppStore((s) => s.setArtifactViewMode);
  const setAutoOpenArtifactPane = useAppStore((s) => s.setAutoOpenArtifactPane);
  const closeArtifact = useAppStore((s) => s.closeArtifact);
  const toggleArtifactPane = useAppStore((s) => s.toggleArtifactPane);
  const setArtifactPaneWidth = useAppStore((s) => s.setArtifactPaneWidth);
  const showToast = useAppStore((s) => s.showToast);

  const [dragging, setDragging] = useState(false);
  const [fadeLeft, setFadeLeft] = useState(false);
  const [fadeRight, setFadeRight] = useState(false);
  const [copiedDoc, triggerCopiedDoc] = useTransientFlag(1600);
  const [copiedPath, triggerCopiedPath] = useTransientFlag(1400);

  const paneRef = useRef<HTMLElement | null>(null);
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useSmoothWheelScroll(bodyRef);

  const activeDoc = activeArtifactId ? artifacts[activeArtifactId] : null;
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
      setFadeLeft(el.scrollLeft > 4);
      setFadeRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
    };
    syncFade();
    el.addEventListener('scroll', syncFade, { passive: true });
    const ro = new ResizeObserver(syncFade);
    ro.observe(el);
    return () => {
      el.removeEventListener('scroll', syncFade);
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
    setDragging(true);
    document.body.classList.add('is-resizing');

    const paneEl = paneRef.current;
    const startX = e.clientX;
    const startW = paneEl.getBoundingClientRect().width;
    const sheetW = sheet.getBoundingClientRect().width;
    let latestW = Math.round(startW);

    const onMove = (ev: PointerEvent) => {
      const dx = startX - ev.clientX;
      const minRight = 280;
      const maxRight = Math.max(minRight, sheetW - 360);
      latestW = Math.round(Math.max(minRight, Math.min(maxRight, startW + dx)));
      paneEl.style.setProperty('--artifact-open-width', `${latestW}px`);
    };

    const cleanup = (commitWidth: boolean) => {
      dragCleanupRef.current = null;
      setDragging(false);
      document.body.classList.remove('is-resizing');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onCancel);
      if (commitWidth) {
        setArtifactPaneWidth(latestW);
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
    if (!activeDoc) return;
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
      await navigator.clipboard.writeText(textToCopy);
      triggerCopiedDoc();
    } catch {
      showToast('复制失败');
    }
  };

  const handleCopyPath = async () => {
    if (!activeDoc?.filePath) return;
    try {
      await navigator.clipboard.writeText(activeDoc.filePath);
      triggerCopiedPath();
    } catch {
      showToast('复制路径失败');
    }
  };

  return (
    <>
      <div
        className={`split-resizer${artifactPaneOpen ? '' : ' hidden'}${dragging ? ' dragging' : ''}`}
        title="左右拖动调整分屏宽度（双击重置比例）"
        onPointerDown={handleResizePointerDown}
        onDoubleClick={() => {
          setArtifactPaneWidth(null);
          showToast('分屏宽度已重置为默认比例（42%）');
        }}
      />

      <aside
        ref={paneRef}
        className={`artifact-pane${artifactPaneOpen ? '' : ' hidden'}${dragging ? ' resizing' : ''}`}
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
                    {doc.kind === 'code' ? (
                      <Code2 size={12.5} strokeWidth={1.6} />
                    ) : doc.kind === 'chart' ? (
                      <BarChart3 size={12.5} strokeWidth={1.6} />
                    ) : doc.kind === 'widget' ? (
                      <SlidersHorizontal size={12.5} strokeWidth={1.6} />
                    ) : (
                      <FileText size={12.5} strokeWidth={1.6} />
                    )}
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
                disabled={!activeDoc}
                title={copiedDoc ? '已复制' : activeDoc ? '复制当前标签页内容' : '当前无打开内容'}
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

          <div className="artifact-body" ref={bodyRef}>
            {activeDoc ? (
              <div className="artifact-doc">
                {(activeDoc.filePath || activeDoc.diff) && (
                  <div className="artifact-doc-meta-bar">
                    <div className="artifact-doc-path-group">
                      {activeDoc.filePath && (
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
                      )}
                      {(activeDoc.addedLines !== undefined || activeDoc.removedLines !== undefined) &&
                        ((activeDoc.addedLines ?? 0) > 0 || (activeDoc.removedLines ?? 0) > 0) && (
                          <span className="artifact-doc-diff-stats mono">
                            <span className="diff-stat-add">+{activeDoc.addedLines ?? 0}</span>
                            <span className="diff-stat-del">-{activeDoc.removedLines ?? 0}</span>
                          </span>
                        )}
                    </div>
                    {activeDoc.diff && (
                      <div className="artifact-mode-seg">
                        <GlisseSegmented<'source' | 'diff'>
                          variant="segmented"
                          value={artifactViewModeById[activeDoc.id] === 'diff' ? 'diff' : 'source'}
                          onChange={(mode) => setArtifactViewMode(activeDoc.id, mode)}
                          options={[
                            { value: 'source', label: '原文' },
                            { value: 'diff', label: '差异' },
                          ]}
                        />
                      </div>
                    )}
                  </div>
                )}
                {activeDoc.diff && artifactViewModeById[activeDoc.id] === 'diff' ? (
                  <div className="artifact-diff-card">
                    <UnifiedDiffView diff={activeDoc.diff} />
                  </div>
                ) : activeDoc.kind === 'chart' ? (
                  <ErrorBoundary variant="inline" resetKey={activeDoc.id} fallbackText={activeDoc.title}>
                    {(() => {
                      try {
                        const parsed = JSON.parse(activeDoc.content) as ChartSpec;
                        return (
                          <InteractiveChartCard
                            spec={parsed}
                            artifactId={activeDoc.id}
                            inSplitPane
                          />
                        );
                      } catch {
                        return (
                          <pre className="trace-tool-output mono">{activeDoc.content}</pre>
                        );
                      }
                    })()}
                  </ErrorBoundary>
                ) : activeDoc.kind === 'widget' ? (
                  <ErrorBoundary variant="inline" resetKey={activeDoc.id} fallbackText={activeDoc.title}>
                    {(() => {
                      try {
                        const parsed = JSON.parse(activeDoc.content) as WidgetSpec;
                        return (
                          <InteractiveWidgetCard
                            spec={parsed}
                            artifactId={activeDoc.id}
                            inSplitPane
                          />
                        );
                      } catch {
                        return (
                          <pre className="trace-tool-output mono">{activeDoc.content}</pre>
                        );
                      }
                    })()}
                  </ErrorBoundary>
                ) : activeDoc.kind === 'code' ? (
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
                ) : (
                  <div className="agent-prose">
                    <ErrorBoundary variant="inline" resetKey={activeDoc.id} fallbackText={activeDoc.content}>
                      <MarkdownProse content={activeDoc.content} />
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
                              {doc.kind === 'code' ? (
                                <Code2 size={13.5} strokeWidth={1.6} />
                              ) : doc.kind === 'chart' ? (
                                <BarChart3 size={13.5} strokeWidth={1.6} />
                              ) : doc.kind === 'widget' ? (
                                <SlidersHorizontal size={13.5} strokeWidth={1.6} />
                              ) : (
                                <FileText size={13.5} strokeWidth={1.6} />
                              )}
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
                      Agent 创建或修改的文件、Diff 对比、Mermaid 图表与交互微件会收纳于此。
                    </p>
                    <button
                      type="button"
                      className="btn-subtle artifact-empty-action"
                      onClick={createScratchArtifact}
                    >
                      <Plus size={13} strokeWidth={1.7} />
                      <span>新建临时便签</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </aside>
    </>
  );
}
