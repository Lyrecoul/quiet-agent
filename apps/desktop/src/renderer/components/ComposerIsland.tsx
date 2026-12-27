import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  Clock,
  FileCode2,
  GitBranch,
  ListPlus,
  MessageSquare,
  Monitor,
  Pencil,
  Plus,
  Reply,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { DEFAULT_SANDBOX_POLICY, formatComplexityReasons, type AttachmentItem, type QuotedReplyRef } from '@quiet-agent/core';
import { useAppStore, type QueuedMessage } from '../store/useAppStore';
import { useOfficeCaret } from '../hooks/useOfficeCaret';
import { formatAttachmentSize } from '../utils/attachments';
import { formatModShortcut } from '../utils/platform';
import { ModelSelector } from './ModelSelector';
import { PermissionSelector } from './PermissionSelector';
import { WebSearchSelector } from './WebSearchSelector';
import { ContextHoverCard, ContextMeterTrigger } from './ContextMeter';
import { BackgroundTasksPopover } from './BackgroundTasksPopover';
import { AttachmentPreviewModal } from './AttachmentPreviewModal';

interface ComposerIslandProps {
  centered?: boolean;
  showScrollDown: boolean;
  onScrollToLatest: () => void;
  onJumpToQuote?: (quote: QuotedReplyRef) => void;
}

interface SlashCommandDef {
  cmd: string;
  label: string;
  desc: string;
}

const EMPTY_QUEUE: QueuedMessage[] = [];

const SLASH_COMMANDS: SlashCommandDef[] = [
  { cmd: '/plan', label: '/plan', desc: '先输出分步实施计划，确认后再动手修改' },
  { cmd: '/title', label: '/title', desc: '立即用 AI 为当前会话生成标题' },
  { cmd: '/compact', label: '/compact', desc: '立即压缩当前会话的历史上下文' },
  { cmd: '/clear', label: '/clear', desc: '开启新的空白对话' },
];

function getExtBadgeClass(ext: string): string {
  const lower = ext.toLowerCase();
  if (lower === 'pdf') return 'attach-badge pdf';
  if (lower === 'pptx' || lower === 'ppt') return 'attach-badge pptx';
  if (lower === 'docx' || lower === 'docm' || lower === 'doc') return 'attach-badge docx';
  if (lower === 'xlsx' || lower === 'xlsm' || lower === 'xls') return 'attach-badge xlsx';
  if (lower === 'md' || lower === 'markdown') return 'attach-badge md';
  if (lower === 'css' || lower === 'scss') return 'attach-badge css';
  if (lower === 'png' || lower === 'jpg' || lower === 'jpeg' || lower === 'webp' || lower === 'svg') {
    return 'attach-badge img';
  }
  return 'attach-badge md';
}

export const ComposerIsland = memo(function ComposerIsland({ centered = false, showScrollDown, onScrollToLatest, onJumpToQuote }: ComposerIslandProps) {
  const draft = useAppStore((s) => s.draft);
  const setDraft = useAppStore((s) => s.setDraft);
  const quotedReply = useAppStore((s) => s.quotedReply);
  const clearQuotedReply = useAppStore((s) => s.clearQuotedReply);
  const composerFocusNonce = useAppStore((s) => s.composerFocusNonce);
  const attachments = useAppStore((s) => s.attachments);
  const ingestAttachmentFiles = useAppStore((s) => s.ingestAttachmentFiles);
  const removeAttachment = useAppStore((s) => s.removeAttachment);
  const showEnvBar = useAppStore((s) => s.settings.showEnvBar);
  const agentMode = useAppStore((s) => s.settings.activeAgentMode);
  const setAgentMode = useAppStore((s) => s.setAgentMode);
  const sandboxPolicy = useAppStore((s) => s.settings.sandbox) ?? DEFAULT_SANDBOX_POLICY;
  const sandboxCaps = useAppStore((s) => s.sandboxCapabilities);
  const setShowEnvBar = useAppStore((s) => s.setShowEnvBar);
  const openSettings = useAppStore((s) => s.openSettings);
  const projects = useAppStore((s) => s.projects);
  const skills = useAppStore((s) => s.skills);
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const activeConvId = useAppStore((s) => s.activeConvId);
  const conversations = useAppStore((s) => s.conversations);
  const runningId = useAppStore((s) => s.runningId);
  const runningConvId = useAppStore((s) => s.runningConvId);
  const queueBehavior = useAppStore((s) => s.settings.queueBehavior);
  const queuedMessagesByConv = useAppStore((s) => s.queuedMessagesByConv);
  const pendingApprovalConvId = useAppStore((s) => s.pendingApprovalConvId);
  const pendingQuestionConvId = useAppStore((s) => s.pendingQuestionConvId);
  const sendMessage = useAppStore((s) => s.sendMessage);
  const enqueueMessage = useAppStore((s) => s.enqueueMessage);
  const removeQueuedMessage = useAppStore((s) => s.removeQueuedMessage);
  const editQueuedMessage = useAppStore((s) => s.editQueuedMessage);
  const sendQueuedMessageNow = useAppStore((s) => s.sendQueuedMessageNow);
  const interruptAndSend = useAppStore((s) => s.interruptAndSend);
  const selectConversation = useAppStore((s) => s.selectConversation);
  const stopGeneration = useAppStore((s) => s.stopGeneration);
  const compactContext = useAppStore((s) => s.compactContext);
  const generateConversationTitle = useAppStore((s) => s.generateConversationTitle);
  const startNewConversation = useAppStore((s) => s.startNewConversation);
  const activePopover = useAppStore((s) => s.activePopover);
  const setActivePopover = useAppStore((s) => s.setActivePopover);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const commandPaletteOpen = useAppStore((s) => s.commandPaletteOpen);
  const conversationFindOpen = useAppStore((s) => s.conversationFindOpen);
  const showToast = useAppStore((s) => s.showToast);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const caretStageRef = useRef<HTMLDivElement | null>(null);
  const caretRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const attachShellRef = useRef<HTMLDivElement | null>(null);
  const attachInnerRef = useRef<HTMLDivElement | null>(null);
  const isComposingRef = useRef(false);
  const prevRunningIdRef = useRef<string | null>(runningId);
  const prevPendingApprovalRef = useRef<string | null>(pendingApprovalConvId);
  const prevPendingQuestionRef = useRef<string | null>(pendingQuestionConvId);

  const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
  const [suggestIdx, setSuggestIdx] = useState(0);
  const [dismissedSuggestKey, setDismissedSuggestKey] = useState<string | null>(null);
  const [previewAttachment, setPreviewAttachment] = useState<AttachmentItem | null>(null);
  const [ctxCardOpen, setCtxCardOpen] = useState(false);
  const [exitingDraft, setExitingDraft] = useState<{
    id: number;
    text: string;
    scrollTop: number;
    height: number;
  } | null>(null);
  const exitGhostTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ctxCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ctxLoadingRef = useRef(false);
  const suggestItemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const previewAttachmentRef = useRef<AttachmentItem | null>(null);
  previewAttachmentRef.current = previewAttachment;

  useOfficeCaret(textareaRef, caretStageRef, caretRef, draft);

  // Exact Expo-Out height sync for `.composer-attachments-shell` (single persistent observer)
  const attachLenRef = useRef(attachments.length);
  attachLenRef.current = attachments.length;
  useLayoutEffect(() => {
    const shell = attachShellRef.current;
    const inner = attachInnerRef.current;
    if (!shell || !inner) return;
    const syncHeight = () => {
      const targetH = attachLenRef.current === 0 ? 0 : inner.scrollHeight;
      shell.style.height = `${targetH}px`;
    };
    syncHeight();
    const ro = new ResizeObserver(syncHeight);
    ro.observe(inner);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const shell = attachShellRef.current;
    const inner = attachInnerRef.current;
    if (!shell || !inner) return;
    shell.style.height = `${attachments.length === 0 ? 0 : inner.scrollHeight}px`;
  }, [attachments.length]);

  const openCtxCard = () => {
    if (ctxCloseTimerRef.current) clearTimeout(ctxCloseTimerRef.current);
    setCtxCardOpen(true);
  };

  const scheduleCloseCtxCard = () => {
    if (ctxLoadingRef.current) return;
    if (ctxCloseTimerRef.current) clearTimeout(ctxCloseTimerRef.current);
    ctxCloseTimerRef.current = setTimeout(() => {
      ctxCloseTimerRef.current = null;
      setCtxCardOpen(false);
    }, 180);
  };

  const pendingExternalLink = useAppStore((s) => Boolean(s.pendingExternalLink));
  const contextMenuOpen = useAppStore((s) => s.contextMenu.open);
  useEffect(() => {
    if (
      ctxCardOpen &&
      (activePopover !== null ||
        settingsOpen ||
        commandPaletteOpen ||
        conversationFindOpen ||
        pendingExternalLink ||
        contextMenuOpen)
    ) {
      if (ctxCloseTimerRef.current) {
        clearTimeout(ctxCloseTimerRef.current);
        ctxCloseTimerRef.current = null;
      }
      setCtxCardOpen(false);
    }
  }, [
    ctxCardOpen,
    activePopover,
    settingsOpen,
    commandPaletteOpen,
    conversationFindOpen,
    pendingExternalLink,
    contextMenuOpen,
  ]);

  useEffect(() => {
    if (!ctxCardOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (ctxLoadingRef.current) return;
      const target = e.target as Element | null;
      if (target?.closest('.ctx-meter-trigger, .ctx-hover-card')) return;
      if (ctxCloseTimerRef.current) {
        clearTimeout(ctxCloseTimerRef.current);
        ctxCloseTimerRef.current = null;
      }
      setCtxCardOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) {
        if (ctxLoadingRef.current) return;
        e.preventDefault();
        if (ctxCloseTimerRef.current) {
          clearTimeout(ctxCloseTimerRef.current);
          ctxCloseTimerRef.current = null;
        }
        setCtxCardOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [ctxCardOpen]);

  useEffect(() => {
    return () => {
      if (ctxCloseTimerRef.current) {
        clearTimeout(ctxCloseTimerRef.current);
        ctxCloseTimerRef.current = null;
      }
      if (exitGhostTimerRef.current) {
        clearTimeout(exitGhostTimerRef.current);
        exitGhostTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (draft.length > 0 && exitingDraft !== null) {
      if (exitGhostTimerRef.current) {
        clearTimeout(exitGhostTimerRef.current);
        exitGhostTimerRef.current = null;
      }
      setExitingDraft(null);
    }
  }, [draft, exitingDraft]);

  useEffect(() => {
    if (exitGhostTimerRef.current) {
      clearTimeout(exitGhostTimerRef.current);
      exitGhostTimerRef.current = null;
    }
    setExitingDraft(null);
    setDismissedSuggestKey(null);
  }, [activeConvId]);

  const triggerDraftExitGhost = useCallback((rawText: string) => {
    if (!rawText.trim()) return;
    const scrollTop = textareaRef.current?.scrollTop ?? 0;
    const height = textareaRef.current?.clientHeight || 26;
    if (exitGhostTimerRef.current) {
      clearTimeout(exitGhostTimerRef.current);
      exitGhostTimerRef.current = null;
    }
    setExitingDraft({
      id: Date.now(),
      text: rawText,
      scrollTop,
      height,
    });
    exitGhostTimerRef.current = setTimeout(() => {
      exitGhostTimerRef.current = null;
      setExitingDraft(null);
    }, 280);
  }, []);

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
    const timer = setTimeout(() => {
      if (window.quietAgent?.listWorkspaceFiles) {
        void window.quietAgent
          .listWorkspaceFiles(activeProjectId, suggestTrigger.query)
          .then((files) => {
            if (!cancelled) {
              setWorkspaceFiles(files);
            }
          })
          .catch(() => {
            if (!cancelled) setWorkspaceFiles([]);
          });
      } else {
        setWorkspaceFiles([]);
      }
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [suggestTrigger?.kind, suggestTrigger?.query, activeProjectId]);

  const enabledSkills = useMemo(() => skills.filter((sk) => sk.enabled), [skills]);

  const suggestItems = useMemo(() => {
    if (!suggestTrigger) return [];
    if (suggestTrigger.kind === 'slash') {
      const q = suggestTrigger.query;
      const builtinMatches = SLASH_COMMANDS.filter(
        (c) => c.cmd.slice(1).includes(q) || c.desc.toLowerCase().includes(q)
      ).map((c) => ({
        key: c.cmd,
        title: c.label,
        meta: c.desc,
        kind: 'slash' as const,
        isSkill: false,
      }));
      const skillMatches = enabledSkills
        .filter(
          (sk) =>
            !q ||
            sk.slug.toLowerCase().includes(q) ||
            sk.name.toLowerCase().includes(q) ||
            sk.description.toLowerCase().includes(q)
        )
        .slice(0, 8)
        .map((sk) => ({
          key: `/${sk.slug}`,
          title: `/${sk.slug}`,
          meta: `${sk.name} · ${sk.description}`,
          kind: 'slash' as const,
          isSkill: true,
        }));
      return [...builtinMatches, ...skillMatches];
    }
    return workspaceFiles
      .filter((f) => !suggestTrigger.query || f.toLowerCase().includes(suggestTrigger.query))
      .slice(0, 8)
      .map((f) => ({ key: f, title: f, meta: '工作区文件', kind: 'mention' as const, isSkill: false }));
  }, [suggestTrigger, workspaceFiles, enabledSkills]);

  const suggestTriggerKey = suggestTrigger
    ? `${suggestTrigger.kind}:${suggestTrigger.tokenStart}:${suggestTrigger.query}`
    : null;
  const showSuggestPopover = Boolean(
    suggestTrigger && suggestItems.length > 0 && dismissedSuggestKey !== suggestTriggerKey
  );

  useEffect(() => {
    setSuggestIdx(0);
  }, [suggestTrigger?.kind, suggestTrigger?.query]);

  useEffect(() => {
    if (suggestTriggerKey === null && dismissedSuggestKey !== null) {
      setDismissedSuggestKey(null);
    }
  }, [suggestTriggerKey, dismissedSuggestKey]);

  useEffect(() => {
    if (!showSuggestPopover) return;
    suggestItemRefs.current[suggestIdx]?.scrollIntoView({ block: 'nearest' });
  }, [showSuggestPopover, suggestIdx, suggestItems]);

  // Resize textarea up to 160px without thrashing layout during active IME composition
  const syncTextareaHeight = useCallback((growOnly = false) => {
    const ta = textareaRef.current;
    if (!ta) return;
    if (growOnly) {
      if (ta.scrollHeight > ta.clientHeight) {
        const nextH = `${Math.min(160, Math.max(26, ta.scrollHeight))}px`;
        if (ta.style.height !== nextH) ta.style.height = nextH;
      }
      return;
    }
    const prevH = ta.style.height;
    const prevScrollTop = ta.scrollTop;
    ta.style.height = 'auto';
    const nextH = `${Math.min(160, Math.max(26, ta.scrollHeight))}px`;
    if (nextH !== prevH) {
      ta.style.height = nextH;
    } else {
      ta.style.height = prevH;
    }
    if (prevScrollTop > 0 && ta.scrollTop !== prevScrollTop) {
      ta.scrollTop = prevScrollTop;
    }
  }, []);

  // IME-safe external draft sync: never overwrite textarea.value while CJK IME is composing
  const prevDraftLenRef = useRef(draft.length);
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta || isComposingRef.current) return;
    if (ta.value !== draft) {
      ta.value = draft;
    }
    const grew = draft.length > prevDraftLenRef.current;
    prevDraftLenRef.current = draft.length;
    syncTextareaHeight(grew);
  }, [draft, syncTextareaHeight]);

  // Respectful focus helper: restores composer focus without stealing from modals, inputs, or text selection
  const canAutoFocusComposer = useCallback(() => {
    const state = useAppStore.getState();
    if (
      state.settingsOpen ||
      state.commandPaletteOpen ||
      state.conversationFindOpen ||
      state.pendingExternalLink ||
      state.contextMenu.open ||
      state.activePopover !== null ||
      state.sidebarRenameTarget !== null ||
      previewAttachmentRef.current !== null ||
      (state.activeConvId && state.pendingQuestionConvId === state.activeConvId)
    ) {
      return false;
    }
    const active = document.activeElement as HTMLElement | null;
    if (active && active !== document.body && active !== document.documentElement) {
      if (
        active === textareaRef.current ||
        active.tagName === 'INPUT' ||
        active.tagName === 'TEXTAREA' ||
        active.tagName === 'IFRAME' ||
        active.isContentEditable
      ) {
        return false;
      }
    }
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
      return false;
    }
    return true;
  }, []);

  const focusComposer = useCallback(
    (moveCaretToEnd = false) => {
      const ta = textareaRef.current;
      if (!ta || document.activeElement === ta) return;
      if (!canAutoFocusComposer()) return;
      ta.focus({ preventScroll: true });
      if (moveCaretToEnd) {
        const len = ta.value.length;
        ta.setSelectionRange(len, len);
      }
    },
    [canAutoFocusComposer]
  );

  // Preserve/activate composer focus on initial mount (including empty-state -> chat remount) & conversation switch
  useEffect(() => {
    const rafId = requestAnimationFrame(() => focusComposer(false));
    return () => cancelAnimationFrame(rafId);
  }, [centered, activeConvId, focusComposer]);

  // Focus composer immediately when user triggers quote-reply (button or right-click)
  useEffect(() => {
    if (composerFocusNonce === 0) return;
    const rafId = requestAnimationFrame(() => focusComposer(true));
    return () => cancelAnimationFrame(rafId);
  }, [composerFocusNonce, focusComposer]);

  // Auto-focus composer when AI finishes responding (runningId: active -> null)
  useEffect(() => {
    const wasRunning = prevRunningIdRef.current !== null;
    prevRunningIdRef.current = runningId;
    if (wasRunning && runningId === null) {
      const rafId = requestAnimationFrame(() => focusComposer(false));
      return () => cancelAnimationFrame(rafId);
    }
  }, [runningId, focusComposer]);

  // Restore composer focus after inline approval resolves (resolved card buttons collapse & blur to body)
  useEffect(() => {
    const hadPending = prevPendingApprovalRef.current !== null;
    prevPendingApprovalRef.current = pendingApprovalConvId;
    if (hadPending && pendingApprovalConvId === null) {
      const rafId = requestAnimationFrame(() => focusComposer(false));
      return () => cancelAnimationFrame(rafId);
    }
  }, [pendingApprovalConvId, focusComposer]);

  // Restore composer focus after inline question resolves
  useEffect(() => {
    const hadPending = prevPendingQuestionRef.current !== null;
    prevPendingQuestionRef.current = pendingQuestionConvId;
    if (hadPending && pendingQuestionConvId === null) {
      const rafId = requestAnimationFrame(() => focusComposer(false));
      return () => cancelAnimationFrame(rafId);
    }
  }, [pendingQuestionConvId, focusComposer]);

  // Seamless type-to-focus fallback: typing a character or starting IME anywhere on the canvas focuses composer
  useEffect(() => {
    const onWindowKeyDown = (e: KeyboardEvent) => {
      const ta = textareaRef.current;
      if (!ta || document.activeElement === ta) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const isImeKey = e.key === 'Process' || e.keyCode === 229;
      const isPrintable = e.key.length === 1 && e.key !== ' ';
      if (!isImeKey && !isPrintable) return;
      if (!canAutoFocusComposer()) return;
      ta.focus({ preventScroll: true });
    };
    window.addEventListener('keydown', onWindowKeyDown, true);
    return () => window.removeEventListener('keydown', onWindowKeyDown, true);
  }, [canAutoFocusComposer]);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? projects[0] ?? null;

  const applySuggestion = async (item: { key: string; kind: 'slash' | 'mention' }) => {
    if (item.kind === 'slash') {
      if (item.key === '/title') {
        setDraft('');
        if (!activeConvId) {
          showToast('当前尚无对话内容，无法生成标题');
          return;
        }
        await generateConversationTitle(activeConvId, { force: true });
        return;
      }
      if (item.key === '/compact') {
        setDraft('');
        showToast('正在压缩较早上下文…');
        const res = await compactContext();
        if (res.status === 'ok') {
          showToast('已压缩较早上下文为高密度摘要');
        } else {
          showToast(res.message ?? '上下文已处于精简状态');
        }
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

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    void ingestAttachmentFiles(e.target.files);
    e.target.value = '';
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedFiles = e.clipboardData?.files;
    if (pastedFiles && pastedFiles.length > 0) {
      e.preventDefault();
      void ingestAttachmentFiles(pastedFiles);
    }
  };

  const hasContent = Boolean(draft.trim() || attachments.length > 0);
  const isRunningHere = Boolean(runningId && runningConvId && activeConvId && runningConvId === activeConvId);
  const isRunningElsewhere = Boolean(runningId && (!activeConvId || runningConvId !== activeConvId));
  const runningElsewhereConv =
    isRunningElsewhere && runningConvId
      ? (conversations.find((c) => c.id === runningConvId) ?? null)
      : null;
  const runningElsewhereNeedsApproval = Boolean(runningConvId && pendingApprovalConvId === runningConvId);
  const runningElsewhereNeedsQuestion = Boolean(runningConvId && pendingQuestionConvId === runningConvId);
  const activeQueue = activeConvId ? (queuedMessagesByConv[activeConvId] ?? EMPTY_QUEUE) : EMPTY_QUEUE;
  const canSend = hasContent && !runningId;

  const handleSubmit = async () => {
    const rawText = textareaRef.current?.value ?? draft;
    const trimmed = rawText.trim();
    if (attachments.length === 0 && trimmed === '/title') {
      triggerDraftExitGhost(rawText);
      setDraft('');
      if (!activeConvId) {
        showToast('当前尚无对话内容，无法生成标题');
        return;
      }
      await generateConversationTitle(activeConvId, { force: true });
      return;
    }
    if (attachments.length === 0 && trimmed === '/compact') {
      if (runningId) {
        showToast('模型正在输出中，请等待本轮结束后再压缩');
        return;
      }
      triggerDraftExitGhost(rawText);
      setDraft('');
      showToast('正在压缩较早上下文…');
      const res = await compactContext();
      if (res.status === 'ok') {
        showToast('已压缩较早上下文为高密度摘要');
      } else {
        showToast(res.message ?? '上下文已处于精简状态');
      }
      return;
    }
    if (attachments.length === 0 && trimmed === '/clear') {
      triggerDraftExitGhost(rawText);
      setDraft('');
      startNewConversation();
      return;
    }
    if (!hasContent) return;
    if (isRunningHere && activeConvId) {
      if (queueBehavior === 'interrupt') {
        triggerDraftExitGhost(rawText);
        await interruptAndSend();
      } else {
        triggerDraftExitGhost(rawText);
        enqueueMessage(activeConvId);
      }
      return;
    }
    if (isRunningElsewhere) {
      showToast(`「${runningElsewhereConv?.title ?? '另一会话'}」正在运行，请等待完成或先停止该会话`);
      return;
    }
    triggerDraftExitGhost(rawText);
    await sendMessage();
  };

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
        className={`composer-island glass-island${showEnvBar ? ' has-env-bar' : ''}`}
        id="composerIsland"
      >
        {/* Elevated Paper Popover for @ File Mentions & / Slash Commands */}
        {showSuggestPopover && suggestTrigger && (
          <div className="composer-suggest-popover elevated-popover" onClick={(e) => e.stopPropagation()}>
            <div className="composer-suggest-head">
              <span>{suggestTrigger.kind === 'slash' ? '快捷指令与 Skills' : '引用工作区文件'}</span>
              <span className="mono">↑↓ 选择 · Enter 确认 · Esc 关闭</span>
            </div>
            {suggestItems.map((item, idx) => (
              <button
                key={item.key}
                ref={(el) => {
                  suggestItemRefs.current[idx] = el;
                }}
                type="button"
                className={`composer-suggest-item${idx === suggestIdx ? ' selected' : ''}`}
                onMouseEnter={() => setSuggestIdx(idx)}
                onClick={() => void applySuggestion(item)}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  {item.kind === 'slash' ? (
                    item.isSkill ? (
                      <BookOpen size={13.5} strokeWidth={1.6} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                    ) : (
                      <Sparkles size={13.5} strokeWidth={1.6} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                    )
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

        {/* Cross-Conversation Running Banner */}
        {isRunningElsewhere && runningConvId && (
          <div className="composer-bg-run-strip" role="status">
            <div className="composer-bg-run-left">
              <span
                className={`composer-bg-run-dot${
                  runningElsewhereNeedsApproval || runningElsewhereNeedsQuestion ? ' warn' : ''
                }`}
                aria-hidden="true"
              />
              <span className="truncate">
                {runningElsewhereNeedsApproval
                  ? `「${runningElsewhereConv?.title ?? '另一会话'}」等待审批`
                  : runningElsewhereNeedsQuestion
                    ? `「${runningElsewhereConv?.title ?? '另一会话'}」等待回答`
                    : `正在运行「${runningElsewhereConv?.title ?? '另一会话'}」`}
              </span>
            </div>
            <div className="composer-bg-run-actions">
              <button
                type="button"
                className="composer-bg-run-btn"
                onClick={() => selectConversation(runningConvId)}
              >
                前往
              </button>
              <button
                type="button"
                className="composer-bg-run-btn danger"
                onClick={() => void stopGeneration()}
              >
                停止
              </button>
            </div>
          </div>
        )}

        {/* Queued Messages Strip */}
        {activeConvId && activeQueue.length > 0 && (
          <div className="composer-queue-bar" aria-label="待发送消息队列">
            {activeQueue.map((q) => (
              <div key={q.id} className="composer-queue-item">
                <span className="composer-queue-lead">
                  {q.quotedReply ? (
                    <Reply size={12} strokeWidth={1.6} aria-hidden="true" style={{ color: 'var(--accent)' }} />
                  ) : (
                    <Clock size={12} strokeWidth={1.6} aria-hidden="true" />
                  )}
                  <span className="composer-queue-text truncate">
                    {q.text || (q.attachments.length > 0 ? `附件（${q.attachments.length} 项）` : '')}
                  </span>
                  {q.text && q.attachments.length > 0 && (
                    <span className="composer-queue-att-badge mono">
                      +{q.attachments.length} 附件
                    </span>
                  )}
                </span>
                <span className="composer-queue-actions">
                  <button
                    type="button"
                    className="composer-queue-act-btn"
                    title="立即发送（中断当前生成）"
                    aria-label="立即发送"
                    onClick={() => void sendQueuedMessageNow(activeConvId, q.id)}
                  >
                    <ArrowUp size={12.5} strokeWidth={1.8} />
                  </button>
                  <button
                    type="button"
                    className="composer-queue-act-btn"
                    title="放回输入框编辑"
                    aria-label="编辑待发消息"
                    onClick={() => editQueuedMessage(activeConvId, q.id)}
                  >
                    <Pencil size={12} strokeWidth={1.6} />
                  </button>
                  <button
                    type="button"
                    className="composer-queue-act-btn danger"
                    title="从队列移除"
                    aria-label="移除待发消息"
                    onClick={() => removeQueuedMessage(activeConvId, q.id)}
                  >
                    <X size={12.5} strokeWidth={1.8} />
                  </button>
                </span>
              </div>
            ))}
          </div>
        )}

        {/* Telegram-style Quoted Reply Preview Bar */}
        <AnimatePresence initial={false}>
          {quotedReply && (
            <motion.div
              key="composer-quote-bar"
              className="composer-quote-bar"
              initial={{ opacity: 0, height: 0, y: 4 }}
              animate={{ opacity: 1, height: 'auto', y: 0 }}
              exit={{ opacity: 0, height: 0, y: -2 }}
              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            >
              <div className="composer-quote-inner">
                <button
                  type="button"
                  className="composer-quote-body"
                  title="点击定位到原消息"
                  onClick={() => onJumpToQuote?.(quotedReply)}
                >
                  <span className="composer-quote-bar-accent" aria-hidden="true" />
                  <span className="composer-quote-content">
                    <span className="composer-quote-head">
                      <Reply size={11.5} strokeWidth={1.8} aria-hidden="true" />
                      <span>
                        {quotedReply.isPartialSelection
                          ? '引用回复 · 选中片段'
                          : '引用回复 · AI 回答'}
                      </span>
                    </span>
                    <span className="composer-quote-excerpt">
                      {quotedReply.excerpt}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className="composer-quote-dismiss"
                  title="取消引用 (Esc)"
                  aria-label="取消引用"
                  onClick={clearQuotedReply}
                >
                  <X size={13} strokeWidth={1.8} />
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Attachments row (Exact Expo-Out Height Shell + Dive-In Q-Bounce & FLIP Chips) */}
        <div className="composer-attachments-shell" ref={attachShellRef}>
          <div
            className={`composer-attachments${attachments.length === 0 ? ' is-empty' : ''}`}
            ref={attachInnerRef}
          >
            <AnimatePresence mode="popLayout">
              {attachments.map((att) => {
                const isPreviewable = Boolean(
                  att.imageDataUrl ||
                    att.textContent !== undefined ||
                    (att.pageImages && att.pageImages.length > 0)
                );
                const baseTitle = att.documentMeta
                  ? `${att.name} · ${formatAttachmentSize(att.sizeBytes)} · ${att.documentMeta.pageCount} 页${att.documentMeta.pagedMode ? '（按需分页）' : ''}${att.documentMeta.complexitySummary.length > 0 ? ` · 含${formatComplexityReasons(att.documentMeta.complexitySummary)}` : ''}`
                  : `${att.name} · ${formatAttachmentSize(att.sizeBytes)}${att.truncated ? '（已截断）' : ''}`;
                return (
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
                  className={`attach-chip${isPreviewable ? ' is-previewable' : ''}`}
                  role={isPreviewable ? 'button' : undefined}
                  tabIndex={isPreviewable ? 0 : undefined}
                  title={isPreviewable ? `${baseTitle}（点击预览）` : baseTitle}
                  onClick={() => {
                    if (isPreviewable) setPreviewAttachment(att);
                  }}
                  onKeyDown={(e) => {
                    if (isPreviewable && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault();
                      setPreviewAttachment(att);
                    }
                  }}
                >
                  {att.imageDataUrl ? (
                    <img src={att.imageDataUrl} alt={att.name} className="attach-thumb" />
                  ) : (
                    <span className={getExtBadgeClass(att.extLabel)}>{att.extLabel}</span>
                  )}
                  <span className="truncate">{att.name}</span>
                  {att.documentMeta && (
                    <span className="attach-doc-meta mono">
                      {att.documentMeta.pageCount}页
                      {att.pageImages && att.pageImages.length > 0 ? '·图' : ''}
                    </span>
                  )}
                  <button
                    type="button"
                    className="attach-remove"
                    title="移除"
                    onClick={(e) => {
                      e.stopPropagation();
                      removeAttachment(att.id);
                    }}
                  >
                    <X size={12} strokeWidth={2} />
                  </button>
                </motion.div>
                );
              })}
            </AnimatePresence>
          </div>
        </div>

        {/* Input Area with MS Office Smooth Caret */}
        <div className="composer-input-wrap">
          <div className="composer-caret-stage" ref={caretStageRef}>
            <textarea
              ref={textareaRef}
              className={`composer-textarea${exitingDraft ? ' is-clearing-text' : ''}`}
              rows={1}
              defaultValue={draft}
              placeholder={
                quotedReply
                  ? '针对引用内容继续追问或补充…'
                  : agentMode === 'chat'
                    ? '输入任何想法，粘贴图片或附件，/ 唤起快捷指令…'
                    : '输入任务指令，@ 引用工作区文件，/ 唤起快捷指令…'
              }
              onPaste={handlePaste}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={(e) => {
                isComposingRef.current = false;
                setDraft(e.currentTarget.value);
                syncTextareaHeight(false);
              }}
              onBlur={(e) => {
                if (isComposingRef.current) {
                  isComposingRef.current = false;
                  if (e.currentTarget.value !== draft) {
                    setDraft(e.currentTarget.value);
                  }
                }
              }}
              onChange={(e) => {
                const nativeComposing = Boolean((e.nativeEvent as InputEvent | undefined)?.isComposing);
                if (isComposingRef.current || nativeComposing) {
                  syncTextareaHeight(true);
                  return;
                }
                setDraft(e.target.value);
              }}
              onKeyDown={(e) => {
                const composing = isComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229;
                if (showSuggestPopover) {
                  if (e.key === 'Escape' && !composing) {
                    e.preventDefault();
                    e.stopPropagation();
                    setDismissedSuggestKey(suggestTriggerKey);
                    return;
                  }
                  if (e.key === 'ArrowDown' && !composing) {
                    e.preventDefault();
                    setSuggestIdx((i) => (i + 1) % suggestItems.length);
                    return;
                  }
                  if (e.key === 'ArrowUp' && !composing) {
                    e.preventDefault();
                    setSuggestIdx((i) => (i - 1 + suggestItems.length) % suggestItems.length);
                    return;
                  }
                  if ((e.key === 'Enter' || e.key === 'Tab') && !composing) {
                    e.preventDefault();
                    const picked = suggestItems[suggestIdx];
                    if (picked) void applySuggestion(picked);
                    return;
                  }
                }
                if (e.key === 'Escape' && !composing && !showSuggestPopover && quotedReply) {
                  e.preventDefault();
                  e.stopPropagation();
                  clearQuotedReply();
                  return;
                }
                if (e.key === 'Enter' && !e.shiftKey && !composing) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
            />
            {exitingDraft && (
              <div
                key={exitingDraft.id}
                className="composer-exit-ghost-clip"
                style={{ height: exitingDraft.height + 10 }}
                aria-hidden="true"
              >
                <div
                  className="composer-exit-ghost-text"
                  style={
                    exitingDraft.scrollTop > 0
                      ? { marginTop: -exitingDraft.scrollTop }
                      : undefined
                  }
                  onAnimationEnd={() => {
                    if (exitGhostTimerRef.current) {
                      clearTimeout(exitGhostTimerRef.current);
                      exitGhostTimerRef.current = null;
                    }
                    setExitingDraft(null);
                  }}
                >
                  {exitingDraft.text}
                </div>
              </div>
            )}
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
              title={`添加本地文件或图片（支持拖入窗口与 ${formatModShortcut('V')} 粘贴截图）`}
              onClick={() => fileInputRef.current?.click()}
            >
              <Plus size={16} strokeWidth={1.6} />
            </button>

            <ModelSelector />
            <WebSearchSelector />
          </div>

          <div className="composer-toolbar-right">
            <PermissionSelector />

            <BackgroundTasksPopover />

            {!centered && (
              <ContextMeterTrigger
                onOpen={openCtxCard}
                onScheduleClose={scheduleCloseCtxCard}
                onToggle={() => {
                  setCtxCardOpen((v) => {
                    const next = !v;
                    if (next) setActivePopover(null);
                    return next;
                  });
                }}
              />
            )}

            {isRunningHere ? (
              <>
                {hasContent && (
                  <button
                    type="button"
                    className="composer-queue-send-btn"
                    title={
                      queueBehavior === 'interrupt'
                        ? '中断当前生成并立即发送 (Enter)'
                        : '加入待发队列 (Enter)'
                    }
                    aria-label={
                      queueBehavior === 'interrupt'
                        ? '中断当前生成并立即发送'
                        : '加入待发队列'
                    }
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void handleSubmit()}
                  >
                    {queueBehavior === 'interrupt' ? (
                      <ArrowUp size={14} strokeWidth={2} />
                    ) : (
                      <ListPlus size={14} strokeWidth={1.8} />
                    )}
                  </button>
                )}
                <button
                  type="button"
                  className="send-btn generating"
                  title="停止生成"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void stopGeneration()}
                >
                  <Square size={11} fill="currentColor" strokeWidth={0} />
                </button>
              </>
            ) : isRunningElsewhere ? (
              <button
                type="button"
                className="send-btn idle"
                title="另一会话正在运行中，请先等待完成或点击上方停止"
                disabled
              >
                <ArrowUp size={15} strokeWidth={2} />
              </button>
            ) : (
              <button
                type="button"
                className={`send-btn${canSend ? '' : ' idle'}`}
                title="发送消息 (Enter)"
                disabled={!canSend}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void handleSubmit()}
              >
                <ArrowUp size={15} strokeWidth={2} />
              </button>
            )}
          </div>
        </div>

        {/* Optional Collapsible Workspace/Branch Footer Strip */}
        <div
          className={`composer-env-shell${showEnvBar ? '' : ' hidden'}`}
          aria-hidden={!showEnvBar}
          inert={!showEnvBar || undefined}
        >
          <div className="composer-env-inner">
            <div className="composer-env-bar">
              <div className="env-items">
                <span
                  className="env-item env-item-project"
                  title={activeProject ? `本地 · ${activeProject.shortName}` : '未选择项目'}
                >
                  <Monitor size={13} strokeWidth={1.5} style={{ flexShrink: 0 }} />
                  <span className="truncate">
                    {activeProject ? `本地 · ${activeProject.shortName}` : '未选择项目'}
                  </span>
                </span>
                {activeProject?.gitBranch && (
                  <span className="env-item env-item-branch" title={activeProject.gitBranch}>
                    <GitBranch size={13} strokeWidth={1.5} style={{ flexShrink: 0 }} />
                    <span className="truncate">{activeProject.gitBranch}</span>
                  </span>
                )}
                {agentMode === 'chat' ? (
                  <button
                    type="button"
                    className="env-item env-item-btn"
                    title="纯对话模式不挂载本地工作区工具，点击切换至自主任务模式"
                    onClick={() => setAgentMode('task')}
                  >
                    <MessageSquare size={12} strokeWidth={1.6} />
                    <span>无本地工具</span>
                  </button>
                ) : (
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
                )}
              </div>
              <div className="env-right">
                <button
                  type="button"
                  className="env-close-btn"
                  title="隐藏工程环境条"
                  aria-label="隐藏工程环境条"
                  onClick={() => setShowEnvBar(false)}
                >
                  <X size={12} strokeWidth={1.7} />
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

      <AttachmentPreviewModal
        attachment={previewAttachment}
        onClose={() => setPreviewAttachment(null)}
      />
    </div>
  );
});
