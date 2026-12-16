import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from 'react';
import {
  Activity,
  BarChart3,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Compass,
  ExternalLink,
  FilePenLine,
  FilePlus2,
  FileText,
  FolderOpen,
  Globe,
  HelpCircle,
  Lightbulb,
  ListTodo,
  Minimize2,
  Paperclip,
  Pencil,
  RotateCcw,
  Search,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
} from 'lucide-react';
import type {
  AgentMode,
  ApprovalResolution,
  ArtifactDoc,
  AttachmentItem,
  UserQuestionResolution,
} from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { useSmoothWheelScroll } from '../hooks/useQuietScroll';
import { GlisseSegmented } from './GlisseSegmented';
import { ComposerIsland } from './ComposerIsland';
import { MarkdownProse } from './MarkdownProse';
import { CopyIconMorph } from './CopyIconMorph';
import { ApprovalStack } from './ApprovalCard';
import { QuestionStack } from './QuestionCard';
import { InteractiveChartCard } from './InteractiveChartCard';
import { InteractiveWidgetCard } from './InteractiveWidgetCard';
import { HighlightedCode } from './HighlightedCode';
import { formatModShortcut } from '../utils/platform';
import { AttachmentPreviewModal } from './AttachmentPreviewModal';
import { ErrorBoundary } from './ErrorBoundary';
import { TodoChecklistCard } from './TodoChecklistCard';
import { TurnOutputsOverview } from './TurnOutputsOverview';
import { ConversationQuickNav } from './ConversationQuickNav';
import {
  deriveSmartWorkDirection,
  type ChatTurn,
  type CompactionBannerState,
  type InteractiveSurfaceState,
  type TraceStepItem,
} from '../data/seedData';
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
  if (/已中断|已中止|已取消|手动中断|interrupted|aborted/i.test(text)) return '已中断';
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
    } else if (cleanLabel.startsWith('ask_user_question') || cleanLabel.startsWith('等待回答') || cleanLabel.startsWith('已回答') || cleanLabel.startsWith('已跳过提问')) {
      toolName = 'ask_user_question';
    } else if (cleanLabel.startsWith('render_chart') || cleanLabel.startsWith('生成图表')) {
      toolName = 'render_chart';
    } else if (cleanLabel.startsWith('render_widget') || cleanLabel.startsWith('生成交互微件')) {
      toolName = 'render_widget';
    } else if (cleanLabel.startsWith('list_background_tasks') || cleanLabel.startsWith('后台任务列表')) {
      toolName = 'list_background_tasks';
    } else if (cleanLabel.startsWith('check_background_task') || cleanLabel.startsWith('查看后台')) {
      toolName = 'check_background_task';
    } else if (cleanLabel.startsWith('stop_background_task') || cleanLabel.startsWith('停止后台任务')) {
      toolName = 'stop_background_task';
    } else if (step.fullCommand || cleanLabel.startsWith('执行命令 ') || cleanLabel.startsWith('run_command') || cleanLabel.startsWith('后台运行 ') || cleanLabel.startsWith('后台任务')) {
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
        .replace(/^(?:read_file|edit_file|write_file|list_dir|grep_search|search_web|scrape_web|read_attachment_pages|search_attachment_document|ask_user_question|render_chart|render_widget)\s*[·:]?\s*/, '')
        .replace(/^(?:读取|编辑|写入|列出目录|检索|联网搜索|抓取网页|已阅读|阅读文档|检索文档|等待回答\s*·?|生成图表|生成交互微件)\s+/, '')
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
    case 'ask_user_question':
      return {
        isReasoning: false,
        icon: HelpCircle,
        verb: step.status === 'running' ? '等待回答' : '已提问',
        target,
        targetAsPill: false,
        exitNote,
      };
    case 'render_chart':
      return {
        isReasoning: false,
        icon: BarChart3,
        verb: step.status === 'running' ? '正在生成图表' : '生成图表',
        target,
        targetAsPill: true,
        exitNote,
      };
    case 'render_widget':
      return {
        isReasoning: false,
        icon: SlidersHorizontal,
        verb: step.status === 'running' ? '正在生成微件' : '生成微件',
        target,
        targetAsPill: true,
        exitNote,
      };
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
    case 'list_background_tasks':
      return {
        isReasoning: false,
        icon: ListTodo,
        verb: step.status === 'running' ? '正在查看后台任务' : '后台任务列表',
        target,
        targetAsPill: false,
        exitNote,
      };
    case 'check_background_task':
      return {
        isReasoning: false,
        icon: Activity,
        verb: step.status === 'running' ? '正在查看后台输出' : '查看后台',
        target,
        targetAsPill: true,
        exitNote,
      };
    case 'stop_background_task':
      return {
        isReasoning: false,
        icon: Square,
        verb: step.status === 'running' ? '正在停止后台任务' : '停止后台',
        target,
        targetAsPill: true,
        exitNote,
      };
    case 'run_command':
      return { isReasoning: false, icon: Terminal, verb: step.status === 'running' ? '正在运行' : '运行', target, targetAsPill: false, exitNote };
    default:
      return { isReasoning: false, icon: Terminal, verb: step.label, target: undefined, targetAsPill: false, exitNote };
  }
}

const TraceStepRow = memo(function TraceStepRow({
  step,
  isExpanded,
  onToggle,
  onOpenArtifact,
  onRequestOpenExternalLink,
}: {
  step: TraceStepItem;
  isExpanded: boolean;
  onToggle: (stepId: string) => void;
  onOpenArtifact: (artifactId: string) => void;
  onRequestOpenExternalLink: (url: string, label?: string) => void;
}) {
  // Keep heavy detail DOM (<pre> tool outputs up to 8KB+, reasoning traces, web cards)
  // unmounted while collapsed so multi-step PDF reading never bloats layout or paint cost.
  const [renderBody, setRenderBody] = useState(isExpanded);
  useEffect(() => {
    if (isExpanded) {
      setRenderBody(true);
      return;
    }
    if (!renderBody) return;
    const timer = setTimeout(() => setRenderBody(false), 260);
    return () => clearTimeout(timer);
  }, [isExpanded, renderBody]);

  const desc = describeTraceStep(step);
  const StepIcon = desc.icon;
  const hasDetails = Boolean(
    step.detail ||
      step.fullCommand ||
      (step.filePills && step.filePills.length > 0)
  );
  const isRunningStep = step.status === 'running';

  return (
    <div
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
          if (hasDetails) onToggle(step.id);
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
        {desc.target &&
          (desc.targetAsPill ? (
            <span className="trace-target-pill mono truncate" title={desc.target}>
              {desc.target}
            </span>
          ) : (
            <span
              className="trace-target-cmd mono truncate"
              title={step.fullCommand ?? desc.target}
            >
              {desc.target}
            </span>
          ))}
        {step.parallelBatchSize && step.parallelBatchSize > 1 && (
          <span
            className="trace-meta-pill"
            title={`与同批 ${step.parallelBatchSize} 个只读工具并行执行`}
          >
            并行
          </span>
        )}
        {step.backgroundTaskId && (
          <span
            className="trace-meta-pill mono"
            title={`关联后台任务 ${step.backgroundTaskId}`}
          >
            后台 · {step.backgroundTaskId}
          </span>
        )}
        {step.sandboxed && (
          <span
            className="trace-shield-ico"
            title={`运行于 ${step.sandboxBackend ?? 'OS'} 隔离沙盒`}
          >
            <Shield size={11.5} strokeWidth={1.7} />
          </span>
        )}
        {desc.exitNote && <span className="trace-exit-note">· {desc.exitNote}</span>}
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
            {renderBody && (
              <div className="trace-step-body-pad">
                {desc.isReasoning ? (
                  <div className="trace-reasoning-card">{step.detail}</div>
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
                    {step.detail &&
                      (() => {
                        const webPreview =
                          step.status !== 'error'
                            ? parseWebToolDetail(step.toolName, step.detail)
                            : null;
                        if (webPreview?.kind === 'search') {
                          return (
                            <div className="trace-web-preview">
                              {webPreview.answer && (
                                <div className="trace-web-answer">{webPreview.answer}</div>
                              )}
                              {webPreview.items.length > 0 && (
                                <div className="trace-web-items">
                                  {webPreview.items.map((item, idx) => (
                                    <div key={`${item.url}-${idx}`} className="trace-web-item">
                                      <div className="trace-web-item-head">
                                        {item.url ? (
                                          <button
                                            type="button"
                                            className="trace-web-item-title"
                                            onClick={() =>
                                              onRequestOpenExternalLink(item.url, item.title)
                                            }
                                          >
                                            <span className="trace-web-item-idx mono">
                                              {item.index ?? idx + 1}.
                                            </span>
                                            <span className="truncate">{item.title}</span>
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
                                            <span className="truncate">{item.title}</span>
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
                                        <div className="trace-web-item-snippet">{item.text}</div>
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
                                <div key={`${u.url}-${idx}`} className="trace-web-scrape-block">
                                  <div className="trace-web-item-head">
                                    <button
                                      type="button"
                                      className="trace-web-item-title"
                                      onClick={() =>
                                        onRequestOpenExternalLink(u.url, u.metadata?.title || u.url)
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
                                    <pre className="trace-web-scrape-content">{u.content}</pre>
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
                            onClick={() => onOpenArtifact(pill.artifactId)}
                          >
                            {pill.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
});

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
  const loadedTurns = useAppStore((s) =>
    s.activeConvId ? s.turnsByConv[s.activeConvId] : undefined
  );
  const agentMode = useAppStore((s) => s.settings.activeAgentMode);
  const artifacts = useAppStore((s) => s.artifacts);
  const setAgentMode = useAppStore((s) => s.setAgentMode);
  const setDraft = useAppStore((s) => s.setDraft);
  const openArtifact = useAppStore((s) => s.openArtifact);
  const resolveTurnApproval = useAppStore((s) => s.resolveTurnApproval);
  const resolveTurnQuestion = useAppStore((s) => s.resolveTurnQuestion);
  const toggleTurnTrace = useAppStore((s) => s.toggleTurnTrace);
  const regenerateTurn = useAppStore((s) => s.regenerateTurn);
  const editTurnPrompt = useAppStore((s) => s.editTurnPrompt);
  const requestOpenExternalLink = useAppStore((s) => s.requestOpenExternalLink);
  const showToast = useAppStore((s) => s.showToast);

  const stageScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollPositionsRef = useRef<Map<string, number>>(new Map());
  const activeConvIdRef = useRef<string | null>(activeConvId);
  const restoredConvIdRef = useRef<string | null>(null);
  const isRestoringScrollRef = useRef(false);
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
  const navHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRefs = useRef<{
    code: ReturnType<typeof setTimeout> | null;
    turn: ReturnType<typeof setTimeout> | null;
    user: ReturnType<typeof setTimeout> | null;
  }>({ code: null, turn: null, user: null });
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [navHighlightTurnId, setNavHighlightTurnId] = useState<string | null>(null);
  const [copiedCodeId, setCopiedCodeId] = useState<string | null>(null);
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);
  const [copiedUserId, setCopiedUserId] = useState<string | null>(null);
  const [editingTurnId, setEditingTurnId] = useState<string | null>(null);
  const [editingInitialText, setEditingInitialText] = useState('');
  const [editingHasText, setEditingHasText] = useState(false);
  const [previewAttachment, setPreviewAttachment] = useState<AttachmentItem | null>(null);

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
  const hasActiveQuestion = Boolean(
    lastTurn?.questions?.some((q) => q.phase === 'pending')
  );
  const isWorkingPhase = Boolean(
    lastTurn &&
      lastTurn.status === 'streaming' &&
      (Boolean(lastTurn.traceRunning) || hasActiveApproval || hasActiveQuestion)
  );

  const getWorkingTailBottom = useCallback((el: HTMLElement): { workingBottom: number; safeBottom: number } | null => {
    const lastTurnEl = el.querySelector<HTMLElement>('.turn:last-child');
    if (!lastTurnEl) return null;
    const traceEl = lastTurnEl.querySelector<HTMLElement>('.trace-block');
    const todoEl = lastTurnEl.querySelector<HTMLElement>('.todo-card');
    const approvalEl = lastTurnEl.querySelector<HTMLElement>('.approval-stack');
    const questionEl = lastTurnEl.querySelector<HTMLElement>('.question-stack');
    if (!traceEl && !todoEl && !approvalEl && !questionEl) return null;

    const workingBottom = Math.max(
      traceEl ? traceEl.getBoundingClientRect().bottom : -Infinity,
      todoEl ? todoEl.getBoundingClientRect().bottom : -Infinity,
      approvalEl ? approvalEl.getBoundingClientRect().bottom : -Infinity,
      questionEl ? questionEl.getBoundingClientRect().bottom : -Infinity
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

  // Synchronously restore per-conversation scroll position before paint whenever
  // switching conversations or finishing an async conversation load, while gating
  // scroll recording so browser clamping during DOM swaps never pollutes saved positions.
  useLayoutEffect(() => {
    const prevConvId = activeConvIdRef.current;
    activeConvIdRef.current = activeConvId;

    if (prevConvId !== activeConvId) {
      if (proseAnchorTimerRef.current) {
        clearTimeout(proseAnchorTimerRef.current);
        proseAnchorTimerRef.current = null;
      }
      userPausedTraceFollowRef.current = false;
    }

    const el = stageScrollRef.current;
    if (!el) return;

    isRestoringScrollRef.current = true;
    if (!activeConvId || isLoadingConv || isEmpty) {
      restoredConvIdRef.current = null;
      el.scrollTop = 0;
    } else {
      const savedTop = scrollPositionsRef.current.get(activeConvId);
      el.scrollTop = savedTop ?? 0;
      restoredConvIdRef.current = activeConvId;
    }

    const restoreRafId = requestAnimationFrame(() => {
      isRestoringScrollRef.current = false;
      updateScrollDownCue();
    });

    return () => {
      cancelAnimationFrame(restoreRafId);
    };
  }, [activeConvId, isLoadingConv, isEmpty, updateScrollDownCue]);

  // Placed after scroll restoration so its layout cleanup cancels any in-flight inertial
  // animation from the previous session before the new session's scrollTop is applied.
  useSmoothWheelScroll(stageScrollRef, { rebindKey: activeConvId });

  useEffect(() => {
    const el = stageScrollRef.current;
    if (!el) return;
    const onScroll = () => {
      const convId = activeConvIdRef.current;
      if (convId && restoredConvIdRef.current === convId && !isRestoringScrollRef.current) {
        scrollPositionsRef.current.set(convId, el.scrollTop);
      }
      updateScrollDownCue();
    };
    const onPointerDown = () => {
      isRestoringScrollRef.current = false;
    };
    const onWheel = (e: WheelEvent) => {
      isRestoringScrollRef.current = false;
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
    el.addEventListener('pointerdown', onPointerDown, { passive: true });
    updateScrollDownCue();
    return () => {
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('pointerdown', onPointerDown);
    };
  }, [updateScrollDownCue, getWorkingTailBottom, turns.length, activeConvId]);

  useEffect(() => {
    return () => {
      if (proseAnchorTimerRef.current) clearTimeout(proseAnchorTimerRef.current);
      if (navHighlightTimerRef.current) clearTimeout(navHighlightTimerRef.current);
      if (copyTimerRefs.current.code) clearTimeout(copyTimerRefs.current.code);
      if (copyTimerRefs.current.turn) clearTimeout(copyTimerRefs.current.turn);
      if (copyTimerRefs.current.user) clearTimeout(copyTimerRefs.current.user);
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
    const hasSavedScroll = Boolean(activeConvId && scrollPositionsRef.current.has(activeConvId));
    const startedNewOrRegeneratedTurn =
      lastTurn.status === 'streaming' &&
      ((!sameConv && !hasSavedScroll) || prev.lastStatus !== 'streaming' || turns.length !== prev.count);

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

    let rafId = 0;
    if (startedNewOrRegeneratedTurn) {
      userPausedTraceFollowRef.current = false;
      if (proseAnchorTimerRef.current) {
        clearTimeout(proseAnchorTimerRef.current);
        proseAnchorTimerRef.current = null;
      }
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const lastTurnEl = el.querySelector<HTMLElement>('.turn:last-child');
        if (lastTurnEl) scrollElementToTop(lastTurnEl, 'smooth');
      });
    } else if (transitionedToFinalProse || finishedWaterfallTurn) {
      if (proseAnchorTimerRef.current) {
        clearTimeout(proseAnchorTimerRef.current);
        proseAnchorTimerRef.current = null;
      }
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const lastTurnEl = el.querySelector<HTMLElement>('.turn:last-child');
        if (!lastTurnEl) return;
        const scRect = el.getBoundingClientRect();
        const turnRect = lastTurnEl.getBoundingClientRect();
        // Only anchor if user hasn't scrolled far up into earlier turns
        if (turnRect.top <= scRect.bottom + 160) {
          scrollElementToTop(lastTurnEl, 'smooth');
          proseAnchorTimerRef.current = setTimeout(() => {
            proseAnchorTimerRef.current = null;
            if (!userPausedTraceFollowRef.current) {
              anchorToProseTop(el);
            }
            updateScrollDownCue();
          }, 340);
        }
        updateScrollDownCue();
      });
    }
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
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
  const todoSig = lastTurn?.todoList?.items.map((it) => `${it.id}:${it.status}`).join(',') ?? '';
  const approvalSig = (lastTurn?.approvals ?? []).map((a) => `${a.id}:${a.phase}`).join(',');

  useEffect(() => {
    if (!isWorkingPhase) return;
    const el = stageScrollRef.current;
    if (!el) return;

    let rafId = 0;
    const scheduleTick = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        followWorkingTail(false);
        updateScrollDownCue();
      });
    };

    scheduleTick();
    const lastTurnEl = el.querySelector<HTMLElement>('.turn:last-child');
    if (!lastTurnEl || typeof ResizeObserver === 'undefined') {
      return () => {
        if (rafId) cancelAnimationFrame(rafId);
      };
    }

    const ro = new ResizeObserver(scheduleTick);
    ro.observe(lastTurnEl);
    const traceInner = lastTurnEl.querySelector<HTMLElement>('.trace-timeline');
    const todoCard = lastTurnEl.querySelector<HTMLElement>('.todo-card');
    const approvalStack = lastTurnEl.querySelector<HTMLElement>('.approval-stack');
    if (traceInner) ro.observe(traceInner);
    if (todoCard) ro.observe(todoCard);
    if (approvalStack) ro.observe(approvalStack);

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [isWorkingPhase, traceCount, todoSig, approvalSig, followWorkingTail, updateScrollDownCue]);

  const scrollToLatest = useCallback(() => {
    const el = stageScrollRef.current;
    if (!el) return;
    userPausedTraceFollowRef.current = false;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, []);

  const handleJumpToTurn = useCallback(
    (turnId: string) => {
      const el = stageScrollRef.current;
      if (!el) return;
      userPausedTraceFollowRef.current = true;
      const targetEl = el.querySelector<HTMLElement>(`.turn[data-turn-id="${CSS.escape(turnId)}"]`);
      if (!targetEl) return;
      scrollElementToTop(targetEl, 'smooth');
      if (navHighlightTimerRef.current) clearTimeout(navHighlightTimerRef.current);
      setNavHighlightTurnId(turnId);
      navHighlightTimerRef.current = setTimeout(() => {
        navHighlightTimerRef.current = null;
        setNavHighlightTurnId((cur) => (cur === turnId ? null : cur));
      }, 900);
    },
    [scrollElementToTop]
  );

  const copyText = useCallback(async (
    text: string,
    mode: { kind: 'code'; id: string } | { kind: 'turn'; id: string } | { kind: 'user'; id: string }
  ) => {
    try {
      await navigator.clipboard.writeText(text);
      if (mode.kind === 'code') {
        if (copyTimerRefs.current.code) clearTimeout(copyTimerRefs.current.code);
        setCopiedCodeId(mode.id);
        copyTimerRefs.current.code = setTimeout(() => {
          copyTimerRefs.current.code = null;
          setCopiedCodeId((cur) => (cur === mode.id ? null : cur));
        }, 1600);
      } else if (mode.kind === 'user') {
        if (copyTimerRefs.current.user) clearTimeout(copyTimerRefs.current.user);
        setCopiedUserId(mode.id);
        copyTimerRefs.current.user = setTimeout(() => {
          copyTimerRefs.current.user = null;
          setCopiedUserId((cur) => (cur === mode.id ? null : cur));
        }, 1600);
      } else {
        if (copyTimerRefs.current.turn) clearTimeout(copyTimerRefs.current.turn);
        setCopiedTurnId(mode.id);
        copyTimerRefs.current.turn = setTimeout(() => {
          copyTimerRefs.current.turn = null;
          setCopiedTurnId((cur) => (cur === mode.id ? null : cur));
        }, 1600);
      }
    } catch {
      showToast('复制失败，请检查剪贴板权限');
    }
  }, [showToast]);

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

  const handleClosePreview = useCallback(() => {
    setPreviewAttachment(null);
  }, []);

  const handleResolveApproval = useCallback(
    (turnId: string, approvalId: string, resolution: ApprovalResolution) => {
      userPausedTraceFollowRef.current = false;
      if (activeConvId) {
        resolveTurnApproval(activeConvId, turnId, approvalId, resolution);
      }
    },
    [activeConvId, resolveTurnApproval]
  );

  const handleResolveQuestion = useCallback(
    (turnId: string, questionId: string, resolution: UserQuestionResolution) => {
      userPausedTraceFollowRef.current = false;
      if (activeConvId) {
        resolveTurnQuestion(activeConvId, turnId, questionId, resolution);
      }
    },
    [activeConvId, resolveTurnQuestion]
  );

  const handleToggleTurnTrace = useCallback(
    (turnId: string) => {
      if (activeConvId) {
        toggleTurnTrace(activeConvId, turnId);
      }
    },
    [activeConvId, toggleTurnTrace]
  );

  const handleRegenerateTurn = useCallback(
    (turnId: string) => {
      if (activeConvId) {
        void regenerateTurn(activeConvId, turnId);
      }
    },
    [activeConvId, regenerateTurn]
  );

  const handleEditHasTextChange = useCallback((hasText: boolean) => {
    setEditingHasText(hasText);
  }, []);

  useEffect(() => {
    setEditingTurnId(null);
    setPreviewAttachment(null);
  }, [activeConvId]);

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

  return (
    <div className="workspace-view" id="workspaceView">
      <div className={`stage-scroll${isEmpty ? ' empty-mode' : ''}`} id="stageScroll" ref={stageScrollRef}>
        {isEmpty ? (
          <>
            <div className="empty-hero stage-slide-in">
              <h1 className="empty-greeting">留一点空白，慢慢开始。</h1>
              <p className="empty-sub">
                静谧纸感 Agent 工作台 · 按 <span className="mono">{formatModShortcut('K')}</span> 检索项目或直接输入想法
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
            {turns.map((turn) => (
                <TurnRow
                  key={turn.id}
                  turn={turn}
                  artifacts={artifacts}
                  isNavTarget={navHighlightTurnId === turn.id}
                  isEditing={editingTurnId === turn.id}
                isRunning={Boolean(runningId)}
                copiedCode={copiedCodeId === turn.id}
                copiedTurn={copiedTurnId === turn.id}
                copiedUser={copiedUserId === turn.id}
                editingInitialText={editingTurnId === turn.id ? editingInitialText : ''}
                editingHasText={editingTurnId === turn.id ? editingHasText : false}
                editTextareaRef={editTextareaRef}
                editComposingRef={editComposingRef}
                onEditHasTextChange={handleEditHasTextChange}
                onSyncEditTextareaHeight={syncEditTextareaHeight}
                onStartEdit={startEditTurn}
                onCancelEdit={cancelEditTurn}
                onSubmitEdit={submitEditTurn}
                onCopyText={copyText}
                onPreviewAttachment={setPreviewAttachment}
                onToggleTrace={handleToggleTurnTrace}
                onOpenArtifact={openArtifact}
                onRequestOpenExternalLink={requestOpenExternalLink}
                onResolveApproval={handleResolveApproval}
                onResolveQuestion={handleResolveQuestion}
                onRegenerate={handleRegenerateTurn}
              />
            ))}
          </div>
        )}
      </div>

      {!isEmpty && !isLoadingConv && (
        <ConversationQuickNav
          turns={turns}
          scrollContainerRef={stageScrollRef}
          onSelectTurn={handleJumpToTurn}
        />
      )}

      {!isEmpty && <ComposerIsland showScrollDown={showScrollDown} onScrollToLatest={scrollToLatest} />}

      <AttachmentPreviewModal attachment={previewAttachment} onClose={handleClosePreview} />
    </div>
  );
}

function formatTurnProseForCopy(turn: ChatTurn): string {
  const parts: string[] = [];
  if (turn.proseParagraphs) parts.push(...turn.proseParagraphs);
  if (turn.proseHeading) parts.push(`## ${turn.proseHeading}`);
  if (turn.proseBullets) {
    parts.push(...turn.proseBullets.map((b) => `- **${b.bold}**：${b.body}`));
  }
  if (turn.streamChunks?.length) parts.push(turn.streamChunks.join(''));
  return parts.join('\n\n');
}

const CompactionBannerItem = memo(function CompactionBannerItem({
  banner,
  open,
  onToggle,
}: {
  banner: CompactionBannerState;
  open: boolean;
  onToggle: (id: string) => void;
}) {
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
    <div className={`compaction-divider${open ? ' open' : ''}`}>
      <div className="compaction-divider-bar">
        <span className="compaction-divider-rule" aria-hidden="true" />
        <button
          type="button"
          className="compaction-divider-pill"
          aria-expanded={open}
          title="点击展开或收起上下文压缩摘要"
          onClick={() => onToggle(banner.id)}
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
          {open && (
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
          )}
        </div>
      </div>
    </div>
  );
});

const InteractiveSurfaceStack = memo(function InteractiveSurfaceStack({
  surfaces,
}: {
  surfaces: InteractiveSurfaceState[];
}) {
  if (surfaces.length === 0) return null;
  return (
    <div className="interactive-surface-stack">
      {surfaces.map((surface) => {
        if (surface.kind === 'chart' && surface.chartSpec) {
          return (
            <ErrorBoundary
              key={surface.id}
              variant="inline"
              resetKey={surface.id}
              fallbackText={surface.chartSpec.title}
            >
              <InteractiveChartCard spec={surface.chartSpec} artifactId={surface.id} />
            </ErrorBoundary>
          );
        }
        if (surface.kind === 'widget' && surface.widgetSpec) {
          return (
            <ErrorBoundary
              key={surface.id}
              variant="inline"
              resetKey={surface.id}
              fallbackText={surface.widgetSpec.title}
            >
              <InteractiveWidgetCard spec={surface.widgetSpec} artifactId={surface.id} />
            </ErrorBoundary>
          );
        }
        return null;
      })}
    </div>
  );
});

interface TurnRowProps {
  turn: ChatTurn;
  artifacts: Record<string, ArtifactDoc>;
  isNavTarget: boolean;
  isEditing: boolean;
  isRunning: boolean;
  copiedCode: boolean;
  copiedTurn: boolean;
  copiedUser: boolean;
  editingInitialText: string;
  editingHasText: boolean;
  editTextareaRef: RefObject<HTMLTextAreaElement | null>;
  editComposingRef: MutableRefObject<boolean>;
  onEditHasTextChange: (hasText: boolean) => void;
  onSyncEditTextareaHeight: (growOnly?: boolean) => void;
  onStartEdit: (turn: ChatTurn) => void;
  onCancelEdit: () => void;
  onSubmitEdit: () => Promise<void>;
  onCopyText: (
    text: string,
    mode: { kind: 'code'; id: string } | { kind: 'turn'; id: string } | { kind: 'user'; id: string }
  ) => Promise<void>;
  onPreviewAttachment: (att: AttachmentItem) => void;
  onToggleTrace: (turnId: string) => void;
  onOpenArtifact: (artifactId: string, options?: { viewMode?: 'source' | 'diff' }) => void;
  onRequestOpenExternalLink: (url: string, label?: string) => void;
  onResolveApproval: (turnId: string, approvalId: string, resolution: ApprovalResolution) => void;
  onResolveQuestion: (
    turnId: string,
    questionId: string,
    resolution: UserQuestionResolution
  ) => void;
  onRegenerate: (turnId: string) => void;
}

const TurnRow = memo(function TurnRow({
  turn,
  artifacts,
  isNavTarget,
  isEditing,
  isRunning,
  copiedCode,
  copiedTurn,
  copiedUser,
  editingInitialText,
  editingHasText,
  editTextareaRef,
  editComposingRef,
  onEditHasTextChange,
  onSyncEditTextareaHeight,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onCopyText,
  onPreviewAttachment,
  onToggleTrace,
  onOpenArtifact,
  onRequestOpenExternalLink,
  onResolveApproval,
  onResolveQuestion,
  onRegenerate,
}: TurnRowProps) {
  const [expandedTraceSteps, setExpandedTraceSteps] = useState<Record<string, boolean>>({});
  const [expandedCompactions, setExpandedCompactions] = useState<Record<string, boolean>>({});

  const handleToggleTraceStep = useCallback((stepId: string) => {
    setExpandedTraceSteps((prev) => ({
      ...prev,
      [stepId]: !prev[stepId],
    }));
  }, []);

  const handleToggleCompaction = useCallback((bannerId: string) => {
    setExpandedCompactions((prev) => ({
      ...prev,
      [bannerId]: !prev[bannerId],
    }));
  }, []);

  const handleResolveTurnApproval = useCallback(
    (approvalId: string, resolution: ApprovalResolution) => {
      onResolveApproval(turn.id, approvalId, resolution);
    },
    [onResolveApproval, turn.id]
  );

  const handleResolveTurnQuestion = useCallback(
    (questionId: string, resolution: UserQuestionResolution) => {
      onResolveQuestion(turn.id, questionId, resolution);
    },
    [onResolveQuestion, turn.id]
  );

  const beforeProseSurfaces = (turn.interactiveSurfaces ?? []).filter(
    (s) => s.placement === 'before_prose'
  );
  const afterProseSurfaces = (turn.interactiveSurfaces ?? []).filter(
    (s) => s.placement !== 'before_prose'
  );

  const streamedText = turn.streamChunks && turn.streamChunks.length > 0 ? turn.streamChunks.join('') : '';
  const liveDirectionHint = turn.traceRunning
    ? deriveSmartWorkDirection(turn.traceSteps ?? [], undefined)
    : undefined;
  const traceHeadingText = turn.traceRunning
    ? turn.currentFocus || turn.traceSummary
    : turn.traceSummary;
  const showLiveSubhint = Boolean(
    turn.traceRunning &&
      turn.currentFocus &&
      liveDirectionHint &&
      liveDirectionHint !== turn.currentFocus
  );

  return (
    <div className="turn" data-turn-id={turn.id}>
      {turn.compactionsBefore?.map((banner) => (
        <CompactionBannerItem
          key={banner.id}
          banner={banner}
          open={Boolean(expandedCompactions[banner.id])}
          onToggle={handleToggleCompaction}
        />
      ))}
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
                  onEditHasTextChange(Boolean(e.currentTarget.value.trim()));
                  onSyncEditTextareaHeight(false);
                }}
                onBlur={() => {
                  editComposingRef.current = false;
                }}
                onChange={(e) => {
                  const nativeComposing = Boolean(
                    (e.nativeEvent as InputEvent | undefined)?.isComposing
                  );
                  if (editComposingRef.current || nativeComposing) {
                    onSyncEditTextareaHeight(true);
                    return;
                  }
                  onEditHasTextChange(Boolean(e.target.value.trim()));
                  onSyncEditTextareaHeight(false);
                }}
                onKeyDown={(e) => {
                  const composing =
                    editComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229;
                  if (e.key === 'Escape' && !composing) {
                    e.preventDefault();
                    e.stopPropagation();
                    onCancelEdit();
                    return;
                  }
                  if (e.key === 'Enter' && !e.shiftKey && !composing) {
                    e.preventDefault();
                    void onSubmitEdit();
                  }
                }}
              />
              <div className="user-edit-footer">
                <span className="user-edit-hint">Enter 发送 · Shift+Enter 换行 · Esc 取消</span>
                <div className="user-edit-actions">
                  <button
                    type="button"
                    className="btn-ghost user-edit-cancel"
                    onClick={onCancelEdit}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn-primary user-edit-submit"
                    disabled={!editingHasText || isRunning}
                    onClick={() => void onSubmitEdit()}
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
                        onClick={() => onPreviewAttachment(att)}
                      >
                        <img src={att.imageDataUrl} alt={att.name} className="user-attach-thumb" />
                      </button>
                    ) : (
                      <button
                        key={att.id}
                        type="button"
                        className="user-attach-file-pill"
                        title={
                          att.textContent !== undefined || (att.pageImages && att.pageImages.length > 0)
                            ? `${att.name} · ${formatAttachmentSize(att.sizeBytes)}（点击预览内容）`
                            : `${att.name} · ${formatAttachmentSize(att.sizeBytes)}`
                        }
                        onClick={() => {
                          if (att.textContent !== undefined || (att.pageImages && att.pageImages.length > 0)) {
                            onPreviewAttachment(att);
                          }
                        }}
                      >
                        <Paperclip size={11.5} strokeWidth={1.7} />
                        <span className="mono user-attach-ext">{att.extLabel}</span>
                        <span className="user-attach-name truncate">{att.name}</span>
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
              {turn.userText && (
                <div className={`user-bubble${isNavTarget ? ' is-nav-target' : ''}`}>
                  <div className="user-bubble-text">{turn.userText}</div>
                </div>
              )}
              <div className={`user-bubble-actions${copiedUser ? ' is-copied' : ''}`}>
                {turn.userText && (
                  <button
                    type="button"
                    className="msg-action-btn"
                    title={copiedUser ? '已复制' : '复制消息'}
                    onClick={() => void onCopyText(turn.userText, { kind: 'user', id: turn.id })}
                  >
                    <CopyIconMorph copied={copiedUser} size={14} />
                  </button>
                )}
                <button
                  type="button"
                  className="msg-action-btn"
                  title={isRunning ? '输出中暂不可编辑' : '编辑并重新发送'}
                  disabled={isRunning}
                  onClick={() => onStartEdit(turn)}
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
            onClick={() => onToggleTrace(turn.id)}
          >
            {turn.traceRunning && turn.currentFocus ? (
              <Compass size={14} strokeWidth={1.6} />
            ) : (
              <Lightbulb size={14} strokeWidth={1.5} />
            )}
            <span className={turn.traceRunning ? 'shimmer' : ''}>{traceHeadingText}</span>
            {showLiveSubhint && (
              <span className="trace-live-subhint truncate">{liveDirectionHint}</span>
            )}
            <ChevronDown className="chevron" size={13} strokeWidth={1.5} />
          </button>
          <div className="trace-timeline-shell">
            <div className="trace-timeline-inner">
              <div className="trace-timeline">
                {(turn.traceSteps ?? []).map((step) =>
                  step.kind === 'focus' ? (
                    <div key={step.id} className="trace-phase-row">
                      <Compass size={12} strokeWidth={1.7} />
                      <span>{step.label}</span>
                    </div>
                  ) : (
                    <TraceStepRow
                      key={step.id}
                      step={step}
                      isExpanded={Boolean(expandedTraceSteps[step.id])}
                      onToggle={handleToggleTraceStep}
                      onOpenArtifact={onOpenArtifact}
                      onRequestOpenExternalLink={onRequestOpenExternalLink}
                    />
                  )
                )}
                {turn.traceRunning &&
                  !(turn.traceSteps ?? []).some((st) => st.status === 'running') && (
                    <div className="trace-working-foot shimmer">
                      {turn.currentFocus || '正在处理…'}
                    </div>
                  )}
              </div>
            </div>
          </div>
        </div>
      )}

      {turn.todoList && turn.todoList.items.length > 0 && (
        <TodoChecklistCard todoList={turn.todoList} />
      )}

      {/* Inline Minimalist Paper Approvals: collapsed 1-line history + active pending cards */}
      {turn.approvals && turn.approvals.length > 0 && (
        <ApprovalStack
          approvals={turn.approvals}
          onResolve={handleResolveTurnApproval}
        />
      )}

      {/* Inline Interactive User Questions */}
      {turn.questions && turn.questions.length > 0 && (
        <QuestionStack
          questions={turn.questions}
          onResolve={handleResolveTurnQuestion}
        />
      )}

      {beforeProseSurfaces.length > 0 && (
        <InteractiveSurfaceStack surfaces={beforeProseSurfaces} />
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
                onClick={() => void onCopyText(turn.codeBlock!.code, { kind: 'code', id: turn.id })}
              >
                <CopyIconMorph copied={copiedCode} size={12} />
                <span>{copiedCode ? '已复制' : '复制'}</span>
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
        {streamedText.length > 0 && (
          <ErrorBoundary variant="inline" resetKey={turn.id} fallbackText={streamedText}>
            <MarkdownProse
              content={streamedText}
              streaming={turn.status === 'streaming'}
              mode={turn.waterfall ? 'waterfall' : 'stream'}
            />
          </ErrorBoundary>
        )}

        {afterProseSurfaces.length > 0 && (
          <InteractiveSurfaceStack surfaces={afterProseSurfaces} />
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

      <TurnOutputsOverview
        fileChanges={turn.fileChanges}
        interactiveSurfaces={turn.interactiveSurfaces}
        artifacts={artifacts}
        onOpenArtifact={onOpenArtifact}
      />

      {/* Subtle Message Footer Actions */}
      {turn.status !== 'streaming' && (
        <div className="msg-actions">
          <button
            type="button"
            className="msg-action-btn"
            title={copiedTurn ? '已复制' : '复制全文'}
            onClick={() => void onCopyText(formatTurnProseForCopy(turn), { kind: 'turn', id: turn.id })}
          >
            <CopyIconMorph copied={copiedTurn} size={15} />
          </button>
          <button
            type="button"
            className="msg-action-btn"
            title="退回此条消息重新生成"
            onClick={() => onRegenerate(turn.id)}
          >
            <RotateCcw size={15} strokeWidth={1.5} />
          </button>
        </div>
      )}

      {turn.compactionsAfter?.map((banner) => (
        <CompactionBannerItem
          key={banner.id}
          banner={banner}
          open={Boolean(expandedCompactions[banner.id])}
          onToggle={handleToggleCompaction}
        />
      ))}
    </div>
  );
});
