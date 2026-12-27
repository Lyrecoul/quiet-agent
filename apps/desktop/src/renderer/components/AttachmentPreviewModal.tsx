import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import type { AttachmentItem } from '@quiet-agent/core';
import { useSmoothWheelScroll } from '../hooks/useQuietScroll';
import { useModalFocusTrap } from '../hooks/useModalFocusTrap';
import { useAppStore } from '../store/useAppStore';
import { formatAttachmentSize } from '../utils/attachments';
import { GlisseSegmented } from './GlisseSegmented';

interface AttachmentPreviewModalProps {
  attachment: AttachmentItem | null;
  onClose: () => void;
}

type PreviewTab = 'pages' | 'text';

const PAGE_SPLIT_RE = /(?=\n--- 第 \d+ 页)/;

export const AttachmentPreviewModal = memo(function AttachmentPreviewModal({
  attachment,
  onClose,
}: AttachmentPreviewModalProps) {
  const isOpen = attachment !== null;
  const [displayed, setDisplayed] = useState<AttachmentItem | null>(attachment);
  const [activeTab, setActiveTab] = useState<PreviewTab>('pages');
  const [pageIdx, setPageIdx] = useState(0);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  // Retain content during the 260ms closing transition, then release decoded image memory
  useEffect(() => {
    if (attachment) {
      setDisplayed(attachment);
      const hasPages = Boolean(attachment.pageImages && attachment.pageImages.length > 0);
      setActiveTab(hasPages ? 'pages' : 'text');
      setPageIdx(0);
      return;
    }
    const timer = window.setTimeout(() => {
      setDisplayed(null);
    }, 280);
    return () => window.clearTimeout(timer);
  }, [attachment]);

  const pageImages = displayed?.pageImages ?? [];
  const hasPageImages = pageImages.length > 0;
  const hasText = Boolean(displayed?.textContent && displayed.textContent.length > 0);
  const showModeSwitch = Boolean(displayed && !displayed.imageDataUrl && hasPageImages && hasText);

  // Reset scroll top when switching attachment, tab, or page
  useEffect(() => {
    if (bodyRef.current) {
      bodyRef.current.scrollTop = 0;
    }
  }, [displayed?.id, activeTab, pageIdx]);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap(isOpen, dialogRef);

  useEffect(() => {
    if (!isOpen) return;
    useAppStore.getState().adjustAttachmentPreviewOpenCount(1);
    return () => {
      useAppStore.getState().adjustAttachmentPreviewOpenCount(-1);
    };
  }, [isOpen]);

  useSmoothWheelScroll(bodyRef, {
    rebindKey: `${isOpen}-${displayed?.id ?? 'none'}-${activeTab}-${pageIdx}`,
  });

  // Keyboard navigation: Esc to close, Left/Right to flip document pages
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (activeTab === 'pages' && pageImages.length > 1) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          setPageIdx((i) => Math.max(0, i - 1));
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          setPageIdx((i) => Math.min(pageImages.length - 1, i + 1));
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, onClose, activeTab, pageImages.length]);

  // Split long extracted text into lightweight blocks so Chromium can skip offscreen layout/paint
  const textSections = useMemo(() => {
    const raw = displayed?.textContent ?? '';
    if (!raw) return [];
    if (raw.length <= 4_000) return [raw];
    const byPage = raw.split(PAGE_SPLIT_RE).map((s) => s.replace(/^\n+/, '')).filter(Boolean);
    if (byPage.length > 1) return byPage;
    // Fallback chunking for single huge block without page headers
    const chunks: string[] = [];
    const lines = raw.split('\n');
    let buf: string[] = [];
    let len = 0;
    for (const line of lines) {
      buf.push(line);
      len += line.length + 1;
      if (len >= 2_400) {
        chunks.push(buf.join('\n'));
        buf = [];
        len = 0;
      }
    }
    if (buf.length > 0) chunks.push(buf.join('\n'));
    return chunks;
  }, [displayed?.textContent]);

  const currentPage = pageImages[Math.min(pageIdx, Math.max(0, pageImages.length - 1))];

  return createPortal(
    <div
      className={`modal-backdrop attach-preview-backdrop${isOpen ? ' open' : ''}`}
      aria-hidden={!isOpen}
      inert={!isOpen || undefined}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="attach-preview-modal elevated-popover"
        role="dialog"
        aria-modal="true"
        aria-label={displayed ? `预览附件 ${displayed.name}` : '预览附件'}
        onClick={(e) => e.stopPropagation()}
      >
        {displayed && (
          <>
            <div className="attach-preview-head">
              <div className="attach-preview-title">
                <span className="mono user-attach-ext">{displayed.extLabel}</span>
                <span className="truncate" title={displayed.name}>
                  {displayed.name}
                </span>
                <span className="mono user-attach-size">
                  {displayed.documentMeta
                    ? `${displayed.documentMeta.pageCount} 页 · ${formatAttachmentSize(displayed.sizeBytes)}`
                    : formatAttachmentSize(displayed.sizeBytes)}
                </span>
              </div>

              <div className="attach-preview-head-actions">
                {showModeSwitch && (
                  <GlisseSegmented<PreviewTab>
                    value={activeTab}
                    onChange={setActiveTab}
                    options={[
                      { value: 'pages', label: `页面预览 (${pageImages.length})` },
                      { value: 'text', label: '提取文本' },
                    ]}
                  />
                )}
                <button
                  type="button"
                  className="canvas-icon-btn"
                  style={{ width: 26, height: 26 }}
                  aria-label="关闭预览"
                  onClick={onClose}
                >
                  <X size={15} strokeWidth={1.6} />
                </button>
              </div>
            </div>

            {!displayed.imageDataUrl && activeTab === 'pages' && pageImages.length > 1 && (
              <div className="attach-preview-pagebar">
                <button
                  type="button"
                  className="attach-preview-nav-btn"
                  disabled={pageIdx <= 0}
                  title="上一页 (←)"
                  aria-label="上一页"
                  onClick={() => setPageIdx((i) => Math.max(0, i - 1))}
                >
                  <ChevronLeft size={14} strokeWidth={1.8} />
                </button>
                <div className="attach-preview-page-pills">
                  {pageImages.map((img, idx) => (
                    <button
                      key={img.pageNumber}
                      type="button"
                      className={`attach-preview-page-pill mono${idx === pageIdx ? ' active' : ''}`}
                      onClick={() => setPageIdx(idx)}
                    >
                      第 {img.pageNumber} 页
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className="attach-preview-nav-btn"
                  disabled={pageIdx >= pageImages.length - 1}
                  title="下一页 (→)"
                  aria-label="下一页"
                  onClick={() => setPageIdx((i) => Math.min(pageImages.length - 1, i + 1))}
                >
                  <ChevronRight size={14} strokeWidth={1.8} />
                </button>
              </div>
            )}

            <div className="attach-preview-body" ref={bodyRef}>
              {displayed.imageDataUrl ? (
                <img
                  src={displayed.imageDataUrl}
                  alt={displayed.name}
                  decoding="async"
                  className="attach-preview-img"
                />
              ) : activeTab === 'pages' && currentPage ? (
                <figure className="attach-preview-page-stage">
                  <img
                    key={currentPage.pageNumber}
                    src={currentPage.dataUrl}
                    alt={currentPage.label ?? `第 ${currentPage.pageNumber} 页`}
                    decoding="async"
                    className="attach-preview-page-full"
                  />
                  <figcaption className="attach-preview-page-caption mono">
                    第 {currentPage.pageNumber} 页
                    {displayed.documentMeta
                      ? ` / 共 ${displayed.documentMeta.pageCount} 页`
                      : pageImages.length > 1
                        ? ` / 共 ${pageImages.length} 页`
                        : ''}
                  </figcaption>
                </figure>
              ) : textSections.length > 0 ? (
                <div className="attach-preview-text-list">
                  {textSections.map((section, idx) => (
                    <pre key={idx} className="attach-preview-text mono">
                      {section}
                    </pre>
                  ))}
                </div>
              ) : (
                <div
                  style={{
                    padding: '48px 24px',
                    textAlign: 'center',
                    fontSize: 13.5,
                    color: 'var(--text-muted)',
                  }}
                >
                  该附件暂无可预览的图片或文本内容
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>,
    document.body
  );
});
