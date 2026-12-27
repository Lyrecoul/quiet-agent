import { lazy, Suspense, useEffect, useState } from 'react';
import {
  DEFAULT_CANVAS_BACKGROUND_SETTINGS,
  type RunEvent,
} from '@quiet-agent/core';
import { useAppStore } from './store/useAppStore';
import { SharedSvgDefs } from './components/icons/BrandAndProviderIcons';
import { Sidebar } from './components/Sidebar';
import { Topbar } from './components/Topbar';
import { ConversationStage } from './components/ConversationStage';
import { ContextMenu } from './components/ContextMenu';
import { WindowFileDropOverlay } from './components/WindowFileDropOverlay';
import { WindowControls } from './components/WindowControls';
import { PaperBackgroundLayer } from './components/PaperBackgroundLayer';
import { QuietToast } from './components/QuietToast';
import { installMathSelectionHandlers, getSelectedTextForCopy } from './utils/mathSelection';
import { installSmoothSelectionBackdrop } from './utils/smoothSelection';
import { installPanguDomAutoSpacing } from './utils/panguDom';
import { setCapturedContextTarget } from './utils/contextMenuTarget';

const ArtifactPane = lazy(() =>
  import('./components/ArtifactPane').then((m) => ({ default: m.ArtifactPane }))
);
const SettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal }))
);
const CommandPalette = lazy(() =>
  import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette }))
);
const ExternalLinkModal = lazy(() =>
  import('./components/ExternalLinkModal').then((m) => ({ default: m.ExternalLinkModal }))
);

const FONT_MAP = {
  serif: 'var(--font-serif)',
  sans: 'var(--font-sans)',
  mono: 'var(--font-mono)',
} as const;

const MEASURE_MAP = {
  narrow: '580px',
  standard: '680px',
  wide: '800px',
} as const;

export function App() {
  const theme = useAppStore((s) => s.settings.theme);
  const proseFont = useAppStore((s) => s.settings.proseFont);
  const readingMeasure = useAppStore((s) => s.settings.readingMeasure);
  const stickyPromptMode = useAppStore((s) => s.settings.stickyPromptMode);
  const autoPanguSpacing = useAppStore((s) => s.settings.autoPanguSpacing ?? true);
  const cjkTextAutospace = useAppStore((s) => s.settings.cjkTextAutospace ?? true);
  const canvasBackground = useAppStore((s) => s.settings.canvasBackground);
  const canvasBackgroundObjectUrl = useAppStore((s) => s.canvasBackgroundObjectUrl);
  const zenMode = useAppStore((s) => s.zenMode);
  const artifactPaneOpen = useAppStore((s) => s.artifactPaneOpen);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const commandPaletteOpen = useAppStore((s) => s.commandPaletteOpen);
  const hasPendingExternalLink = useAppStore((s) => Boolean(s.pendingExternalLink));
  const [artifactEverOpened, setArtifactEverOpened] = useState(artifactPaneOpen);
  const [settingsEverOpened, setSettingsEverOpened] = useState(settingsOpen);
  const [extLinkEverOpened, setExtLinkEverOpened] = useState(hasPendingExternalLink);

  useEffect(() => {
    if (artifactPaneOpen) setArtifactEverOpened(true);
  }, [artifactPaneOpen]);
  useEffect(() => {
    if (settingsOpen) setSettingsEverOpened(true);
  }, [settingsOpen]);
  useEffect(() => {
    if (hasPendingExternalLink) setExtLinkEverOpened(true);
  }, [hasPendingExternalLink]);
  const closeAllOverlays = useAppStore((s) => s.closeAllOverlays);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const toggleZenMode = useAppStore((s) => s.toggleZenMode);
  const closeSettings = useAppStore((s) => s.closeSettings);
  const dismissExternalLink = useAppStore((s) => s.dismissExternalLink);
  const handleRunEvent = useAppStore((s) => s.handleRunEvent);
  const hydrateFromDesktop = useAppStore((s) => s.hydrateFromDesktop);
  const applyModelsCatalogPayload = useAppStore((s) => s.applyModelsCatalogPayload);
  const applyMcpSnapshots = useAppStore((s) => s.applyMcpSnapshots);
  const applyBackgroundTasks = useAppStore((s) => s.applyBackgroundTasks);
  const applyConversationTitleUpdated = useAppStore((s) => s.applyConversationTitleUpdated);
  const setConversationTitleGenerating = useAppStore((s) => s.setConversationTitleGenerating);

  useEffect(() => {
    void hydrateFromDesktop();
  }, [hydrateFromDesktop]);

  useEffect(() => installMathSelectionHandlers(), []);

  useEffect(() => installSmoothSelectionBackdrop(), []);

  useEffect(() => {
    if (!window.quietAgent?.onModelsCatalogUpdated) return;
    return window.quietAgent.onModelsCatalogUpdated(applyModelsCatalogPayload);
  }, [applyModelsCatalogPayload]);

  useEffect(() => {
    if (!window.quietAgent?.onMcpStatusUpdated) return;
    return window.quietAgent.onMcpStatusUpdated(applyMcpSnapshots);
  }, [applyMcpSnapshots]);

  useEffect(() => {
    if (!window.quietAgent?.onBackgroundTasksUpdated) return;
    return window.quietAgent.onBackgroundTasksUpdated(applyBackgroundTasks);
  }, [applyBackgroundTasks]);

  useEffect(() => {
    const unsubUpdated = window.quietAgent?.onConversationTitleUpdated?.(
      applyConversationTitleUpdated
    );
    const unsubGenerating = window.quietAgent?.onConversationTitleGenerating?.(
      setConversationTitleGenerating
    );
    return () => {
      unsubUpdated?.();
      unsubGenerating?.();
    };
  }, [applyConversationTitleUpdated, setConversationTitleGenerating]);

  // Sync design tokens to <html> and <body>
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    document.documentElement.style.setProperty('--font-prose', FONT_MAP[proseFont]);
  }, [proseFont]);

  useEffect(() => {
    document.documentElement.style.setProperty('--measure-active', MEASURE_MAP[readingMeasure]);
  }, [readingMeasure]);

  useEffect(() => {
    document.body.classList.toggle('sticky-prompt-mode', stickyPromptMode);
  }, [stickyPromptMode]);

  useEffect(() => {
    if (!autoPanguSpacing) return;
    return installPanguDomAutoSpacing(document.body);
  }, [autoPanguSpacing]);

  useEffect(() => {
    document.documentElement.classList.toggle('no-text-autospace', !cjkTextAutospace);
  }, [cjkTextAutospace]);

  // Wire Electron IPC streaming events when running inside Electron, coalescing
  // high-frequency delta tokens per animation frame so rapid streaming never starves UI rendering.
  useEffect(() => {
    if (!window.quietAgent?.onRunEvent) return;
    let pendingDelta: Extract<RunEvent, { type: 'reasoning.delta' | 'text.delta' }> | null = null;
    let rafId = 0;

    const flushPending = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (pendingDelta) {
        const ev = pendingDelta;
        pendingDelta = null;
        handleRunEvent(ev);
      }
    };

    const unsubscribe = window.quietAgent.onRunEvent((ev) => {
      if (ev.type === 'reasoning.delta' || ev.type === 'text.delta') {
        if (
          pendingDelta &&
          pendingDelta.type === ev.type &&
          pendingDelta.itemId === ev.itemId &&
          pendingDelta.runId === ev.runId
        ) {
          pendingDelta = { ...pendingDelta, delta: pendingDelta.delta + ev.delta };
        } else {
          flushPending();
          pendingDelta = ev;
        }
        if (!rafId) {
          rafId = requestAnimationFrame(() => {
            rafId = 0;
            flushPending();
          });
        }
        return;
      }
      flushPending();
      handleRunEvent(ev);
    });

    return () => {
      flushPending();
      unsubscribe();
    };
  }, [handleRunEvent]);

  // Global keyboard shortcuts (⌘K palette, ⌘F find, ⌘N new chat, ⌘B sidebar, ⌘\ artifact, ⌘, settings, ⌘. Zen, Esc dismiss)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const isIme = e.isComposing || e.keyCode === 229;
      if (isIme) return;

      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();

      const hasModalBlocking = (s: ReturnType<typeof useAppStore.getState>) =>
        s.settingsOpen ||
        s.commandPaletteOpen ||
        Boolean(s.pendingExternalLink) ||
        s.attachmentPreviewOpenCount > 0;

      if (mod && key === 'k') {
        const state = useAppStore.getState();
        if (state.attachmentPreviewOpenCount > 0) return;
        e.preventDefault();
        setCommandPaletteOpen(true);
      } else if (mod && e.key === '.') {
        e.preventDefault();
        toggleZenMode();
      } else if (mod && e.key === ',') {
        const state = useAppStore.getState();
        if (state.attachmentPreviewOpenCount > 0) return;
        e.preventDefault();
        if (state.settingsOpen) {
          closeSettings();
        } else {
          state.openSettings('appearance');
        }
      } else if (mod && key === 'f') {
        const state = useAppStore.getState();
        if (
          !hasModalBlocking(state) &&
          state.activeConvId &&
          (state.turnsByConv[state.activeConvId]?.length ?? 0) > 0
        ) {
          e.preventDefault();
          state.openConversationFind();
        }
      } else if (mod && key === 'n') {
        const state = useAppStore.getState();
        if (!hasModalBlocking(state)) {
          e.preventDefault();
          state.startNewConversation();
        }
      } else if (mod && key === 'b') {
        const state = useAppStore.getState();
        if (!hasModalBlocking(state)) {
          e.preventDefault();
          state.toggleSidebar();
        }
      } else if (mod && e.key === '\\') {
        const state = useAppStore.getState();
        if (!hasModalBlocking(state)) {
          e.preventDefault();
          state.toggleArtifactPane();
        }
      } else if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        const state = useAppStore.getState();
        if (state.pendingExternalLink) {
          e.preventDefault();
          dismissExternalLink();
        } else if (state.commandPaletteOpen) {
          e.preventDefault();
          setCommandPaletteOpen(false);
        } else if (state.settingsOpen) {
          e.preventDefault();
          closeSettings();
        } else if (state.attachmentPreviewOpenCount > 0) {
          // Handled by AttachmentPreviewModal
          return;
        } else if (state.contextMenu.open) {
          e.preventDefault();
          state.closeContextMenu();
        } else if (state.activePopover !== null) {
          e.preventDefault();
          state.setActivePopover(null);
        } else if (state.conversationFindOpen) {
          e.preventDefault();
          state.setConversationFindOpen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeAllOverlays, closeSettings, dismissExternalLink, setCommandPaletteOpen, toggleZenMode]);

  // Global custom Glisse context menu (eliminates native OS/GTK context menus everywhere)
  useEffect(() => {
    const NON_TEXT_INPUT_TYPES = new Set([
      'checkbox',
      'radio',
      'range',
      'color',
      'file',
      'button',
      'submit',
      'reset',
      'hidden',
    ]);

    const getCodeBlockText = (el: HTMLElement | null): string => {
      const pre = el?.closest<HTMLElement>('.code-card')?.querySelector<HTMLElement>('pre');
      if (!pre) return '';
      const lineSpans = Array.from(pre.children);
      if (lineSpans.length > 0 && lineSpans.every((c) => c.tagName === 'SPAN')) {
        return lineSpans
          .map((s) => (s.textContent === '\u00a0' ? '' : (s.textContent ?? '')))
          .join('\n');
      }
      return pre.textContent ?? '';
    };

    const onContextMenu = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      e.preventDefault();

      const state = useAppStore.getState();
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (!target) {
        state.closeContextMenu();
        return;
      }

      // Case 1: Editable input / textarea
      const editableEl = target.closest<HTMLInputElement | HTMLTextAreaElement>('textarea, input');
      if (
        editableEl &&
        !(
          editableEl.tagName === 'INPUT' &&
          NON_TEXT_INPUT_TYPES.has((editableEl as HTMLInputElement).type.toLowerCase())
        )
      ) {
        const isDisabled = editableEl.disabled;
        const isReadOnly = editableEl.readOnly;
        let selStart = 0;
        let selEnd = 0;
        let selectedText = '';
        try {
          selStart = editableEl.selectionStart ?? 0;
          selEnd = editableEl.selectionEnd ?? 0;
          if (selEnd > selStart) {
            selectedText = editableEl.value.slice(selStart, selEnd);
          }
        } catch {
          const fallbackSel = window.getSelection()?.toString() ?? '';
          selectedText = fallbackSel;
        }
        const hasSelection = selectedText.length > 0;
        setCapturedContextTarget({
          editableEl,
          selStart,
          selEnd,
          selectAllContainer: null,
        });
        state.openAppContextMenu({
          kind: 'editable',
          x: e.clientX,
          y: e.clientY,
          selectedText,
          canCut: hasSelection && !isDisabled && !isReadOnly,
          canCopy: hasSelection,
          canPaste: !isDisabled && !isReadOnly,
          canSelectAll: editableEl.value.length > 0 && !isDisabled,
        });
        return;
      }

      const selectedText = getSelectedTextForCopy();
      const linkEl = target.closest<HTMLAnchorElement>('a[href]');
      const rawHref = linkEl?.getAttribute('href')?.trim() ?? '';
      const linkHref = rawHref && !rawHref.startsWith('#') ? rawHref : '';
      const linkLabel = linkEl?.textContent?.trim() ?? '';
      const codePre = target.closest<HTMLElement>('.code-card')?.querySelector<HTMLElement>('pre') ?? null;
      const codeText = codePre ? getCodeBlockText(target) : '';

      // Case 2: Inside a conversation turn (assistant reply or user message)
      const turnEl = target.closest<HTMLElement>('.turn[data-turn-id]');
      if (turnEl) {
        const turnId = turnEl.getAttribute('data-turn-id');
        const isUserRow = Boolean(target.closest('.user-row'));
        const selectAllContainer =
          codePre ??
          target.closest<HTMLElement>('.agent-prose, .user-bubble, .trace-timeline') ??
          turnEl;
        setCapturedContextTarget({
          editableEl: null,
          selStart: 0,
          selEnd: 0,
          selectAllContainer,
        });
        state.openAppContextMenu({
          kind: isUserRow ? 'user_message' : 'assistant',
          x: e.clientX,
          y: e.clientY,
          turnId,
          selectedText,
          codeText,
          linkHref,
          linkLabel,
        });
        return;
      }

      // Case 3: Elsewhere with selected text, link, code block, or readable artifact document
      const readableContainer =
        codePre ?? target.closest<HTMLElement>('.artifact-doc, .mermaid-source, .ext-link-url-box');
      if (selectedText.trim().length > 0 || linkHref || codeText || readableContainer) {
        setCapturedContextTarget({
          editableEl: null,
          selStart: 0,
          selEnd: 0,
          selectAllContainer: readableContainer,
        });
        state.openAppContextMenu({
          kind: 'selection',
          x: e.clientX,
          y: e.clientY,
          selectedText,
          codeText,
          linkHref,
          linkLabel,
        });
        return;
      }

      // Case 4: Empty chrome — close any open context menu, show nothing
      state.closeContextMenu();
    };

    const onBlur = () => {
      useAppStore.getState().closeContextMenu();
    };

    const onWheel = (e: WheelEvent) => {
      const state = useAppStore.getState();
      if (!state.contextMenu.open) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (target?.closest('.context-menu')) return;
      state.closeContextMenu();
    };

    window.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('blur', onBlur);
    window.addEventListener('wheel', onWheel, { passive: true });
    return () => {
      window.removeEventListener('contextmenu', onContextMenu);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('wheel', onWheel);
    };
  }, []);

  const canvasBg = canvasBackground ?? DEFAULT_CANVAS_BACKGROUND_SETTINGS;
  const hasPaperBg = Boolean(canvasBg.enabled && canvasBackgroundObjectUrl);

  return (
    <>
      <SharedSvgDefs />

      <div
        className={`app-shell${zenMode ? ' zen-mode' : ''}`}
        onClick={() => closeAllOverlays()}
      >
        <Sidebar />

        <main
          className={`paper-sheet${artifactPaneOpen ? ' has-artifact-open' : ''}${hasPaperBg ? ' has-paper-bg' : ''}${hasPaperBg && canvasBg.readabilityScrim ? ' has-readability-scrim' : ''}`}
        >
          {hasPaperBg && (
            <PaperBackgroundLayer
              imageUrl={canvasBackgroundObjectUrl}
              config={canvasBg}
              variant="canvas"
            />
          )}
          <div className="main-column">
            <Topbar />
            <ConversationStage />
          </div>
          {artifactEverOpened && (
            <Suspense fallback={null}>
              <ArtifactPane />
            </Suspense>
          )}
          <WindowControls />
        </main>
      </div>

      <ContextMenu />
      <WindowFileDropOverlay />
      {settingsEverOpened && (
        <Suspense fallback={null}>
          <SettingsModal />
        </Suspense>
      )}
      {commandPaletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette />
        </Suspense>
      )}
      {extLinkEverOpened && (
        <Suspense fallback={null}>
          <ExternalLinkModal />
        </Suspense>
      )}

      <QuietToast />
    </>
  );
}
