import { useEffect, useRef, useState } from 'react';
import { Code2, FileText, X } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { useSmoothWheelScroll } from '../hooks/useQuietScroll';
import { MarkdownProse } from './MarkdownProse';
import { CopyIconMorph } from './CopyIconMorph';
import { HighlightedCode } from './HighlightedCode';

export function ArtifactPane() {
  const artifacts = useAppStore((s) => s.artifacts);
  const openArtifactIds = useAppStore((s) => s.openArtifactIds);
  const activeArtifactId = useAppStore((s) => s.activeArtifactId);
  const artifactPaneOpen = useAppStore((s) => s.artifactPaneOpen);
  const artifactPaneWidthPx = useAppStore((s) => s.artifactPaneWidthPx);

  const openArtifact = useAppStore((s) => s.openArtifact);
  const closeArtifact = useAppStore((s) => s.closeArtifact);
  const toggleArtifactPane = useAppStore((s) => s.toggleArtifactPane);
  const setArtifactPaneWidth = useAppStore((s) => s.setArtifactPaneWidth);
  const showToast = useAppStore((s) => s.showToast);

  const [dragging, setDragging] = useState(false);
  const [fadeLeft, setFadeLeft] = useState(false);
  const [fadeRight, setFadeRight] = useState(false);
  const [copiedDoc, setCopiedDoc] = useState(false);

  const paneRef = useRef<HTMLElement | null>(null);
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  useSmoothWheelScroll(bodyRef);

  const activeDoc = activeArtifactId ? artifacts[activeArtifactId] : null;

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
  }, [openArtifactIds, artifactPaneOpen, artifactPaneWidthPx]);

  // Draggable split resizer with 280px right / 360px left safety clamping
  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!artifactPaneOpen || !paneRef.current) return;
    const sheet = paneRef.current.parentElement;
    if (!sheet) return;

    e.preventDefault();
    setDragging(true);
    document.body.classList.add('is-resizing');

    const startX = e.clientX;
    const startW = paneRef.current.getBoundingClientRect().width;
    const sheetW = sheet.getBoundingClientRect().width;

    const onMove = (ev: PointerEvent) => {
      const dx = startX - ev.clientX;
      const minRight = 280;
      const maxRight = Math.max(minRight, sheetW - 360);
      const nextW = Math.round(Math.max(minRight, Math.min(maxRight, startW + dx)));
      setArtifactPaneWidth(nextW);
    };

    const onUp = () => {
      setDragging(false);
      document.body.classList.remove('is-resizing');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const handleCopyDoc = async () => {
    if (!activeDoc) return;
    try {
      await navigator.clipboard.writeText(activeDoc.content);
      setCopiedDoc(true);
      setTimeout(() => setCopiedDoc(false), 1600);
    } catch {
      showToast('复制失败');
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
              onWheel={(e) => {
                if (!tabsRef.current) return;
                if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                  e.preventDefault();
                  tabsRef.current.scrollLeft += e.deltaY;
                }
              }}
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
                    {doc.kind === 'code' ? <Code2 size={12.5} strokeWidth={1.6} /> : <FileText size={12.5} strokeWidth={1.6} />}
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
                className="canvas-icon-btn"
                style={{ width: 26, height: 26 }}
                title={copiedDoc ? '已复制' : '复制当前标签页内容'}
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
                {activeDoc.filePath && (
                  <div
                    className="mono"
                    style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 14 }}
                  >
                    {activeDoc.filePath}
                  </div>
                )}
                {activeDoc.kind === 'code' ? (
                  <div className="code-card" style={{ marginTop: 0 }}>
                    <div className="code-header">
                      <span className="mono">{activeDoc.title}</span>
                      <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                        {activeDoc.language ?? 'text'}
                      </span>
                    </div>
                    <HighlightedCode code={activeDoc.content} language={activeDoc.language ?? ''} />
                  </div>
                ) : (
                  <div className="agent-prose">
                    <MarkdownProse content={activeDoc.content} />
                  </div>
                )}
              </div>
            ) : (
              <div style={{ color: 'var(--text-muted)', fontSize: 13 }}>暂无打开的产物文档</div>
            )}
          </div>
        </div>
      </aside>
    </>
  );
}
