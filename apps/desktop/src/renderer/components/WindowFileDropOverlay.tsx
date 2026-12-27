import { useCallback, useEffect, useRef, useState } from 'react';
import { FileUp, ImagePlus } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import {
  extractDroppedFiles,
  inspectDragFiles,
  isFileDragEvent,
  type DragFilesPreview,
} from '../utils/attachments';

function isBlockedByModal(): boolean {
  const s = useAppStore.getState();
  return Boolean(s.settingsOpen || s.commandPaletteOpen || s.pendingExternalLink);
}

function focusComposerAfterDrop(): void {
  requestAnimationFrame(() => {
    if (isBlockedByModal()) return;
    const ta = document.querySelector<HTMLTextAreaElement>('#composerIsland .composer-textarea');
    if (ta && document.activeElement !== ta) {
      ta.focus({ preventScroll: true });
    }
  });
}

function isExplicitlyDraggableTarget(target: EventTarget | null): boolean {
  const el =
    target instanceof Element
      ? target
      : target instanceof Node
        ? target.parentElement
        : null;
  return Boolean(el?.closest('[draggable="true"]'));
}

function isLocalDropzoneTarget(target: EventTarget | null): boolean {
  const el =
    target instanceof Element
      ? target
      : target instanceof Node
        ? target.parentElement
        : null;
  return Boolean(el?.closest('[data-local-dropzone="true"]'));
}

export function WindowFileDropOverlay() {
  const [isDragging, setIsDragging] = useState(false);
  const [preview, setPreview] = useState<DragFilesPreview>({ fileCount: 0, allImages: false });

  const dragDepthRef = useRef(0);
  const internalDragRef = useRef(false);

  const resetDragState = useCallback(() => {
    dragDepthRef.current = 0;
    setIsDragging(false);
  }, []);

  useEffect(() => {
    const onDragStartCapture = (e: DragEvent) => {
      // Prevent Chromium's native HTML5 drag-and-drop for selected text/math, links, and
      // images unless an element explicitly opts in via `draggable="true"`.
      // On Linux Ozone Wayland (Electron 36 / Chromium 136 + KWin), starting an internal OS
      // drag session via `WaylandDataDragController` can freeze the window's input loop.
      // External OS file drops into the window never dispatch `dragstart` in the renderer.
      if (!isExplicitlyDraggableTarget(e.target)) {
        e.preventDefault();
      }
    };

    const onDragStartBubble = (e: DragEvent) => {
      // Cancelled `dragstart` events never fire `dragend`, so only mark an active internal
      // drag when the drag actually starts — otherwise external file drops would be ignored.
      if (e.defaultPrevented) return;
      internalDragRef.current = true;
    };

    const onDragEnd = () => {
      internalDragRef.current = false;
      resetDragState();
    };

    const onDragEnter = (e: DragEvent) => {
      if (internalDragRef.current) return;
      if (isLocalDropzoneTarget(e.target)) return;
      if (!isFileDragEvent(e.dataTransfer)) return;
      e.preventDefault();
      if (isBlockedByModal()) {
        resetDragState();
        return;
      }

      dragDepthRef.current += 1;
      const nextPreview = inspectDragFiles(e.dataTransfer);
      if (dragDepthRef.current === 1) {
        useAppStore.getState().closeAllOverlays();
        setPreview(nextPreview);
        setIsDragging(true);
      } else if (nextPreview.fileCount > 0) {
        setPreview((prev) => (prev.fileCount === 0 ? nextPreview : prev));
      }
    };

    const onDragOver = (e: DragEvent) => {
      if (internalDragRef.current) return;
      if (isLocalDropzoneTarget(e.target)) return;
      if (!isFileDragEvent(e.dataTransfer)) return;
      e.preventDefault();

      if (isBlockedByModal()) {
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
        resetDragState();
        return;
      }

      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';

      // Self-heal if dragenter was missed when entering rapidly from outside the OS window
      if (dragDepthRef.current <= 0) {
        dragDepthRef.current = 1;
        useAppStore.getState().closeAllOverlays();
        setPreview(inspectDragFiles(e.dataTransfer));
        setIsDragging(true);
      }
    };

    const onDragLeave = (e: DragEvent) => {
      if (internalDragRef.current) return;
      if (dragDepthRef.current <= 0) return;

      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      const leftViewport =
        e.relatedTarget === null &&
        (e.clientX <= 0 ||
          e.clientY <= 0 ||
          e.clientX >= window.innerWidth ||
          e.clientY >= window.innerHeight);

      if (dragDepthRef.current === 0 || leftViewport) {
        resetDragState();
      }
    };

    const onDrop = (e: DragEvent) => {
      const wasInternal = internalDragRef.current;
      internalDragRef.current = false;
      resetDragState();

      if (wasInternal) return;
      if (isLocalDropzoneTarget(e.target)) return;
      if (!isFileDragEvent(e.dataTransfer)) return;
      e.preventDefault();

      if (isBlockedByModal()) return;

      const { files, skippedDirectories } = extractDroppedFiles(e.dataTransfer);
      const store = useAppStore.getState();

      if (files.length > 0) {
        void store.ingestAttachmentFiles(files).then((addedCount) => {
          if (addedCount > 0 && !useAppStore.getState().activeEditingTurn) {
            focusComposerAfterDrop();
          }
        });
      }

      if (skippedDirectories.length > 0) {
        if (files.length > 0) {
          const dirText =
            skippedDirectories.length === 1
              ? `「${skippedDirectories[0]}」`
              : `共 ${skippedDirectories.length} 个`;
          store.showToast(`已跳过文件夹${dirText}，暂不支持直接拖入文件夹`);
        } else if (skippedDirectories.length === 1) {
          store.showToast(`暂不支持直接拖入文件夹「${skippedDirectories[0]}」，请拖入具体文件`);
        } else {
          store.showToast(`暂不支持直接拖入文件夹（共 ${skippedDirectories.length} 个），请拖入具体文件`);
        }
      }
    };

    const onWindowBlur = () => {
      internalDragRef.current = false;
      resetDragState();
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        internalDragRef.current = false;
        resetDragState();
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && dragDepthRef.current > 0) {
        resetDragState();
      }
    };

    window.addEventListener('dragstart', onDragStartCapture, true);
    window.addEventListener('dragstart', onDragStartBubble, false);
    window.addEventListener('dragend', onDragEnd, true);
    window.addEventListener('dragenter', onDragEnter, true);
    window.addEventListener('dragover', onDragOver, true);
    window.addEventListener('dragleave', onDragLeave, true);
    window.addEventListener('drop', onDrop, true);
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('keydown', onKeyDown, true);

    return () => {
      window.removeEventListener('dragstart', onDragStartCapture, true);
      window.removeEventListener('dragstart', onDragStartBubble, false);
      window.removeEventListener('dragend', onDragEnd, true);
      window.removeEventListener('dragenter', onDragEnter, true);
      window.removeEventListener('dragover', onDragOver, true);
      window.removeEventListener('dragleave', onDragLeave, true);
      window.removeEventListener('drop', onDrop, true);
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [resetDragState]);

  const titleText =
    preview.fileCount > 0
      ? preview.allImages
        ? `松开以添加 ${preview.fileCount} 张图片`
        : `松开以添加 ${preview.fileCount} 个附件`
      : '松开以添加附件';

  const Icon = preview.fileCount > 0 && preview.allImages ? ImagePlus : FileUp;

  return (
    <div
      className={`file-drop-overlay${isDragging ? ' open' : ''}`}
      aria-hidden={!isDragging}
    >
      <div className="file-drop-frame">
        <div className="file-drop-card">
          <div className="file-drop-icon">
            <Icon size={20} strokeWidth={1.5} />
          </div>
          <div className="file-drop-title">{titleText}</div>
          <div className="file-drop-desc">支持 PDF、DOCX、PPTX、XLSX、图片、代码与文本 · 拖放到窗口任意位置即可</div>
        </div>
      </div>
    </div>
  );
}
