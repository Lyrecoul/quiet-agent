import { useEffect } from 'react';
import {
  DEFAULT_CANVAS_BACKGROUND_SETTINGS,
  type RunEvent,
} from '@quiet-agent/core';
import { useAppStore } from './store/useAppStore';
import { SharedSvgDefs } from './components/icons/BrandAndProviderIcons';
import { Sidebar } from './components/Sidebar';
import { Topbar } from './components/Topbar';
import { ConversationStage } from './components/ConversationStage';
import { ArtifactPane } from './components/ArtifactPane';
import { ContextMenu } from './components/ContextMenu';
import { SettingsModal } from './components/SettingsModal';
import { CommandPalette } from './components/CommandPalette';
import { ExternalLinkModal } from './components/ExternalLinkModal';
import { WindowFileDropOverlay } from './components/WindowFileDropOverlay';
import { WindowControls } from './components/WindowControls';
import { PaperBackgroundLayer } from './components/PaperBackgroundLayer';
import { QuietToast } from './components/QuietToast';
import { installMathSelectionHandlers } from './utils/mathSelection';
import { installSmoothSelectionBackdrop } from './utils/smoothSelection';
import { installPanguDomAutoSpacing } from './utils/panguDom';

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
  const settings = useAppStore((s) => s.settings);
  const canvasBackgroundObjectUrl = useAppStore((s) => s.canvasBackgroundObjectUrl);
  const zenMode = useAppStore((s) => s.zenMode);
  const artifactPaneOpen = useAppStore((s) => s.artifactPaneOpen);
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
    document.documentElement.setAttribute('data-theme', settings.theme);
  }, [settings.theme]);

  useEffect(() => {
    document.documentElement.style.setProperty('--font-prose', FONT_MAP[settings.proseFont]);
  }, [settings.proseFont]);

  useEffect(() => {
    document.documentElement.style.setProperty('--measure-active', MEASURE_MAP[settings.readingMeasure]);
  }, [settings.readingMeasure]);

  useEffect(() => {
    document.body.classList.toggle('sticky-prompt-mode', settings.stickyPromptMode);
  }, [settings.stickyPromptMode]);

  useEffect(() => {
    if (!(settings.autoPanguSpacing ?? true)) return;
    return installPanguDomAutoSpacing(document.body);
  }, [settings.autoPanguSpacing]);

  useEffect(() => {
    document.documentElement.classList.toggle(
      'no-text-autospace',
      !(settings.cjkTextAutospace ?? true)
    );
  }, [settings.cjkTextAutospace]);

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

      if (mod && key === 'k') {
        e.preventDefault();
        setCommandPaletteOpen(true);
      } else if (mod && e.key === '.') {
        e.preventDefault();
        toggleZenMode();
      } else if (mod && e.key === ',') {
        e.preventDefault();
        const state = useAppStore.getState();
        if (state.settingsOpen) {
          closeSettings();
        } else {
          state.openSettings('appearance');
        }
      } else if (mod && key === 'f') {
        const state = useAppStore.getState();
        if (
          !state.settingsOpen &&
          !state.commandPaletteOpen &&
          !state.pendingExternalLink &&
          state.activeConvId &&
          (state.turnsByConv[state.activeConvId]?.length ?? 0) > 0
        ) {
          e.preventDefault();
          state.openConversationFind();
        }
      } else if (mod && key === 'n') {
        const state = useAppStore.getState();
        if (!state.settingsOpen && !state.commandPaletteOpen && !state.pendingExternalLink) {
          e.preventDefault();
          state.startNewConversation();
        }
      } else if (mod && key === 'b') {
        const state = useAppStore.getState();
        if (!state.settingsOpen && !state.commandPaletteOpen && !state.pendingExternalLink) {
          e.preventDefault();
          state.toggleSidebar();
        }
      } else if (mod && e.key === '\\') {
        const state = useAppStore.getState();
        if (!state.settingsOpen && !state.commandPaletteOpen && !state.pendingExternalLink) {
          e.preventDefault();
          state.toggleArtifactPane();
        }
      } else if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        const state = useAppStore.getState();
        if (state.pendingExternalLink) {
          dismissExternalLink();
        } else if (state.commandPaletteOpen) {
          setCommandPaletteOpen(false);
        } else if (state.contextMenu.open) {
          state.closeContextMenu();
        } else if (state.activePopover !== null) {
          state.setActivePopover(null);
        } else if (state.conversationFindOpen) {
          state.setConversationFindOpen(false);
        } else if (state.settingsOpen) {
          closeSettings();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeAllOverlays, closeSettings, dismissExternalLink, setCommandPaletteOpen, toggleZenMode]);

  const canvasBg = settings.canvasBackground ?? DEFAULT_CANVAS_BACKGROUND_SETTINGS;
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
          <ArtifactPane />
          <WindowControls />
        </main>
      </div>

      <ContextMenu />
      <WindowFileDropOverlay />
      <SettingsModal />
      <CommandPalette />
      <ExternalLinkModal />

      <QuietToast />
    </>
  );
}
