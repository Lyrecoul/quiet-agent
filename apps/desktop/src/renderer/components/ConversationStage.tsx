import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FilePenLine,
  FilePlus2,
  FileText,
  FolderOpen,
  Globe,
  Lightbulb,
  Minimize2,
  Paperclip,
  Pencil,
  RotateCcw,
  Search,
  Shield,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import type { AgentMode, AttachmentItem } from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { useSmoothWheelScroll } from '../hooks/useQuietScroll';
import { GlisseSegmented } from './GlisseSegmented';
import { ComposerIsland } from './ComposerIsland';
import { MarkdownProse } from './MarkdownProse';
import { CopyIconMorph } from './CopyIconMorph';
import { ApprovalCard } from './ApprovalCard';
import { HighlightedCode } from './HighlightedCode';
import type { ChatTurn, CompactionBannerState, TraceStepItem } from '../data/seedData';
import { formatTokensCompact } from '../utils/time';
import { formatAttachmentSize } from '../utils/attachments';

interface ParsedSearchPreview {
  kind: 'search';
  answer?: string;
  items: Array<{
    index?: number;
    title: string;
    url: string;
    text?: string;
    publishedDate?: string;
  }>;
}

interface ParsedScrapePreview {
  kind: 'scrape';
  urls: Array<{
    url: string;
    content: string;
    metadata?: { title?: string; description?: string; publishedDate?: string };
  }>;
}

function parseWebToolDetail(
  toolName: string | undefined,
  detail: string | undefined
): ParsedSearchPreview | ParsedScrapePreview | null {
  if (!detail) return null;
  const trimmed = detail.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (
      (toolName === 'search_web' || (!toolName && Array.isArray(parsed.items))) &&
      Array.isArray(parsed.items)
    ) {
      const items = parsed.items
        .filter((it): it is Record<string, unknown> => typeof it === 'object' && it !== null)
        .map((it, idx) => ({
          index: typeof it.index === 'number' ? it.index : idx + 1,
          title: typeof it.title === 'string' && it.title.trim() ? it.title : String(it.url ?? ''),
          url: typeof it.url === 'string' ? it.url : '',
          text: typeof it.text === 'string' ? it.text : undefined,
          publishedDate: typeof it.publishedDate === 'string' ? it.publishedDate : undefined,
        }));
      return {
        kind: 'search',
        answer: typeof parsed.answer === 'string' && parsed.answer.trim() ? parsed.answer.trim() : undefined,
        items,
      };
    }
    if (
      (toolName === 'scrape_web' || (!toolName && Array.isArray(parsed.urls))) &&
      Array.isArray(parsed.urls)
    ) {
      const urls = parsed.urls
        .filter((u): u is Record<string, unknown> => typeof u === 'object' && u !== null)
        .map((u) => ({
          url: typeof u.url === 'string' ? u.url : '',
          content: typeof u.content === 'string' ? u.content : '',
          metadata:
            typeof u.metadata === 'object' && u.metadata !== null
              ? (u.metadata as { title?: string; description?: string; publishedDate?: string })
              : undefined,
        }));
      return { kind: 'scrape', urls };
    }
  } catch {
    return null;
  }
  return null;
}

function formatUrlHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return rawUrl;
  }
}

function extractTraceExitNote(detail?: string, status?: TraceStepItem['status']): string | undefined {
  if (status !== 'error') return undefined;
  const text = detail ?? '';
  const codeMatch = /(?:exit(?:ed)?(?:\s+with)?\s+code|退出码)\s*[:：]?\s*(\d+)/i.exec(text);
  if (codeMatch) return `退出码 ${codeMatch[1]}`;
  if (/用户已拒绝/.test(text)) return '已拒绝';
  if (/EACCES|permission denied/i.test(text)) return '权限拒绝';
  if (/ENOENT|no such file/i.test(text)) return '文件不存在';
  return '执行失败';
}

function describeTraceStep(step: TraceStepItem): {
  isReasoning: boolean;
  icon: typeof Lightbulb;
  verb: string;
  target?: string;
  targetAsPill: boolean;
  exitNote?: string;
} {
  const isReasoning =
    step.kind === 'reasoning' || step.label === '思考过程' || step.label === '推理过程';
  if (isReasoning) {
    const verb =
      step.status === 'running'
        ? '正在思考…'
        : step.durationLabel
          ? `已思考 ${step.durationLabel}`
          : '思考过程';
    return { isReasoning: true, icon: Lightbulb, verb, targetAsPill: false };
  }

  let toolName = step.toolName;
  let target = step.targetLabel;
  const cleanLabel = step.label
    .replace(/^(?:正在执行|已执行|执行失败)\s+/, '')
    .trim();

  if (!toolName) {
    if (cleanLabel.startsWith('read_file') || cleanLabel.startsWith('读取 ')) toolName = 'read_file';
    else if (cleanLabel.startsWith('edit_file') || cleanLabel.startsWith('编辑 ')) toolName = 'edit_file';
    else if (cleanLabel.startsWith('write_file') || cleanLabel.startsWith('写入 ')) toolName = 'write_file';
    else if (cleanLabel.startsWith('list_dir') || cleanLabel.startsWith('列出目录')) toolName = 'list_dir';
    else if (cleanLabel.startsWith('grep_search') || cleanLabel.startsWith('检索 ')) toolName = 'grep_search';
    else if (cleanLabel.startsWith('search_web') || cleanLabel.startsWith('联网搜索')) toolName = 'search_web';
    else if (cleanLabel.startsWith('scrape_web') || cleanLabel.startsWith('抓取网页')) toolName = 'scrape_web';
    else if (cleanLabel.startsWith('read_attachment_pages') || cleanLabel.startsWith('已阅读 ') || cleanLabel.startsWith('阅读文档')) {
      toolName = 'read_attachment_pages';
    } else if (cleanLabel.startsWith('search_attachment_document') || cleanLabel.startsWith('检索文档') || cleanLabel.startsWith('检索「')) {
      toolName = 'search_attachment_document';
    } else if (step.fullCommand || cleanLabel.startsWith('执行命令 ') || cleanLabel.startsWith('run_command')) {
      toolName = 'run_command';
    }
  }

  if (!target) {
    if (toolName === 'run_command') {
      const rawCmd = step.fullCommand ?? cleanLabel.replace(/^(?:执行命令|run_command)\s*[·:]?\s*/, '');
      const firstLine = rawCmd.split('\n')[0]?.trim() ?? rawCmd;
      target = firstLine.length > 52 ? `${firstLine.slice(0, 52)}…` : firstLine;
    } else {
      const stripped = cleanLabel
        .replace(/^(?:read_file|edit_file|write_file|list_dir|grep_search|search_web|scrape_web|read_attachment_pages|search_attachment_document)\s*[·:]?\s*/, '')
        .replace(/^(?:读取|编辑|写入|列出目录|检索|联网搜索|抓取网页|已阅读|阅读文档|检索文档)\s+/, '')
        .trim();
      if (stripped && stripped !== cleanLabel) {
        target = stripped;
      }
    }
  } else if (toolName === 'run_command') {
    const firstLine = target.split('\n')[0]?.trim() ?? target;
    target = firstLine.length > 52 ? `${firstLine.slice(0, 52)}…` : firstLine;
  }

  const exitNote = extractTraceExitNote(step.detail, step.status);
  const runningPrefix = step.status === 'running' ? '正在' : '';

  switch (toolName) {
    case 'read_file':
      return { isReasoning: false, icon: BookOpen, verb: `${runningPrefix}读取`, target, targetAsPill: true, exitNote };
    case 'edit_file':
      return { isReasoning: false, icon: FilePenLine, verb: `${runningPrefix}编辑`, target, targetAsPill: true, exitNote };
    case 'write_file':
      return { isReasoning: false, icon: FilePlus2, verb: `${runningPrefix}写入`, target, targetAsPill: true, exitNote };
    case 'list_dir':
      return { isReasoning: false, icon: FolderOpen, verb: `${runningPrefix}列出目录`, target: target || '.', targetAsPill: true, exitNote };
    case 'grep_search':
      return { isReasoning: false, icon: Search, verb: `${runningPrefix}检索`, target, targetAsPill: true, exitNote };
    case 'search_web':
      return { isReasoning: false, icon: Globe, verb: `${runningPrefix}联网搜索`, target, targetAsPill: true, exitNote };
    case 'scrape_web':
      return { isReasoning: false, icon: FileText, verb: `${runningPrefix}抓取网页`, target, targetAsPill: true, exitNote };
    case 'read_attachment_pages':
      return { isReasoning: false, icon: BookOpen, verb: `${runningPrefix}阅读文档`, target, targetAsPill: true, exitNote };
    case 'search_attachment_document':
      return { isReasoning: false, icon: Search, verb: `${runningPrefix}检索文档`, target, targetAsPill: true, exitNote };
    case 'run_command':
      return { isReasoning: false, icon: Terminal, verb: step.status === 'running' ? '正在运行' : '运行', target, targetAsPill: false, exitNote };
    default:
      return { isReasoning: false, icon: Terminal, verb: step.label, target: undefined, targetAsPill: false, exitNote };
  }
}

const CHAT_QUICK_PROMPTS = [
  {
    icon: FileText,
    label: '帮我润色或重构一段技术文档与表达',
    prompt: '请帮我润色并重构下面这段技术说明，让逻辑更清晰、措辞更简洁：',
  },
  {
    icon: Sparkles,
    label: '深入对比两种架构或技术方案的取舍',
    prompt: '请从性能、维护成本与边界风险三个维度，帮我对比分析以下两种技术方案：',
  },
  {
    icon: Globe,
    label: '拆解一个复杂原理并给出直觉示例',
    prompt: '请用清晰的结构与一个简洁例子，帮我讲透下面这个概念的核心原理：',
  },
];

const TASK_QUICK_PROMPTS = [
  {
    icon: FileText,
    label: '梳理当前项目的目录结构与核心模块',
    prompt: '请先列出当前绑定工作区的目录结构，并帮我梳理核心模块职责。',
  },
  {
    icon: Sparkles,
    label: '起草一份清晰的技术设计方案',
    prompt: '/plan 帮我起草一份技术方案，先列出关键边界与实施步骤。',
  },
  {
    icon: Globe,
    label: '排查代码问题并给出最小改动修复',
    prompt: '请帮我定位当前工作区中的问题，先阅读相关文件再给出最小改动方案。',
  },
];

export function ConversationStage() {
  const activeConvId = useAppStore((s) => s.activeConvId);
  const loadingConvId = useAppStore((s) => s.loadingConvId);
  const runningId = useAppStore((s) => s.runningId);
  const turnsByConv = useAppStore((s) => s.turnsByConv);
  const agentMode = useAppStore((s) => s.settings.activeAgentMode);
  const setAgentMode = useAppStore((s) => s.setAgentMode);
  const setDraft = useAppStore((s) => s.setDraft);
  const openArtifact = useAppStore((s) => s.openArtifact);
  const resolveTurnApproval = useAppStore((s) => s.resolveTurnApproval);
  const toggleTurnTrace = useAppStore((s) => s.toggleTurnTrace);
  const regenerateTurn = useAppStore((s) => s.regenerateTurn);
  const editTurnPrompt = useAppStore((s) => s.editTurnPrompt);
  const requestOpenExternalLink = useAppStore((s) => s.requestOpenExternalLink);
  const showToast = useAppStore((s) => s.showToast);

  const stageScrollRef = useRef<HTMLDivElement | null>(null);
  const editTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const editComposingRef = useRef(false);
  const prevTurnStateRef = useRef<{
    convId: string | null;
    count: number;
    lastId: string | null;
    lastStatus: ChatTurn['status'] | null;
    wasWorking: boolean;
    lastHasProse: boolean;
  }>({
    convId: null,
    count: 0,
    lastId: null,
    lastStatus: null,
    wasWorking: false,
    lastHasProse: false,
  });
  const userPausedTraceFollowRef = useRef(false);
  const proseAnchorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [copiedCodeId, setCopiedCodeId] = useState<string | null>(null);
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);
  const [copiedUserId, setCopiedUserId] = useState<string | null>(null);
  const [editingTurnId, setEditingTurnId] = useState<string | null>(null);
  const [editingInitialText, setEditingInitialText] = useState('');
  const [editingHasText, setEditingHasText] = useState(false);
  const [expandedTraceSteps, setExpandedTraceSteps] = useState<Record<string, boolean>>({});
  const [expandedCompactions, setExpandedCompactions] = useState<Record<string, boolean>>({});
  const [previewAttachment, setPreviewAttachment] = useState<AttachmentItem | null>(null);

  useSmoothWheelScroll(stageScrollRef);

  const loadedTurns = activeConvId ? turnsByConv[activeConvId] : undefined;
  const turns: ChatTurn[] = loadedTurns ?? [];
  const isLoadingConv = Boolean(
    activeConvId &&
      (loadingConvId === activeConvId ||
        (loadedTurns === undefined && Boolean(window.quietAgent?.getConversationItems)))
  );
  const isEmpty = !activeConvId || (!isLoadingConv && turns.length === 0);
  const lastTurn = turns.length > 0 ? turns[turns.length - 1]! : null;
  const lastHasProse = Boolean(
    lastTurn &&
      ((lastTurn.streamChunks && lastTurn.streamChunks.length > 0) ||
        (lastTurn.proseParagraphs && lastTurn.proseParagraphs.length > 0))
  );
  const hasActiveApproval = Boolean(
    lastTurn?.approvals?.some((a) => a.phase === 'pending' || a.phase === 'evaluating')
  );
  const isWorkingPhase = Boolean(
    lastTurn &&
      lastTurn.status === 'streaming' &&
      (Boolean(lastTurn.traceRunning) || hasActiveApproval)
  );

  const getWorkingTailBottom = useCallback((el: HTMLElement): { workingBottom: number; safeBottom: number } | null => {
    const lastTurnEl = el.querySelector<HTMLElement>('.turn:last-child');
    if (!lastTurnEl) return null;
    const traceEl = lastTurnEl.querySelector<HTMLElement>('.trace-block');
    const approvalEl = lastTurnEl.querySelector<HTMLElement>('.approval-stack');
    if (!traceEl && !approvalEl) return null;

    const workingBottom = Math.max(
      traceEl ? traceEl.getBoundingClientRect().bottom : -Infinity,
      approvalEl ? approvalEl.getBoundingClientRect().bottom : -Infinity
    );
    const scRect = el.getBoundingClientRect();
    const dockEl = document.getElementById('composerIsland') ?? document.getElementById('composerDock');
    const dockTop = dockEl ? dockEl.getBoundingClientRect().top : scRect.bottom - 190;
    const safeBottom = Math.min(scRect.bottom - 24, dockTop - 22);
    return { workingBottom, safeBottom };
  }, []);

  const followWorkingTail = useCallback(
    (smooth = false) => {
      const el = stageScrollRef.current;
      if (!el || userPausedTraceFollowRef.current) return;
      const metrics = getWorkingTailBottom(el);
      if (!metrics) return;
      const delta = metrics.workingBottom - metrics.safeBottom;
      if (delta > 1) {
        const targetTop = Math.min(el.scrollHeight - el.clientHeight, el.scrollTop + delta);
        if (smooth) {
          el.scrollTo({ top: targetTop, behavior: 'smooth' });
        } else {
          el.scrollTop = targetTop;
        }
      }
    },
    [getWorkingTailBottom]
  );

  const updateScrollDownCue = useCallback(() => {
    const el = stageScrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowScrollDown(!isEmpty && distanceFromBottom > 120);
  }, [isEmpty]);

  useEffect(() => {
    const el = stageScrollRef.current;
    if (!el) return;
    const onScroll = () => updateScrollDownCue();
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < -2) {
        userPausedTraceFollowRef.current = true;
      } else if (e.deltaY > 4 && userPausedTraceFollowRef.current) {
        // Resume trace auto-follow if the user scrolls back down near the working tail
        const metrics = getWorkingTailBottom(el);
        if (metrics && metrics.workingBottom <= metrics.safeBottom + 60) {
          userPausedTraceFollowRef.current = false;
        }
      }
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    el.addEventListener('wheel', onWheel, { passive: true });
    updateScrollDownCue();
    return () => {
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('wheel', onWheel);
    };
  }, [updateScrollDownCue, getWorkingTailBottom, turns.length, activeConvId]);

  useEffect(() => {
    return () => {
      if (proseAnchorTimerRef.current) clearTimeout(proseAnchorTimerRef.current);
    };
  }, []);

  const scrollElementToTop = useCallback((targetEl: HTMLElement, behavior: ScrollBehavior = 'smooth') => {
    const el = stageScrollRef.current;
    if (!el) return;
    const topbarH =
      parseInt(getComputedStyle(document.documentElement).getPropertyValue('--topbar-height'), 10) || 44;
    const isSticky = document.body.classList.contains('sticky-prompt-mode');
    // Clear the full topbar + progressive blur feather skirt (44 + 26 = 70px) in normal mode
    const topOffset = isSticky ? topbarH + 4 : topbarH + 28;
    const scRect = el.getBoundingClientRect();
    const targetRect = targetEl.getBoundingClientRect();
    const targetTop = Math.max(0, el.scrollTop + (targetRect.top - scRect.top) - topOffset);
    el.scrollTo({ top: targetTop, behavior });
  }, []);

  const anchorToProseTop = useCallback(
    (el: HTMLElement) => {
      const lastTurnEl = el.querySelector<HTMLElement>('.turn:last-child');
      if (!lastTurnEl) return;
      const proseEl = lastTurnEl.querySelector<HTMLElement>('.agent-prose');
      if (proseEl) {
        const turnRect = lastTurnEl.getBoundingClientRect();
        const proseRect = proseEl.getBoundingClientRect();
        if (proseRect.top - turnRect.top > 220) {
          scrollElementToTop(proseEl, 'smooth');
          return;
        }
      }
      scrollElementToTop(lastTurnEl, 'smooth');
    },
    [scrollElementToTop]
  );

  // Scroll discipline:
  // 1) Anchor to the top of `.turn:last-child` ONCE when sending a new message OR clicking Regenerate.
  // 2) During thinking / tool-calling / approval (`isWorkingPhase`), continuously follow the bottom of
  //    the working content right above the composer island via ResizeObserver unless user scrolls up.
  // 3) The moment working finishes and final prose begins (trace collapses), smoothly glide back to
  //    the top of the answer, then NEVER hijack scroll while prose tokens stream in.
  useEffect(() => {
    const prev = prevTurnStateRef.current;
    const next = {
      convId: activeConvId,
      count: turns.length,
      lastId: lastTurn?.id ?? null,
      lastStatus: lastTurn?.status ?? null,
      wasWorking: isWorkingPhase,
      lastHasProse,
    };
    prevTurnStateRef.current = next;

    const el = stageScrollRef.current;
    if (!el || !lastTurn) return;

    const sameConv = prev.convId === activeConvId;
    const startedNewOrRegeneratedTurn =
      lastTurn.status === 'streaming' &&
      (!sameConv || prev.lastStatus !== 'streaming' || turns.length !== prev.count);

    const transitionedToFinalProse =
      sameConv &&
      prev.lastId === lastTurn.id &&
      lastHasProse &&
      !isWorkingPhase &&
      (prev.wasWorking || !prev.lastHasProse);

    const finishedWaterfallTurn =
      sameConv &&
      Boolean(lastTurn.waterfall) &&
      prev.lastStatus === 'streaming' &&
      lastTurn.status === 'completed';

    if (startedNewOrRegeneratedTurn) {
      userPausedTraceFollowRef.current = false;
      if (proseAnchorTimerRef.current) clearTimeout(proseAnchorTimerRef.current);
      requestAnimationFrame(() => {
        const lastTurnEl = el.querySelector<HTMLElement>('.turn:last-child');
        if (lastTurnEl) scrollElementToTop(lastTurnEl, 'smooth');
      });
    } else if (transitionedToFinalProse || finishedWaterfallTurn) {
      if (proseAnchorTimerRef.current) clearTimeout(proseAnchorTimerRef.current);
      requestAnimationFrame(() => {
        const lastTurnEl = el.querySelector<HTMLElement>('.turn:last-child');
        if (!lastTurnEl) return;
        const scRect = el.getBoundingClientRect();
        const turnRect = lastTurnEl.getBoundingClientRect();
        // Only anchor if user hasn't scrolled far up into earlier turns
        if (turnRect.top <= scRect.bottom + 160) {
          scrollElementToTop(lastTurnEl, 'smooth');
          proseAnchorTimerRef.current = setTimeout(() => {
            if (!userPausedTraceFollowRef.current) {
              anchorToProseTop(el);
            }
            updateScrollDownCue();
          }, 340);
        }
        updateScrollDownCue();
      });
    }
  }, [
    activeConvId,
    turns.length,
    lastTurn?.id,
    lastTurn?.status,
    lastTurn?.waterfall,
    isWorkingPhase,
    lastHasProse,
    scrollElementToTop,
    anchorToProseTop,
    updateScrollDownCue,
  ]);

  // Continuous ResizeObserver-driven auto-follow during thinking / tool-calling / approval
  const traceCount = lastTurn?.traceSteps?.length ?? 0;
  const approvalSig = (lastTurn?.approvals ?? []).map((a) => `${a.id}:${a.phase}`).join(',');

  useEffect(() => {
    if (!isWorkingPhase) return;
    const el = stageScrollRef.current;
    if (!el) return;

    const tick = () => {
      followWorkingTail(false);
      updateScrollDownCue();
    };

    const rafId = requestAnimationFrame(tick);
    const lastTurnEl = el.querySelector<HTMLElement>('.turn:last-child');
    if (!lastTurnEl || typeof ResizeObserver === 'undefined') {
      return () => cancelAnimationFrame(rafId);
    }

    const ro = new ResizeObserver(() => {
      followWorkingTail(false);
      updateScrollDownCue();
    });
    ro.observe(lastTurnEl);
    const traceInner = lastTurnEl.querySelector<HTMLElement>('.trace-timeline');
    const approvalStack = lastTurnEl.querySelector<HTMLElement>('.approval-stack');
    if (traceInner) ro.observe(traceInner);
    if (approvalStack) ro.observe(approvalStack);

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [isWorkingPhase, traceCount, approvalSig, followWorkingTail, updateScrollDownCue]);

  const scrollToLatest = () => {
    const el = stageScrollRef.current;
    if (!el) return;
    userPausedTraceFollowRef.current = false;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  const copyText = async (
    text: string,
    mode: { kind: 'code'; id: string } | { kind: 'turn'; id: string } | { kind: 'user'; id: string }
  ) => {
    try {
      await navigator.clipboard.writeText(text);
      if (mode.kind === 'code') {
        setCopiedCodeId(mode.id);
        setTimeout(() => setCopiedCodeId((cur) => (cur === mode.id ? null : cur)), 1600);
      } else if (mode.kind === 'user') {
        setCopiedUserId(mode.id);
        setTimeout(() => setCopiedUserId((cur) => (cur === mode.id ? null : cur)), 1600);
      } else {
        setCopiedTurnId(mode.id);
        setTimeout(() => setCopiedTurnId((cur) => (cur === mode.id ? null : cur)), 1600);
      }
    } catch {
      showToast('复制失败，请检查剪贴板权限');
    }
  };

  const syncEditTextareaHeight = useCallback((growOnly = false) => {
    const ta = editTextareaRef.current;
    if (!ta) return;
    if (growOnly) {
      if (ta.scrollHeight > ta.clientHeight) {
        ta.style.height = `${Math.min(240, Math.max(44, ta.scrollHeight))}px`;
      }
      return;
    }
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(240, Math.max(44, ta.scrollHeight))}px`;
  }, []);

  const startEditTurn = useCallback((turn: ChatTurn) => {
    if (runningId) return;
    editComposingRef.current = false;
    setEditingInitialText(turn.userText);
    setEditingHasText(Boolean(turn.userText.trim()));
    setEditingTurnId(turn.id);
  }, [runningId]);

  const cancelEditTurn = useCallback(() => {
    editComposingRef.current = false;
    setEditingTurnId(null);
  }, []);

  const submitEditTurn = useCallback(async () => {
    if (!activeConvId || !editingTurnId || runningId) return;
    const nextText = (editTextareaRef.current?.value ?? editingInitialText).trim();
    if (!nextText) return;
    const targetId = editingTurnId;
    editComposingRef.current = false;
    setEditingTurnId(null);
    await editTurnPrompt(activeConvId, targetId, nextText);
  }, [activeConvId, editingTurnId, editingInitialText, editTurnPrompt, runningId]);

  useEffect(() => {
    setEditingTurnId(null);
    setPreviewAttachment(null);
  }, [activeConvId]);

  useEffect(() => {
    if (!previewAttachment) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPreviewAttachment(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [previewAttachment]);

  useEffect(() => {
    if (!editingTurnId) return;
    const rafId = requestAnimationFrame(() => {
      const ta = editTextareaRef.current;
      if (!ta) return;
      syncEditTextareaHeight(false);
      ta.focus({ preventScroll: true });
      const len = ta.value.length;
      ta.setSelectionRange(len, len);
    });
    return () => cancelAnimationFrame(rafId);
  }, [editingTurnId, syncEditTextareaHeight]);

  const renderCompactionBanner = (banner: CompactionBannerState) => {
    const open = Boolean(expandedCompactions[banner.id]);
    const saved = Math.max(0, banner.tokensBefore - banner.tokensAfter);
    const titlePrefix = banner.automatic ? '已自动压缩较早上下文' : '已压缩较早上下文';
    const metaParts: string[] = [];
    if (banner.compactedTurns && banner.compactedTurns > 0) {
      metaParts.push(`${banner.compactedTurns} 轮对话`);
    }
    if (saved > 0) {
      metaParts.push(`节省 ${formatTokensCompact(saved)} tokens`);
    }
    return (
      <div key={banner.id} className={`compaction-divider${open ? ' open' : ''}`}>
        <div className="compaction-divider-bar">
          <span className="compaction-divider-rule" aria-hidden="true" />
          <button
            type="button"
            className="compaction-divider-pill"
            aria-expanded={open}
            title="点击展开或收起上下文压缩摘要"
            onClick={() =>
              setExpandedCompactions((prev) => ({ ...prev, [banner.id]: !prev[banner.id] }))
            }
          >
            <Minimize2 size={12} strokeWidth={1.7} />
            <span>{titlePrefix}</span>
            {metaParts.length > 0 && (
              <span className="compaction-divider-meta">· {metaParts.join(' · ')}</span>
            )}
            <ChevronDown size={12.5} strokeWidth={1.6} className="compaction-divider-chevron" />
          </button>
          <span className="compaction-divider-rule" aria-hidden="true" />
        </div>
        <div className="compaction-summary-shell" aria-hidden={!open}>
          <div className="compaction-summary-inner">
            <div className="compaction-summary-card">
              <div className="compaction-summary-head">
                <span>上下文摘要快照</span>
                <span className="mono">
                  {formatTokensCompact(banner.tokensBefore)} → {formatTokensCompact(banner.tokensAfter)} tokens
                </span>
              </div>
              <div className="compaction-summary-prose">
                <MarkdownProse content={banner.summaryText} streaming={false} mode="stream" />
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderTurnProseText = (turn: ChatTurn): string => {
    const parts: string[] = [];
    if (turn.proseParagraphs) parts.push(...turn.proseParagraphs);
    if (turn.proseHeading) parts.push(`## ${turn.proseHeading}`);
    if (turn.proseBullets) {
      parts.push(...turn.proseBullets.map((b) => `- **${b.bold}**：${b.body}`));
    }
    if (turn.streamChunks?.length) parts.push(turn.streamChunks.join(''));
    return parts.join('\n\n');
  };

  return (
    <div className="workspace-view" id="workspaceView">
      <div className={`stage-scroll${isEmpty ? ' empty-mode' : ''}`} id="stageScroll" ref={stageScrollRef}>
        {isEmpty ? (
          <>
            <div className="empty-hero stage-slide-in">
              <h1 className="empty-greeting">留一点空白，慢慢开始。</h1>
              <p className="empty-sub">
                静谧纸感 Agent 工作台 · 按 <span className="mono">⌘K</span> 检索项目或直接输入想法
              </p>
              <GlisseSegmented<AgentMode>
                variant="mode-pills"
                value={agentMode}
                onChange={setAgentMode}
                options={[
                  { value: 'chat', label: '对话' },
                  { value: 'task', label: '自主任务' },
                ]}
              />
            </div>

            <div
              id="emptyComposerAnchor"
              style={{ position: 'relative', zIndex: 'var(--z-composer)', width: '100%', maxWidth: 660 }}
            >
              <ComposerIsland centered showScrollDown={false} onScrollToLatest={scrollToLatest} />
            </div>

            <div className="quick-prompts stage-slide-in">
              {(agentMode === 'chat' ? CHAT_QUICK_PROMPTS : TASK_QUICK_PROMPTS).map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.label}
                    type="button"
                    className="quick-prompt-item"
                    onClick={() => {
                      setDraft(item.prompt);
                      requestAnimationFrame(() => {
                        const ta = document.querySelector<HTMLTextAreaElement>('.composer-textarea');
                        if (ta) {
                          ta.focus({ preventScroll: true });
                          const len = ta.value.length;
                          ta.setSelectionRange(len, len);
                        }
                      });
                    }}
                  >
                    <Icon size={15} strokeWidth={1.5} />
                    {item.label}
                  </button>
                );
              })}
            </div>
          </>
        ) : isLoadingConv ? (
          <div className="reading-container" id="chatStream" aria-busy="true" />
        ) : (
          <div key={activeConvId} className="reading-container stage-slide-in" id="chatStream">
            {turns.map((turn) => {
              const isEditing = editingTurnId === turn.id;
              return (
              <div key={turn.id} className="turn">
                {turn.compactionsBefore?.map((banner) => renderCompactionBanner(banner))}
                <div className={`user-row${isEditing ? ' is-editing' : ''}`}>
                  <div className={`user-bubble-wrap${isEditing ? ' is-editing' : ''}`}>
                    {isEditing ? (
                      <div className="user-edit-card">
                        <textarea
                          key={turn.id}
                          ref={editTextareaRef}
                          className="user-edit-textarea"
                          rows={2}
                          defaultValue={editingInitialText}
                          placeholder="修改消息内容…"
                          onCompositionStart={() => {
                            editComposingRef.current = true;
                          }}
                          onCompositionEnd={(e) => {
                            editComposingRef.current = false;
                            setEditingHasText(Boolean(e.currentTarget.value.trim()));
                            syncEditTextareaHeight(false);
                          }}
                          onBlur={() => {
                            editComposingRef.current = false;
                          }}
                          onChange={(e) => {
                            const nativeComposing = Boolean(
                              (e.nativeEvent as InputEvent | undefined)?.isComposing
                            );
                            if (editComposingRef.current || nativeComposing) {
                              syncEditTextareaHeight(true);
                              return;
                            }
                            setEditingHasText(Boolean(e.target.value.trim()));
                            syncEditTextareaHeight(false);
                          }}
                          onKeyDown={(e) => {
                            const composing =
                              editComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229;
                            if (e.key === 'Escape' && !composing) {
                              e.preventDefault();
                              e.stopPropagation();
                              cancelEditTurn();
                              return;
                            }
                            if (e.key === 'Enter' && !e.shiftKey && !composing) {
                              e.preventDefault();
                              void submitEditTurn();
                            }
                          }}
                        />
                        <div className="user-edit-footer">
                          <span className="user-edit-hint">Enter 发送 · Shift+Enter 换行 · Esc 取消</span>
                          <div className="user-edit-actions">
                            <button
                              type="button"
                              className="btn-ghost user-edit-cancel"
                              onClick={cancelEditTurn}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              className="btn-primary user-edit-submit"
                              disabled={!editingHasText || Boolean(runningId)}
                              onClick={() => void submitEditTurn()}
                            >
                              保存并发送
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <>
                        {turn.attachments && turn.attachments.length > 0 && (
                          <div className="user-attachments">
                            {turn.attachments.map((att) =>
                              att.imageDataUrl ? (
                                <button
                                  key={att.id}
                                  type="button"
                                  className="user-attach-img-btn"
                                  title={`${att.name} · ${formatAttachmentSize(att.sizeBytes)}（点击查看大图）`}
                                  onClick={() => setPreviewAttachment(att)}
                                >
                                  <img src={att.imageDataUrl} alt={att.name} className="user-attach-thumb" />
                                </button>
                              ) : (
                                <button
                                  key={att.id}
                                  type="button"
                                  className="user-attach-file-pill"
                                  title={
                                    att.textContent !== undefined
                                      ? `${att.name} · ${formatAttachmentSize(att.sizeBytes)}（点击预览内容）`
                                      : `${att.name} · ${formatAttachmentSize(att.sizeBytes)}`
                                  }
                                  onClick={() => {
                                    if (att.textContent !== undefined) setPreviewAttachment(att);
                                  }}
                                >
                                  <Paperclip size={11.5} strokeWidth={1.7} />
                                  <span className="mono user-attach-ext">{att.extLabel}</span>
                                  <span className="truncate">{att.name}</span>
                                  <span className="mono user-attach-size">
                                    {att.documentMeta
                                      ? `${att.documentMeta.pageCount}页 · ${formatAttachmentSize(att.sizeBytes)}`
                                      : formatAttachmentSize(att.sizeBytes)}
                                  </span>
                                </button>
                              )
                            )}
                          </div>
                        )}
                        {turn.userText && <div className="user-bubble">{turn.userText}</div>}
                        <div className={`user-bubble-actions${copiedUserId === turn.id ? ' is-copied' : ''}`}>
                          {turn.userText && (
                            <button
                              type="button"
                              className="msg-action-btn"
                              title={copiedUserId === turn.id ? '已复制' : '复制消息'}
                              onClick={() => void copyText(turn.userText, { kind: 'user', id: turn.id })}
                            >
                              <CopyIconMorph copied={copiedUserId === turn.id} size={14} />
                            </button>
                          )}
                          <button
                            type="button"
                            className="msg-action-btn"
                            title={runningId ? '输出中暂不可编辑' : '编辑并重新发送'}
                            disabled={Boolean(runningId)}
                            onClick={() => startEditTurn(turn)}
                          >
                            <Pencil size={13.5} strokeWidth={1.6} />
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                </div>

                {/* Whisper-quiet Collapsible Thinking & Tool Timeline */}
                {turn.traceSummary && (
                  <div className={`trace-block${turn.traceOpen ? ' open' : ''}`}>
                    <button
                      type="button"
                      className="trace-toggle"
                      onClick={() => activeConvId && toggleTurnTrace(activeConvId, turn.id)}
                    >
                      <Lightbulb size={14} strokeWidth={1.5} />
                      <span className={turn.traceRunning ? 'shimmer' : ''}>{turn.traceSummary}</span>
                      <ChevronDown className="chevron" size={13} strokeWidth={1.5} />
                    </button>
                    <div className="trace-timeline-shell">
                      <div className="trace-timeline-inner">
                        <div className="trace-timeline">
                          {(turn.traceSteps ?? []).map((step) => {
                            const desc = describeTraceStep(step);
                            const StepIcon = desc.icon;
                            const hasDetails = Boolean(
                              step.detail ||
                                step.fullCommand ||
                                (step.filePills && step.filePills.length > 0)
                            );
                            const isExpanded = Boolean(expandedTraceSteps[step.id]);
                            const isRunningStep = step.status === 'running';
                            return (
                              <div
                                key={step.id}
                                className={`trace-step${isExpanded ? ' is-expanded' : ''}${
                                  step.status === 'error' ? ' is-error' : ''
                                }`}
                              >
                                <button
                                  type="button"
                                  className={`trace-step-row${hasDetails ? ' clickable' : ''}`}
                                  aria-expanded={hasDetails ? isExpanded : undefined}
                                  disabled={!hasDetails}
                                  onClick={() => {
                                    if (!hasDetails) return;
                                    setExpandedTraceSteps((prev) => ({
                                      ...prev,
                                      [step.id]: !prev[step.id],
                                    }));
                                  }}
                                >
                                  <StepIcon
                                    size={13}
                                    strokeWidth={1.6}
                                    className={`trace-step-icon${step.status === 'error' ? ' error' : ''}`}
                                  />
                                  <span className={`trace-step-verb${isRunningStep ? ' shimmer' : ''}`}>
                                    {desc.verb}
                                  </span>
                                  {desc.target && (
                                    desc.targetAsPill ? (
                                      <span className="trace-target-pill mono truncate" title={desc.target}>
                                        {desc.target}
                                      </span>
                                    ) : (
                                      <span className="trace-target-cmd mono truncate" title={step.fullCommand ?? desc.target}>
                                        {desc.target}
                                      </span>
                                    )
                                  )}
                                  {step.sandboxed && (
                                    <span
                                      className="trace-shield-ico"
                                      title={`运行于 ${step.sandboxBackend ?? 'OS'} 隔离沙盒`}
                                    >
                                      <Shield size={11.5} strokeWidth={1.7} />
                                    </span>
                                  )}
                                  {desc.exitNote && (
                                    <span className="trace-exit-note">· {desc.exitNote}</span>
                                  )}
                                  {!desc.isReasoning && step.durationLabel && !isRunningStep && (
                                    <span className="trace-step-dur mono">{step.durationLabel}</span>
                                  )}
                                  {hasDetails && (
                                    <ChevronRight
                                      size={12.5}
                                      strokeWidth={1.6}
                                      className={`trace-step-chevron${isExpanded ? ' open' : ''}`}
                                    />
                                  )}
                                </button>

                                {hasDetails && (
                                  <div className="trace-step-body-shell" aria-hidden={!isExpanded}>
                                    <div className="trace-step-body-inner">
                                      <div className="trace-step-body-pad">
                                        {desc.isReasoning ? (
                                          <div className="trace-reasoning-card">
                                            {step.detail}
                                          </div>
                                        ) : (
                                          <div className="trace-tool-card">
                                            {step.fullCommand && (
                                              <div className="trace-tool-cmd-bar">
                                                <span className="trace-cmd-prompt mono">$</span>
                                                <HighlightedCode
                                                  code={step.fullCommand}
                                                  language="bash"
                                                  className="trace-cmd-code"
                                                />
                                              </div>
                                            )}
                                            {step.detail && (() => {
                                              const webPreview =
                                                step.status !== 'error'
                                                  ? parseWebToolDetail(step.toolName, step.detail)
                                                  : null;
                                              if (webPreview?.kind === 'search') {
                                                return (
                                                  <div className="trace-web-preview">
                                                    {webPreview.answer && (
                                                      <div className="trace-web-answer">
                                                        {webPreview.answer}
                                                      </div>
                                                    )}
                                                    {webPreview.items.length > 0 && (
                                                      <div className="trace-web-items">
                                                        {webPreview.items.map((item, idx) => (
                                                          <div
                                                            key={`${item.url}-${idx}`}
                                                            className="trace-web-item"
                                                          >
                                                            <div className="trace-web-item-head">
                                                              {item.url ? (
                                                                <button
                                                                  type="button"
                                                                  className="trace-web-item-title"
                                                                  onClick={() =>
                                                                    requestOpenExternalLink(
                                                                      item.url,
                                                                      item.title
                                                                    )
                                                                  }
                                                                >
                                                                  <span className="trace-web-item-idx mono">
                                                                    {item.index ?? idx + 1}.
                                                                  </span>
                                                                  <span className="truncate">
                                                                    {item.title}
                                                                  </span>
                                                                  <ExternalLink
                                                                    size={11}
                                                                    strokeWidth={1.6}
                                                                    style={{ flexShrink: 0 }}
                                                                  />
                                                                </button>
                                                              ) : (
                                                                <span className="trace-web-item-title">
                                                                  <span className="trace-web-item-idx mono">
                                                                    {item.index ?? idx + 1}.
                                                                  </span>
                                                                  <span className="truncate">
                                                                    {item.title}
                                                                  </span>
                                                                </span>
                                                              )}
                                                              <span className="trace-web-item-meta mono">
                                                                {item.url ? formatUrlHost(item.url) : ''}
                                                                {item.publishedDate
                                                                  ? ` · ${item.publishedDate.slice(0, 10)}`
                                                                  : ''}
                                                              </span>
                                                            </div>
                                                            {item.text && (
                                                              <div className="trace-web-item-snippet">
                                                                {item.text}
                                                              </div>
                                                            )}
                                                          </div>
                                                        ))}
                                                      </div>
                                                    )}
                                                  </div>
                                                );
                                              }
                                              if (webPreview?.kind === 'scrape') {
                                                return (
                                                  <div className="trace-web-preview">
                                                    {webPreview.urls.map((u, idx) => (
                                                      <div
                                                        key={`${u.url}-${idx}`}
                                                        className="trace-web-scrape-block"
                                                      >
                                                        <div className="trace-web-item-head">
                                                          <button
                                                            type="button"
                                                            className="trace-web-item-title"
                                                            onClick={() =>
                                                              requestOpenExternalLink(
                                                                u.url,
                                                                u.metadata?.title || u.url
                                                              )
                                                            }
                                                          >
                                                            <span className="truncate">
                                                              {u.metadata?.title || u.url}
                                                            </span>
                                                            <ExternalLink
                                                              size={11}
                                                              strokeWidth={1.6}
                                                              style={{ flexShrink: 0 }}
                                                            />
                                                          </button>
                                                          <span className="trace-web-item-meta mono">
                                                            {formatUrlHost(u.url)}
                                                          </span>
                                                        </div>
                                                        {u.content && (
                                                          <pre className="trace-web-scrape-content">
                                                            {u.content}
                                                          </pre>
                                                        )}
                                                      </div>
                                                    ))}
                                                  </div>
                                                );
                                              }
                                              return (
                                                <pre
                                                  className={`trace-tool-output mono${
                                                    step.status === 'error' ? ' error' : ''
                                                  }`}
                                                >
                                                  {step.detail}
                                                </pre>
                                              );
                                            })()}
                                            {step.filePills && step.filePills.length > 0 && (
                                              <div className="trace-tool-artifacts">
                                                {step.filePills.map((pill) => (
                                                  <button
                                                    key={pill.artifactId}
                                                    type="button"
                                                    className="file-pill"
                                                    onClick={() => openArtifact(pill.artifactId)}
                                                  >
                                                    {pill.label}
                                                  </button>
                                                ))}
                                              </div>
                                            )}
                                          </div>
                                        )}
                                      </div>
                                    </div>
                                  </div>
                                )}
                              </div>
                            );
                          })}
                          {turn.traceRunning &&
                            !(turn.traceSteps ?? []).some((st) => st.status === 'running') && (
                              <div className="trace-working-foot shimmer">正在处理…</div>
                            )}
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {/* Inline Minimalist Paper Approval Cards (supports multi-tool turns & Decision Model evaluation) */}
                {turn.approvals && turn.approvals.length > 0 && (
                  <div className="approval-stack">
                    {turn.approvals.map((appr) => (
                      <ApprovalCard
                        key={appr.id}
                        approval={appr}
                        onResolve={(resolution) => {
                          userPausedTraceFollowRef.current = false;
                          if (activeConvId) {
                            resolveTurnApproval(activeConvId, turn.id, appr.id, resolution);
                          }
                        }}
                      />
                    ))}
                  </div>
                )}

                {/* Frameless Editorial Serif Response */}
                <article className="agent-prose">
                  {turn.proseParagraphs?.map((p, idx) => (
                    <p key={idx}>{p}</p>
                  ))}

                  {turn.proseHeading && <h2>{turn.proseHeading}</h2>}

                  {turn.proseBullets && (
                    <ul>
                      {turn.proseBullets.map((b, idx) => (
                        <li key={idx}>
                          <strong>{b.bold}</strong>：{b.body}
                        </li>
                      ))}
                    </ul>
                  )}

                  {turn.table && (
                    <div className="editorial-table-wrap">
                      <table className="editorial-table">
                        <thead>
                          <tr>
                            {turn.table.headers.map((h) => (
                              <th key={h}>{h}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {turn.table.rows.map((row, rIdx) => (
                            <tr key={rIdx}>
                              {row.map((cell, cIdx) => (
                                <td key={cIdx}>{cIdx === 0 ? <strong>{cell}</strong> : cell}</td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {turn.codeBlock && (
                    <div className="code-card">
                      <div className="code-header">
                        <span className="mono">{turn.codeBlock.title}</span>
                        <button
                          type="button"
                          className="btn-ghost"
                          style={{ height: 22, fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 5 }}
                          onClick={() => void copyText(turn.codeBlock!.code, { kind: 'code', id: turn.id })}
                        >
                          <CopyIconMorph copied={copiedCodeId === turn.id} size={12} />
                          <span>{copiedCodeId === turn.id ? '已复制' : '复制'}</span>
                        </button>
                      </div>
                      <HighlightedCode
                        code={turn.codeBlock.code}
                        language={turn.codeBlock.language}
                        streaming={turn.codeBlock.streaming}
                      />
                    </div>
                  )}

                  {/* Streamed Markdown prose with Demo-grade Ink Blur-Reveal & Spotlight Waterfall */}
                  {turn.streamChunks && turn.streamChunks.length > 0 && (
                    <MarkdownProse
                      content={turn.streamChunks.join('')}
                      streaming={turn.status === 'streaming'}
                      mode={turn.waterfall ? 'waterfall' : 'stream'}
                    />
                  )}

                  {turn.status === 'error' && turn.errorMessage && (
                    <div
                      style={{
                        borderLeft: '2px solid var(--status-danger)',
                        background: 'rgba(198, 67, 62, 0.06)',
                        padding: '10px 14px',
                        borderRadius: 'var(--radius-sm)',
                        fontSize: 13,
                        color: 'var(--status-danger)',
                      }}
                    >
                      {turn.errorMessage}
                    </div>
                  )}
                </article>

                {/* Subtle Message Footer Actions */}
                {turn.status !== 'streaming' && (
                  <div className="msg-actions">
                    <button
                      type="button"
                      className="msg-action-btn"
                      title={copiedTurnId === turn.id ? '已复制' : '复制全文'}
                      onClick={() => void copyText(renderTurnProseText(turn), { kind: 'turn', id: turn.id })}
                    >
                      <CopyIconMorph copied={copiedTurnId === turn.id} size={15} />
                    </button>
                    <button
                      type="button"
                      className="msg-action-btn"
                      title="退回此条消息重新生成"
                      onClick={() => activeConvId && void regenerateTurn(activeConvId, turn.id)}
                    >
                      <RotateCcw size={15} strokeWidth={1.5} />
                    </button>
                  </div>
                )}

                {turn.compactionsAfter?.map((banner) => renderCompactionBanner(banner))}
              </div>
              );
            })}
          </div>
        )}
      </div>

      {!isEmpty && <ComposerIsland showScrollDown={showScrollDown} onScrollToLatest={scrollToLatest} />}

      {previewAttachment && (
        <div
          className="modal-backdrop open"
          onClick={(e) => {
            if (e.target === e.currentTarget) setPreviewAttachment(null);
          }}
        >
          <div
            className="attach-preview-modal elevated-popover"
            role="dialog"
            aria-modal="true"
            aria-label={`预览附件 ${previewAttachment.name}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="attach-preview-head">
              <div className="attach-preview-title">
                <span className="mono user-attach-ext">{previewAttachment.extLabel}</span>
                <span className="truncate">{previewAttachment.name}</span>
                <span className="mono user-attach-size">
                  {formatAttachmentSize(previewAttachment.sizeBytes)}
                </span>
              </div>
              <button
                type="button"
                className="canvas-icon-btn"
                style={{ width: 26, height: 26 }}
                aria-label="关闭预览"
                onClick={() => setPreviewAttachment(null)}
              >
                <X size={15} strokeWidth={1.6} />
              </button>
            </div>
            <div className="attach-preview-body">
              {previewAttachment.imageDataUrl ? (
                <img
                  src={previewAttachment.imageDataUrl}
                  alt={previewAttachment.name}
                  className="attach-preview-img"
                />
              ) : (
                <>
                  {previewAttachment.pageImages && previewAttachment.pageImages.length > 0 && (
                    <div className="attach-preview-pages">
                      {previewAttachment.pageImages.map((pageImg) => (
                        <figure key={pageImg.pageNumber} className="attach-preview-page-card">
                          <img
                            src={pageImg.dataUrl}
                            alt={pageImg.label ?? `第 ${pageImg.pageNumber} 页`}
                            className="attach-preview-page-img"
                          />
                          <figcaption className="mono">
                            {pageImg.label ?? `第 ${pageImg.pageNumber} 页`}
                          </figcaption>
                        </figure>
                      ))}
                    </div>
                  )}
                  <pre className="attach-preview-text mono">{previewAttachment.textContent ?? ''}</pre>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
