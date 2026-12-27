import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from 'react';
import {
  Activity,
  AtSign,
  BarChart3,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Compass,
  ExternalLink,
  FileCode2,
  FilePenLine,
  FilePlus2,
  FileText,
  FolderOpen,
  Globe,
  HelpCircle,
  KeyRound,
  Lightbulb,
  ListTodo,
  Minimize2,
  Paperclip,
  Pencil,
  Reply,
  RotateCcw,
  Search,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import {
  panguSpacing,
  type AgentMode,
  type ApprovalResolution,
  type ArtifactDoc,
  type AttachmentItem,
  type QuotedReplyRef,
  type UserQuestionResolution,
} from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import {
  getEstimatedFrameDt,
  recordObservedFrameDt,
  useSmoothWheelScroll,
} from '../hooks/useQuietScroll';
import { GlisseSegmented } from './GlisseSegmented';
import { ComposerIsland } from './ComposerIsland';
import { MarkdownProse } from './MarkdownProse';
import { CopyIconMorph } from './CopyIconMorph';
import { AnimatedTracePill } from './AnimatedTracePill';
import { ApprovalStack } from './ApprovalCard';
import { QuestionStack } from './QuestionCard';
import { InteractiveChartCard } from './InteractiveChartCard';
import { InteractiveWidgetCard } from './InteractiveWidgetCard';
import { HighlightedCode } from './HighlightedCode';
import { formatModShortcut } from '../utils/platform';
import { writeTextToClipboard } from '../utils/clipboard';
import {
  findQuoteHighlightRectsInTurn,
  showQuoteHighlightOverlay,
} from '../utils/quoteHighlight';
import type { SelectionRect } from '../utils/smoothSelection';
import { AttachmentPreviewModal } from './AttachmentPreviewModal';
import { ErrorBoundary } from './ErrorBoundary';
import { TodoChecklistCard } from './TodoChecklistCard';
import { TurnOutputsOverview } from './TurnOutputsOverview';
import { ConversationQuickNav } from './ConversationQuickNav';
import { TurnReplyScrollIndex } from './TurnReplyScrollIndex';
import { ConversationFindBar } from './ConversationFindBar';
import {
  buildQuoteExcerpt,
  countRealTraceSteps,
  deriveSmartWorkDirection,
  formatTurnProseForCopy,
  summarizeTraceSteps,
  type ChatTurn,
  type CompactionBannerState,
  type InteractiveSurfaceState,
  type TraceGroupBlock,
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
  // Two-phase mount + visual reveal so CSS grid-template-rows (0fr <-> 1fr) always animates smoothly
  // both on open (mount body first, then flip `visualExpanded` next frame) and on close (collapse first, then unmount).
  const [renderBody, setRenderBody] = useState(isExpanded);
  const [visualExpanded, setVisualExpanded] = useState(isExpanded);
  const renderBodyRef = useRef(renderBody);
  renderBodyRef.current = renderBody;
  useEffect(() => {
    if (isExpanded) {
      setRenderBody(true);
      let raf1 = 0;
      let raf2 = 0;
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          setVisualExpanded(true);
        });
      });
      return () => {
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
      };
    }
    setVisualExpanded(false);
    if (!renderBodyRef.current) return;
    const timer = setTimeout(() => setRenderBody(false), 260);
    return () => clearTimeout(timer);
  }, [isExpanded]);

  const autoPanguSpacing = useAppStore((s) => s.settings.autoPanguSpacing ?? true);
  const desc = describeTraceStep(step);
  const webPreview = useMemo(
    () =>
      step.detail && step.status !== 'error'
        ? parseWebToolDetail(step.toolName, step.detail)
        : null,
    [step.detail, step.status, step.toolName]
  );
  const reasoningDetail = useMemo(
    () =>
      desc.isReasoning && step.detail
        ? autoPanguSpacing
          ? panguSpacing(step.detail)
          : step.detail
        : step.detail,
    [desc.isReasoning, step.detail, autoPanguSpacing]
  );
  const StepIcon = desc.icon;
  const hasDetails = Boolean(
    step.detail ||
      step.fullCommand ||
      step.inputPreview ||
      step.status === 'running' ||
      (step.filePills && step.filePills.length > 0)
  );
  const isRunningStep = step.status === 'running';

  return (
    <div
      data-trace-step-id={step.id}
      className={`trace-step${visualExpanded ? ' is-expanded' : ''}${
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
        <span className="trace-step-node">
          <StepIcon
            size={13.5}
            strokeWidth={1.6}
            className={`trace-step-icon${step.status === 'error' ? ' error' : ''}`}
          />
        </span>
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
        <div className="trace-step-body-shell" aria-hidden={!visualExpanded}>
          <div className="trace-step-body-inner">
            {renderBody && (
              <div className="trace-step-body-pad">
                {desc.isReasoning ? (
                  <div className="trace-reasoning-card" data-pangu-ignore="">
                    {reasoningDetail ? reasoningDetail : <span className="shimmer">正在思考…</span>}
                  </div>
                ) : (
                  <div className="trace-tool-card">
                    {step.fullCommand ? (
                      <div className="trace-tool-cmd-bar">
                        <span className="trace-cmd-prompt mono">$</span>
                        <HighlightedCode
                          code={step.fullCommand}
                          language="bash"
                          className="trace-cmd-code"
                        />
                      </div>
                    ) : (
                      step.inputPreview && (
                        <pre className="trace-tool-args-bar mono">{step.inputPreview}</pre>
                      )
                    )}
                    {step.detail ? (
                      (() => {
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
                      })()
                    ) : (
                      isRunningStep && (
                        <div className="trace-tool-running-hint">
                          <span className="shimmer">
                            {step.toolName === 'ask_user_question'
                              ? '等待您的回答…'
                              : '正在执行并等待返回…'}
                          </span>
                        </div>
                      )
                    )}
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

const TraceGroupView = memo(function TraceGroupView({
  turnId,
  block,
  isStepExpanded,
  onToggleGroup,
  onToggleStep,
  onOpenArtifact,
  onRequestOpenExternalLink,
}: {
  turnId: string;
  block: TraceGroupBlock;
  isStepExpanded: (stepId: string) => boolean;
  onToggleGroup: (turnId: string, blockId: string) => void;
  onToggleStep: (stepId: string) => void;
  onOpenArtifact: (artifactId: string) => void;
  onRequestOpenExternalLink: (url: string, label?: string) => void;
}) {
  const [renderTimeline, setRenderTimeline] = useState(Boolean(block.open));
  const [visualOpen, setVisualOpen] = useState(Boolean(block.open));
  const renderTimelineRef = useRef(renderTimeline);
  renderTimelineRef.current = renderTimeline;

  useEffect(() => {
    if (block.open) {
      setRenderTimeline(true);
      let raf1 = 0;
      let raf2 = 0;
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          setVisualOpen(true);
        });
      });
      return () => {
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
      };
    }
    setVisualOpen(false);
    if (!renderTimelineRef.current) return;
    const timer = setTimeout(() => setRenderTimeline(false), 260);
    return () => clearTimeout(timer);
  }, [block.open]);

  const realStepCount = countRealTraceSteps(block.steps);
  if (realStepCount === 0) {
    if (!block.running) return null;
    return (
      <div className="trace-block is-placeholder is-running" data-trace-group-id={block.id}>
        <div className="trace-toggle is-static">
          {block.focus ? (
            <Compass size={14} strokeWidth={1.6} className="trace-toggle-ico is-focus" />
          ) : (
            <Lightbulb size={14} strokeWidth={1.5} className="trace-toggle-ico" />
          )}
          <span className="trace-toggle-heading truncate shimmer">
            {block.focus || block.summary || '正在分析请求…'}
          </span>
        </div>
      </div>
    );
  }

  const liveDirectionHint = block.running
    ? deriveSmartWorkDirection(block.steps, undefined)
    : undefined;
  const headingText = block.running
    ? block.focus || liveDirectionHint || block.summary || '正在处理…'
    : block.focus || block.summary || summarizeTraceSteps(block.steps);
  const completedMeta =
    !block.running && block.focus
      ? block.summary && block.summary !== block.focus
        ? block.summary
        : summarizeTraceSteps(block.steps)
      : undefined;
  const showLiveSubhint = Boolean(
    block.running &&
      block.focus &&
      liveDirectionHint &&
      liveDirectionHint !== block.focus
  );

  return (
    <div
      className={`trace-block${visualOpen ? ' open' : ''}${block.running ? ' is-running' : ''}`}
      data-trace-group-id={block.id}
    >
      <button
        type="button"
        className="trace-toggle"
        aria-expanded={Boolean(block.open)}
        onClick={() => onToggleGroup(turnId, block.id)}
      >
        {block.focus ? (
          <Compass
            size={14}
            strokeWidth={1.6}
            className={`trace-toggle-ico${block.running ? ' is-focus' : ''}`}
          />
        ) : (
          <Lightbulb size={14} strokeWidth={1.5} className="trace-toggle-ico" />
        )}
        <span className={`trace-toggle-heading truncate${block.running ? ' shimmer' : ''}`}>
          {headingText}
        </span>
        {showLiveSubhint && liveDirectionHint && (
          <AnimatedTracePill
            text={liveDirectionHint}
            className="trace-live-subhint"
            maxInnerWidth={224}
          />
        )}
        {block.running && (
          <AnimatedTracePill
            text={`${realStepCount} 步`}
            className="trace-step-count mono"
          />
        )}
        {completedMeta && (
          <span className="trace-toggle-meta">· {completedMeta}</span>
        )}
        <ChevronDown className="chevron" size={13} strokeWidth={1.5} />
      </button>
      <div className="trace-timeline-shell">
        <div className="trace-timeline-inner">
          {renderTimeline && (
            <div className="trace-timeline">
              {block.steps.map((step) =>
                step.kind === 'focus' ? (
                  <div key={step.id} className="trace-phase-row">
                    <span className="trace-step-node">
                      <Compass size={12.5} strokeWidth={1.7} />
                    </span>
                    <span>{step.label}</span>
                  </div>
                ) : (
                  <TraceStepRow
                    key={step.id}
                    step={step}
                    isExpanded={isStepExpanded(step.id)}
                    onToggle={onToggleStep}
                    onOpenArtifact={onOpenArtifact}
                    onRequestOpenExternalLink={onRequestOpenExternalLink}
                  />
                )
              )}
              {block.running && !block.steps.some((st) => st.status === 'running') && (
                <div className="trace-working-foot shimmer">
                  {block.focus || liveDirectionHint || '正在处理…'}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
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

interface SavedConvScroll {
  scrollTop: number;
  anchorTurnId: string | null;
  anchorOffset: number;
}

interface StreamActionsHandle {
  hydrateAroundIndex: (idx: number, radiusBefore?: number, radiusAfter?: number) => boolean;
}

const PROGRESSIVE_TURN_THRESHOLD = 10;
const INITIAL_BEFORE = 3;
const INITIAL_AFTER = 5;
const DEFAULT_DEFERRED_HEIGHT = 220;
const IDLE_HYDRATE_BATCH = 3;
const IDLE_LOOKAHEAD_COUNT = 15;

function isTurnProtectedFromDefer(turn: ChatTurn): boolean {
  if (turn.status === 'streaming') return true;
  if (turn.approvals?.some((a) => a.phase === 'pending' || a.phase === 'evaluating')) return true;
  if (turn.questions?.some((q) => q.phase === 'pending')) return true;
  return false;
}

function computeInitialProgressiveWindow(
  turns: readonly ChatTurn[],
  savedScroll?: SavedConvScroll
): { deferredIds: Set<string>; endIdx: number } {
  const deferredIds = new Set<string>();
  if (turns.length <= PROGRESSIVE_TURN_THRESHOLD) {
    return { deferredIds, endIdx: Math.max(0, turns.length - 1) };
  }
  const foundIdx = savedScroll?.anchorTurnId
    ? turns.findIndex((t) => t.id === savedScroll.anchorTurnId)
    : -1;
  const anchorIdx = foundIdx >= 0 ? foundIdx : 0;
  const startIdx = Math.max(0, anchorIdx - INITIAL_BEFORE);
  const endIdx = Math.min(turns.length - 1, anchorIdx + INITIAL_AFTER);
  const lastIsStreaming = turns[turns.length - 1]?.status === 'streaming';

  for (let i = 0; i < turns.length; i++) {
    if (i >= startIdx && i <= endIdx) continue;
    const t = turns[i]!;
    if (isTurnProtectedFromDefer(t)) continue;
    if (lastIsStreaming && i === turns.length - 1) continue;
    deferredIds.add(t.id);
  }
  return { deferredIds, endIdx };
}

function scheduleIdleTask(fn: () => void): () => void {
  if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
    const win = window as Window & {
      requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback: (handle: number) => void;
    };
    const id = win.requestIdleCallback(fn, { timeout: 250 });
    return () => win.cancelIdleCallback(id);
  }
  const timer = setTimeout(fn, 48);
  return () => clearTimeout(timer);
}

const ConversationLoadingSkeleton = memo(function ConversationLoadingSkeleton() {
  return (
    <div
      className="reading-container stage-loading-skeleton"
      id="chatStream"
      aria-busy="true"
      aria-label="正在加载会话"
    >
      <div className="skeleton-turn">
        <div className="skeleton-user-row">
          <div className="skeleton-user-pill short" />
        </div>
        <div className="skeleton-trace-line" />
        <div className="skeleton-prose">
          <div className="skeleton-line w-100" />
          <div className="skeleton-line w-92" />
          <div className="skeleton-line w-58" />
        </div>
      </div>
      <div className="skeleton-turn">
        <div className="skeleton-user-row">
          <div className="skeleton-user-pill" />
        </div>
        <div className="skeleton-prose">
          <div className="skeleton-line w-100" />
          <div className="skeleton-line w-82" />
          <div className="skeleton-line w-92" />
          <div className="skeleton-line w-58" />
        </div>
      </div>
    </div>
  );
});

interface ConversationTurnListProps {
  convId: string | null;
  turns: readonly ChatTurn[];
  scrollPositionsRef: MutableRefObject<Map<string, SavedConvScroll>>;
  stageScrollRef: RefObject<HTMLDivElement | null>;
  isRestoringScrollRef: MutableRefObject<boolean>;
  turnHeightCacheRef: MutableRefObject<Map<string, number>>;
  recordMeasuredTurnHeights: (container: HTMLElement) => void;
  streamActionsRef: MutableRefObject<StreamActionsHandle | null>;
  navHighlight: { turnId: string; scope: 'turn' | 'assistant' } | null;
  editingTurnId: string | null;
  isRunning: boolean;
  copiedCodeId: string | null;
  copiedTurnId: string | null;
  copiedUserId: string | null;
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
  onToggleTrace: (turnId: string, blockId?: string) => void;
  onOpenArtifact: (artifactId: string, options?: { viewMode?: 'preview' | 'source' | 'diff' }) => void;
  onRequestOpenExternalLink: (url: string, label?: string) => void;
  onResolveApproval: (turnId: string, approvalId: string, resolution: ApprovalResolution) => void;
  onResolveQuestion: (
    turnId: string,
    questionId: string,
    resolution: UserQuestionResolution
  ) => void;
  onRegenerate: (turnId: string) => void;
  onQuoteReply: (turn: ChatTurn) => void;
  onJumpToQuote: (quote: QuotedReplyRef) => void;
  onOpenProviderSettings: () => void;
}

const ConversationTurnList = memo(function ConversationTurnList({
  convId,
  turns,
  scrollPositionsRef,
  stageScrollRef,
  isRestoringScrollRef,
  turnHeightCacheRef,
  recordMeasuredTurnHeights,
  streamActionsRef,
  navHighlight,
  editingTurnId,
  isRunning,
  copiedCodeId,
  copiedTurnId,
  copiedUserId,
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
  onQuoteReply,
  onJumpToQuote,
  onOpenProviderSettings,
}: ConversationTurnListProps) {
  const initialWindowRef = useRef<{ deferredIds: Set<string>; endIdx: number } | null>(null);
  if (initialWindowRef.current === null) {
    const savedScroll = convId ? scrollPositionsRef.current.get(convId) : undefined;
    initialWindowRef.current = computeInitialProgressiveWindow(turns, savedScroll);
  }

  const [deferredIds, setDeferredIds] = useState<Set<string>>(
    () => initialWindowRef.current!.deferredIds
  );
  const deferredIdsRef = useRef(deferredIds);
  deferredIdsRef.current = deferredIds;

  const lateHydratedIdsRef = useRef<Set<string>>(new Set());
  const listRef = useRef<HTMLDivElement | null>(null);
  const pendingAnchorRef = useRef<{ turnId: string; preTop: number } | null>(null);
  const turnsRef = useRef(turns);
  turnsRef.current = turns;

  const lastTodoTurnIndex = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i--) {
      if ((turns[i]?.todoList?.items.length ?? 0) > 0) return i;
    }
    return -1;
  }, [turns]);

  const hydrateIds = useCallback(
    (ids: Iterable<string>): boolean => {
      const curDeferred = deferredIdsRef.current;
      if (curDeferred.size === 0) return false;

      const toHydrate: string[] = [];
      for (const id of ids) {
        if (curDeferred.has(id)) {
          toHydrate.push(id);
        }
      }
      if (toHydrate.length === 0) return false;

      const stageEl = stageScrollRef.current;
      const listEl = listRef.current;
      if (stageEl && listEl && !pendingAnchorRef.current) {
        const scRect = stageEl.getBoundingClientRect();
        const hydrateSet = new Set(toHydrate);
        let hasAboveViewportHydration = false;
        for (const id of toHydrate) {
          const defEl = listEl.querySelector<HTMLElement>(
            `.turn-deferred[data-turn-id="${CSS.escape(id)}"]`
          );
          if (defEl && defEl.getBoundingClientRect().bottom < scRect.top + 80) {
            hasAboveViewportHydration = true;
            break;
          }
        }
        if (hasAboveViewportHydration) {
          const visibleLimit = scRect.top + 48;
          const allTurnEls = listEl.querySelectorAll<HTMLElement>('.turn[data-turn-id]');
          let fallbackAnchor: { turnId: string; preTop: number } | null = null;
          for (const turnEl of allTurnEls) {
            const tid = turnEl.dataset.turnId;
            if (!tid || hydrateSet.has(tid)) continue;
            const rect = turnEl.getBoundingClientRect();
            if (!fallbackAnchor && rect.bottom > scRect.top) {
              fallbackAnchor = { turnId: tid, preTop: rect.top };
            }
            if (rect.bottom > visibleLimit) {
              pendingAnchorRef.current = { turnId: tid, preTop: rect.top };
              break;
            }
          }
          if (!pendingAnchorRef.current && fallbackAnchor) {
            pendingAnchorRef.current = fallbackAnchor;
          }
        }
      }

      for (const id of toHydrate) {
        lateHydratedIdsRef.current.add(id);
      }

      setDeferredIds((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const id of toHydrate) {
          if (next.delete(id)) changed = true;
        }
        return changed ? next : prev;
      });
      return true;
    },
    [stageScrollRef]
  );

  // Compensate scrollTop synchronously before paint when above-viewport turns hydrate
  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    pendingAnchorRef.current = null;
    const stageEl = stageScrollRef.current;
    const listEl = listRef.current;
    if (anchor && stageEl && listEl) {
      const anchorEl = listEl.querySelector<HTMLElement>(
        `.turn[data-turn-id="${CSS.escape(anchor.turnId)}"]`
      );
      if (anchorEl) {
        const delta = anchorEl.getBoundingClientRect().top - anchor.preTop;
        if (Math.abs(delta) > 0.5) {
          isRestoringScrollRef.current = true;
          stageEl.scrollTop += delta;
          requestAnimationFrame(() => {
            isRestoringScrollRef.current = false;
          });
        }
      }
    }
    if (listEl) {
      recordMeasuredTurnHeights(listEl);
    }
  }, [deferredIds, stageScrollRef, isRestoringScrollRef, recordMeasuredTurnHeights]);

  // Expose imperative window-expansion for quick navigation & scroll-to-latest
  useLayoutEffect(() => {
    const handle: StreamActionsHandle = {
      hydrateAroundIndex: (idx: number, radiusBefore = 2, radiusAfter = 4) => {
        const curTurns = turnsRef.current;
        if (curTurns.length === 0) return false;
        const clamped = Math.max(0, Math.min(curTurns.length - 1, idx));
        const from = Math.max(0, clamped - radiusBefore);
        const to = Math.min(curTurns.length - 1, clamped + radiusAfter);
        const ids: string[] = [];
        for (let i = from; i <= to; i++) {
          ids.push(curTurns[i]!.id);
        }
        return hydrateIds(ids);
      },
    };
    streamActionsRef.current = handle;
    return () => {
      if (streamActionsRef.current === handle) {
        streamActionsRef.current = null;
      }
    };
  }, [hydrateIds, streamActionsRef]);

  // Persistent IntersectionObserver hydration for deferred turns (avoid teardown on every batch)
  const ioRef = useRef<IntersectionObserver | null>(null);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const stageEl = stageScrollRef.current;
    if (!stageEl) return;
    const io = new IntersectionObserver(
      (entries) => {
        const intersecting: string[] = [];
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const tid = (entry.target as HTMLElement).dataset.turnId;
            if (tid) {
              intersecting.push(tid);
              io.unobserve(entry.target);
            }
          }
        }
        if (intersecting.length > 0) {
          hydrateIds(intersecting);
        }
      },
      {
        root: stageEl,
        rootMargin: '1200px 0px 1400px 0px',
      }
    );
    ioRef.current = io;
    return () => {
      io.disconnect();
      ioRef.current = null;
    };
  }, [stageScrollRef, hydrateIds]);

  useEffect(() => {
    const io = ioRef.current;
    const listEl = listRef.current;
    if (!io || !listEl || deferredIds.size === 0) return;
    const deferredNodes = listEl.querySelectorAll<HTMLElement>('.turn-deferred[data-turn-id]');
    deferredNodes.forEach((node) => io.observe(node));
  }, [deferredIds.size, turns.length]);

  // Gentle idle lookahead pre-hydration after the 260ms entrance animation finishes
  useEffect(() => {
    const initialDeferred = initialWindowRef.current?.deferredIds;
    if (!initialDeferred || initialDeferred.size === 0) return;

    const startAfterEndIdx = initialWindowRef.current!.endIdx + 1;
    const lookaheadQueue: string[] = [];
    for (
      let i = startAfterEndIdx;
      i < turnsRef.current.length && lookaheadQueue.length < IDLE_LOOKAHEAD_COUNT;
      i++
    ) {
      const id = turnsRef.current[i]!.id;
      if (deferredIdsRef.current.has(id)) {
        lookaheadQueue.push(id);
      }
    }
    if (lookaheadQueue.length === 0) return;

    let cancelled = false;
    let cancelIdle: (() => void) | null = null;
    let cursor = 0;

    const pumpNextBatch = () => {
      if (cancelled) return;
      const batch: string[] = [];
      while (cursor < lookaheadQueue.length && batch.length < IDLE_HYDRATE_BATCH) {
        const id = lookaheadQueue[cursor++]!;
        if (deferredIdsRef.current.has(id)) {
          batch.push(id);
        }
      }
      if (batch.length > 0) {
        hydrateIds(batch);
      }
      if (!cancelled && cursor < lookaheadQueue.length && deferredIdsRef.current.size > 0) {
        cancelIdle = scheduleIdleTask(pumpNextBatch);
      }
    };

    const startTimer = setTimeout(() => {
      if (cancelled) return;
      cancelIdle = scheduleIdleTask(pumpNextBatch);
    }, 340);

    return () => {
      cancelled = true;
      clearTimeout(startTimer);
      if (cancelIdle) cancelIdle();
    };
  }, [hydrateIds]);

  return (
    <div ref={listRef} className="reading-container stage-slide-in" id="chatStream">
      {turns.map((turn, idx) => {
        if (deferredIds.has(turn.id) && !isTurnProtectedFromDefer(turn)) {
          const estHeight = turnHeightCacheRef.current.get(turn.id) ?? DEFAULT_DEFERRED_HEIGHT;
          return (
            <div
              key={turn.clientKey ?? turn.id}
              className="turn turn-deferred"
              data-turn-id={turn.id}
              style={{ minHeight: estHeight }}
              aria-hidden="true"
            >
              <div className="turn-deferred-bubble" />
              <div className="turn-deferred-line" />
              <div className="turn-deferred-line short" />
            </div>
          );
        }
        return (
          <TurnRow
            key={turn.clientKey ?? turn.id}
            turn={turn}
            subsequentTurnsCount={Math.max(0, turns.length - 1 - idx)}
            isSupersededTodo={Boolean(
              turn.todoList && turn.todoList.items.length > 0 && lastTodoTurnIndex > idx
            )}
            lateHydrated={lateHydratedIdsRef.current.has(turn.id)}
            isNavTarget={navHighlight?.turnId === turn.id && navHighlight.scope === 'turn'}
            isAssistantNavTarget={navHighlight?.turnId === turn.id && navHighlight.scope === 'assistant'}
            isEditing={editingTurnId === turn.id}
            priorTurns={editingTurnId === turn.id ? turns.slice(0, idx) : EMPTY_PRIOR_TURNS}
            isRunning={isRunning}
            copiedCode={copiedCodeId === turn.id}
            copiedTurn={copiedTurnId === turn.id}
            copiedUser={copiedUserId === turn.id}
            editingInitialText={editingTurnId === turn.id ? editingInitialText : ''}
            editingHasText={editingTurnId === turn.id ? editingHasText : false}
            editTextareaRef={editTextareaRef}
            editComposingRef={editComposingRef}
            onEditHasTextChange={onEditHasTextChange}
            onSyncEditTextareaHeight={onSyncEditTextareaHeight}
            onStartEdit={onStartEdit}
            onCancelEdit={onCancelEdit}
            onSubmitEdit={onSubmitEdit}
            onCopyText={onCopyText}
            onPreviewAttachment={onPreviewAttachment}
            onToggleTrace={onToggleTrace}
            onOpenArtifact={onOpenArtifact}
            onRequestOpenExternalLink={onRequestOpenExternalLink}
            onResolveApproval={onResolveApproval}
            onResolveQuestion={onResolveQuestion}
            onRegenerate={onRegenerate}
            onQuoteReply={onQuoteReply}
            onJumpToQuote={onJumpToQuote}
            onOpenProviderSettings={onOpenProviderSettings}
          />
        );
      })}
    </div>
  );
});

export function ConversationStage() {
  const activeConvId = useAppStore((s) => s.activeConvId);
  const loadingConvId = useAppStore((s) => s.loadingConvId);
  const runningId = useAppStore((s) => s.runningId);
  const loadedTurns = useAppStore((s) =>
    s.activeConvId ? s.turnsByConv[s.activeConvId] : undefined
  );
  const agentMode = useAppStore((s) => s.settings.activeAgentMode);
  const setAgentMode = useAppStore((s) => s.setAgentMode);
  const setDraft = useAppStore((s) => s.setDraft);
  const openArtifact = useAppStore((s) => s.openArtifact);
  const openSettings = useAppStore((s) => s.openSettings);
  const resolveTurnApproval = useAppStore((s) => s.resolveTurnApproval);
  const resolveTurnQuestion = useAppStore((s) => s.resolveTurnQuestion);
  const toggleTurnTrace = useAppStore((s) => s.toggleTurnTrace);
  const regenerateTurn = useAppStore((s) => s.regenerateTurn);
  const editTurnPrompt = useAppStore((s) => s.editTurnPrompt);
  const beginEditingTurn = useAppStore((s) => s.beginEditingTurn);
  const cancelEditingTurn = useAppStore((s) => s.cancelEditingTurn);
  const setQuotedReply = useAppStore((s) => s.setQuotedReply);
  const pendingEditTurnId = useAppStore((s) => s.pendingEditTurnId);
  const requestEditTurn = useAppStore((s) => s.requestEditTurn);
  const requestOpenExternalLink = useAppStore((s) => s.requestOpenExternalLink);
  const conversationFindOpen = useAppStore((s) => s.conversationFindOpen);
  const conversationFindFocusTick = useAppStore((s) => s.conversationFindFocusTick);
  const setConversationFindOpen = useAppStore((s) => s.setConversationFindOpen);
  const showToast = useAppStore((s) => s.showToast);

  const stageScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollPositionsRef = useRef<Map<string, SavedConvScroll>>(new Map());
  const turnHeightCacheRef = useRef<Map<string, number>>(new Map());
  const streamActionsRef = useRef<StreamActionsHandle | null>(null);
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
    proseCount: number;
    lastProseId: string | null;
  }>({
    convId: null,
    count: 0,
    lastId: null,
    lastStatus: null,
    wasWorking: false,
    lastHasProse: false,
    proseCount: 0,
    lastProseId: null,
  });
  const userPausedTraceFollowRef = useRef(false);
  const proseAnchorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const navHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const quoteHighlightCleanupRef = useRef<(() => void) | null>(null);
  const cancelProgrammaticScrollRef = useRef<(() => void) | null>(null);
  const copyTimerRefs = useRef<{
    code: ReturnType<typeof setTimeout> | null;
    turn: ReturnType<typeof setTimeout> | null;
    user: ReturnType<typeof setTimeout> | null;
  }>({ code: null, turn: null, user: null });
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [navHighlight, setNavHighlight] = useState<{ turnId: string; scope: 'turn' | 'assistant' } | null>(null);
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
  const lastTurnProseBlocks = (lastTurn?.blocks ?? []).filter((b) => b.kind === 'prose');
  const lastProseCount = lastTurnProseBlocks.length;
  const lastProseBlockId =
    lastProseCount > 0 ? lastTurnProseBlocks[lastProseCount - 1]!.id : null;
  const lastHasProse = Boolean(
    lastTurn &&
      (lastProseCount > 0 ||
        (lastTurn.streamChunks && lastTurn.streamChunks.length > 0) ||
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
  const isWorkingPhaseRef = useRef(isWorkingPhase);
  isWorkingPhaseRef.current = isWorkingPhase;

  const getViewportBounds = useCallback((el: HTMLElement) => {
    const topbarH =
      parseInt(getComputedStyle(document.documentElement).getPropertyValue('--topbar-height'), 10) || 44;
    const isSticky = document.body.classList.contains('sticky-prompt-mode');
    const topOffset = isSticky ? topbarH + 4 : topbarH + 28;
    const scRect = el.getBoundingClientRect();
    const dockEl = document.getElementById('composerIsland') ?? document.getElementById('composerDock');
    const dockTop = dockEl ? dockEl.getBoundingClientRect().top : scRect.bottom - 190;
    const safeBottom = Math.min(scRect.bottom - 24, dockTop - 22);
    return { scRect, topOffset, safeBottom };
  }, []);

  const getWorkingTailBottom = useCallback((el: HTMLElement): { workingBottom: number; safeBottom: number } | null => {
    const lastTurnEl = el.querySelector<HTMLElement>('.turn:last-child');
    if (!lastTurnEl) return null;
    const runningTraces = lastTurnEl.querySelectorAll<HTMLElement>('.trace-block.is-running');
    const activeTrace = runningTraces.length > 0 ? runningTraces[runningTraces.length - 1]! : null;
    const todoCards = lastTurnEl.querySelectorAll<HTMLElement>('.todo-card');
    const lastTodo = todoCards.length > 0 ? todoCards[todoCards.length - 1]! : null;
    const approvalStacks = lastTurnEl.querySelectorAll<HTMLElement>('.approval-stack');
    const lastApproval = approvalStacks.length > 0 ? approvalStacks[approvalStacks.length - 1]! : null;
    const questionStacks = lastTurnEl.querySelectorAll<HTMLElement>('.question-stack');
    const lastQuestion = questionStacks.length > 0 ? questionStacks[questionStacks.length - 1]! : null;

    let traceEl = activeTrace;
    if (!traceEl && !lastTodo && !lastApproval && !lastQuestion) {
      const allTraces = lastTurnEl.querySelectorAll<HTMLElement>('.trace-block');
      traceEl = allTraces.length > 0 ? allTraces[allTraces.length - 1]! : null;
    }

    if (!traceEl && !lastTodo && !lastApproval && !lastQuestion) return null;

    const workingBottom = Math.max(
      traceEl ? traceEl.getBoundingClientRect().bottom : -Infinity,
      lastTodo ? lastTodo.getBoundingClientRect().bottom : -Infinity,
      lastApproval ? lastApproval.getBoundingClientRect().bottom : -Infinity,
      lastQuestion ? lastQuestion.getBoundingClientRect().bottom : -Infinity
    );
    const { safeBottom } = getViewportBounds(el);
    return { workingBottom, safeBottom };
  }, [getViewportBounds]);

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

  const recordMeasuredTurnHeights = useCallback((container: HTMLElement) => {
    const cache = turnHeightCacheRef.current;
    const turnNodes = container.querySelectorAll<HTMLElement>(
      '.turn[data-turn-id]:not(.turn-deferred)'
    );
    for (const node of turnNodes) {
      const id = node.dataset.turnId;
      if (!id) continue;
      const h = node.offsetHeight;
      if (h > 0) {
        if (cache.has(id)) cache.delete(id);
        cache.set(id, h);
      }
    }
    while (cache.size > 600) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }, []);

  const captureVisibleScrollAnchor = useCallback((el: HTMLElement): SavedConvScroll => {
    const scRect = el.getBoundingClientRect();
    const topbarH =
      parseInt(getComputedStyle(document.documentElement).getPropertyValue('--topbar-height'), 10) || 44;
    const isSticky = document.body.classList.contains('sticky-prompt-mode');
    const topOffset = isSticky ? topbarH + 4 : topbarH + 28;
    const visibleLine = scRect.top + topOffset;

    let anchorTurnId: string | null = null;
    let anchorOffset = 0;
    const turnEls = el.querySelectorAll<HTMLElement>('.turn[data-turn-id]');
    for (const turnEl of turnEls) {
      const rect = turnEl.getBoundingClientRect();
      if (rect.bottom > visibleLine) {
        anchorTurnId = turnEl.dataset.turnId ?? null;
        anchorOffset = rect.top - scRect.top;
        break;
      }
    }
    if (!anchorTurnId && turnEls.length > 0) {
      const last = turnEls[turnEls.length - 1]!;
      anchorTurnId = last.dataset.turnId ?? null;
      anchorOffset = last.getBoundingClientRect().top - scRect.top;
    }
    return {
      scrollTop: el.scrollTop,
      anchorTurnId,
      anchorOffset,
    };
  }, []);

  // Synchronously restore per-conversation scroll position before paint whenever
  // switching conversations or finishing an async conversation load, while gating
  // scroll recording so browser clamping during DOM swaps never pollutes saved positions.
  useLayoutEffect(() => {
    const prevConvId = activeConvIdRef.current;
    activeConvIdRef.current = activeConvId;

    if (prevConvId !== activeConvId) {
      cancelProgrammaticScrollRef.current?.();
      if (proseAnchorTimerRef.current) {
        clearTimeout(proseAnchorTimerRef.current);
        proseAnchorTimerRef.current = null;
      }
      userPausedTraceFollowRef.current = false;
    }

    const el = stageScrollRef.current;
    if (!el) return;

    cancelProgrammaticScrollRef.current?.();
    isRestoringScrollRef.current = true;
    if (!activeConvId || isLoadingConv || isEmpty) {
      restoredConvIdRef.current = null;
      el.scrollTop = 0;
    } else {
      const saved = scrollPositionsRef.current.get(activeConvId);
      if (saved) {
        let restoredByAnchor = false;
        if (saved.anchorTurnId) {
          const anchorEl = el.querySelector<HTMLElement>(
            `.turn[data-turn-id="${CSS.escape(saved.anchorTurnId)}"]`
          );
          if (anchorEl) {
            const scRect = el.getBoundingClientRect();
            const anchorRect = anchorEl.getBoundingClientRect();
            el.scrollTop = Math.max(
              0,
              el.scrollTop + (anchorRect.top - scRect.top) - saved.anchorOffset
            );
            restoredByAnchor = true;
          }
        }
        if (!restoredByAnchor) {
          el.scrollTop = saved.scrollTop;
        }
      } else {
        el.scrollTop = 0;
      }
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
    let scrollRafId = 0;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    const saveScrollPos = (convId: string, pos: SavedConvScroll) => {
      const map = scrollPositionsRef.current;
      if (map.has(convId)) map.delete(convId);
      map.set(convId, pos);
      if (map.size > 100) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
    };
    const flushSettledMeasurements = () => {
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      const convId = activeConvIdRef.current;
      if (convId && restoredConvIdRef.current === convId && !isRestoringScrollRef.current) {
        saveScrollPos(convId, captureVisibleScrollAnchor(el));
        recordMeasuredTurnHeights(el);
      }
    };
    const onScroll = () => {
      if (!scrollRafId) {
        scrollRafId = requestAnimationFrame(() => {
          scrollRafId = 0;
          const convId = activeConvIdRef.current;
          if (convId && restoredConvIdRef.current === convId && !isRestoringScrollRef.current) {
            saveScrollPos(convId, {
              scrollTop: el.scrollTop,
              anchorTurnId: null,
              anchorOffset: 0,
            });
          }
          updateScrollDownCue();
        });
      }
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(flushSettledMeasurements, 160);
    };
    const onPointerDown = () => {
      isRestoringScrollRef.current = false;
    };
    const onWheel = (e: WheelEvent) => {
      isRestoringScrollRef.current = false;
      if (!isWorkingPhaseRef.current) return;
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
    el.addEventListener('scrollend', flushSettledMeasurements, { passive: true });
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('pointerdown', onPointerDown, { passive: true });
    updateScrollDownCue();
    return () => {
      if (scrollRafId) cancelAnimationFrame(scrollRafId);
      if (settleTimer) clearTimeout(settleTimer);
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('scrollend', flushSettledMeasurements);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('pointerdown', onPointerDown);
    };
  }, [
    updateScrollDownCue,
    getWorkingTailBottom,
    captureVisibleScrollAnchor,
    recordMeasuredTurnHeights,
    turns.length,
    activeConvId,
  ]);

  useEffect(() => {
    return () => {
      cancelProgrammaticScrollRef.current?.();
      quoteHighlightCleanupRef.current?.();
      quoteHighlightCleanupRef.current = null;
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
    if (behavior === 'smooth') {
      const dist = targetTop - el.scrollTop;
      const jumpThreshold = Math.max(1200, el.clientHeight * 3.5);
      if (Math.abs(dist) > jumpThreshold) {
        // Pre-position within ~1.4 viewports so long-distance jumps glide smoothly without dragging across dozens of screens
        const lead = Math.sign(dist) * Math.round(el.clientHeight * 1.4);
        el.scrollTop = Math.max(0, targetTop - lead);
      }
    }
    el.scrollTo({ top: targetTop, behavior });
  }, []);

  const anchorToProseTop = useCallback(
    (el: HTMLElement) => {
      const lastTurnEl = el.querySelector<HTMLElement>('.turn:last-child');
      if (!lastTurnEl) return;
      const proseSegments = lastTurnEl.querySelectorAll<HTMLElement>('.agent-prose');
      if (proseSegments.length > 1) {
        const newestProse = proseSegments[proseSegments.length - 1]!;
        const { scRect, topOffset, safeBottom } = getViewportBounds(el);
        const proseRect = newestProse.getBoundingClientRect();
        if (proseRect.top < scRect.top + topOffset || proseRect.top > safeBottom - 120) {
          scrollElementToTop(newestProse, 'smooth');
        }
        return;
      }
      const proseEl = proseSegments[0];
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
    [getViewportBounds, scrollElementToTop]
  );

  // Scroll discipline:
  // 1) Anchor to the top of `.turn:last-child` ONCE when sending a new message OR clicking Regenerate.
  // 2) During thinking / tool-calling / approval (`isWorkingPhase`), continuously follow the bottom of
  //    the working content right above the composer island via ResizeObserver unless user scrolls up.
  // 3) The moment working finishes and prose begins (trace collapses), smoothly glide to the
  //    newest prose segment without hijacking scroll while prose tokens stream in.
  useEffect(() => {
    const prev = prevTurnStateRef.current;
    const next = {
      convId: activeConvId,
      count: turns.length,
      lastId: lastTurn?.id ?? null,
      lastStatus: lastTurn?.status ?? null,
      wasWorking: isWorkingPhase,
      lastHasProse,
      proseCount: lastProseCount,
      lastProseId: lastProseBlockId,
    };
    prevTurnStateRef.current = next;

    const el = stageScrollRef.current;
    if (!el || !lastTurn) return;

    const sameConv = prev.convId === activeConvId;
    const hasSavedScroll = Boolean(activeConvId && scrollPositionsRef.current.has(activeConvId));
    const startedNewOrRegeneratedTurn =
      lastTurn.status === 'streaming' &&
      ((!sameConv && !hasSavedScroll) || prev.lastStatus !== 'streaming' || turns.length !== prev.count);

    const proseSegAdded =
      lastProseCount > prev.proseCount ||
      (lastProseBlockId !== null && lastProseBlockId !== prev.lastProseId);

    const transitionedToFinalProse =
      sameConv &&
      prev.lastId === lastTurn.id &&
      lastHasProse &&
      !isWorkingPhase &&
      (prev.wasWorking || !prev.lastHasProse || proseSegAdded);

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
        if (lastProseCount > 1) {
          proseAnchorTimerRef.current = setTimeout(() => {
            proseAnchorTimerRef.current = null;
            if (!userPausedTraceFollowRef.current) {
              anchorToProseTop(el);
            }
            updateScrollDownCue();
          }, 260);
        } else if (turnRect.top <= scRect.bottom + 160) {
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
    lastProseCount,
    lastProseBlockId,
    scrollElementToTop,
    anchorToProseTop,
    updateScrollDownCue,
  ]);

  // Continuous ResizeObserver-driven auto-follow during thinking / tool-calling / approval
  const traceCount = lastTurn?.traceSteps?.length ?? 0;
  const blockCount = lastTurn?.blocks?.length ?? 0;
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
    lastTurnEl.querySelectorAll<HTMLElement>('.trace-timeline').forEach((n) => ro.observe(n));
    lastTurnEl.querySelectorAll<HTMLElement>('.todo-card').forEach((n) => ro.observe(n));
    lastTurnEl.querySelectorAll<HTMLElement>('.approval-stack').forEach((n) => ro.observe(n));

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [
    isWorkingPhase,
    traceCount,
    blockCount,
    todoSig,
    approvalSig,
    followWorkingTail,
    updateScrollDownCue,
  ]);

  const cancelProgrammaticScroll = useCallback(() => {
    const cancel = cancelProgrammaticScrollRef.current;
    if (cancel) {
      cancel();
      if (cancelProgrammaticScrollRef.current === cancel) {
        cancelProgrammaticScrollRef.current = null;
      }
    }
  }, []);

  const startProgrammaticScroll = useCallback(
    (
      job:
        | { kind: 'bottom' }
        | { kind: 'turn'; turnId: string }
        | {
            kind: 'quote';
            turnId: string;
            excerpt: string;
            onMatched: (rects: SelectionRect[]) => void;
            onFallback: () => void;
          }
    ) => {
      cancelProgrammaticScroll();
      const el = stageScrollRef.current;
      if (!el) return;

      let rafId = 0;
      let lastTime = 0;
      let prePositioned = false;
      let settledFrames = 0;
      let quoteResolved = false;
      let quoteAnchorOffsetFromTurnTop: number | null = null;
      const startedAt = performance.now();
      const prefersReduced =
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

      const onUserInteract = () => {
        cleanup();
      };

      const cleanup = () => {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        el.removeEventListener('wheel', onUserInteract, true);
        el.removeEventListener('pointerdown', onUserInteract, true);
        el.removeEventListener('touchstart', onUserInteract, true);
        if (cancelProgrammaticScrollRef.current === cleanup) {
          cancelProgrammaticScrollRef.current = null;
        }
      };

      cancelProgrammaticScrollRef.current = cleanup;
      el.addEventListener('wheel', onUserInteract, { passive: true, capture: true });
      el.addEventListener('pointerdown', onUserInteract, { passive: true, capture: true });
      el.addEventListener('touchstart', onUserInteract, { passive: true, capture: true });

      const tick = (now: number) => {
        const targetEl =
          job.kind === 'turn' || job.kind === 'quote'
            ? el.querySelector<HTMLElement>(`.turn[data-turn-id="${CSS.escape(job.turnId)}"]`)
            : el.querySelector<HTMLElement>('.turn:last-child');
        if (!targetEl) {
          cleanup();
          return;
        }

        if (targetEl.classList.contains('turn-deferred') && now - startedAt < 2500) {
          rafId = requestAnimationFrame(tick);
          return;
        }

        const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
        let desiredTop = maxScroll;
        if (job.kind === 'quote') {
          const scRect = el.getBoundingClientRect();
          const targetRect = targetEl.getBoundingClientRect();
          const turnScrollTop = el.scrollTop + (targetRect.top - scRect.top);
          if (!quoteResolved) {
            quoteResolved = true;
            const matchedRects = findQuoteHighlightRectsInTurn(targetEl, el, job.excerpt);
            if (matchedRects && matchedRects.length > 0) {
              quoteAnchorOffsetFromTurnTop = Math.max(0, matchedRects[0]!.top - turnScrollTop);
              job.onMatched(matchedRects);
            } else {
              job.onFallback();
            }
          }
          const topbarH =
            parseInt(
              getComputedStyle(document.documentElement).getPropertyValue('--topbar-height'),
              10
            ) || 44;
          const isSticky = document.body.classList.contains('sticky-prompt-mode');
          if (quoteAnchorOffsetFromTurnTop !== null) {
            const comfortOffset = Math.max(topbarH + 36, Math.round(el.clientHeight * 0.32));
            desiredTop = Math.max(
              0,
              Math.min(maxScroll, turnScrollTop + quoteAnchorOffsetFromTurnTop - comfortOffset)
            );
          } else {
            const topOffset = isSticky ? topbarH + 4 : topbarH + 28;
            desiredTop = Math.max(0, Math.min(maxScroll, turnScrollTop - topOffset));
          }
        } else if (job.kind === 'turn') {
          const topbarH =
            parseInt(
              getComputedStyle(document.documentElement).getPropertyValue('--topbar-height'),
              10
            ) || 44;
          const isSticky = document.body.classList.contains('sticky-prompt-mode');
          const topOffset = isSticky ? topbarH + 4 : topbarH + 28;
          const scRect = el.getBoundingClientRect();
          const targetRect = targetEl.getBoundingClientRect();
          desiredTop = Math.max(
            0,
            Math.min(maxScroll, el.scrollTop + (targetRect.top - scRect.top) - topOffset)
          );
        }

        if (prefersReduced) {
          el.scrollTop = desiredTop;
          if (Math.abs(desiredTop - el.scrollTop) <= 1.5) {
            settledFrames += 1;
          } else {
            settledFrames = 0;
          }
          if (settledFrames >= 3 || now - startedAt >= 2500) {
            cleanup();
            updateScrollDownCue();
            return;
          }
          rafId = requestAnimationFrame(tick);
          return;
        }

        if (!prePositioned) {
          prePositioned = true;
          el.scrollTop = el.scrollTop;
          const dist = desiredTop - el.scrollTop;
          const jumpThreshold = Math.max(1200, el.clientHeight * 3.5);
          if (Math.abs(dist) > jumpThreshold) {
            const lead = Math.sign(dist) * Math.round(el.clientHeight * 1.15);
            el.scrollTop = Math.max(0, Math.min(maxScroll, desiredTop - lead));
            lastTime = 0;
            rafId = requestAnimationFrame(tick);
            return;
          }
        }

        const rawDt = lastTime === 0 ? getEstimatedFrameDt() : (now - lastTime) / 1000;
        if (lastTime !== 0) {
          recordObservedFrameDt(rawDt);
        }
        const dt = Math.max(0, Math.min(rawDt, 0.05));
        lastTime = now;
        const remaining = desiredTop - el.scrollTop;

        if (Math.abs(remaining) <= 1.5) {
          el.scrollTop = desiredTop;
          settledFrames += 1;
          if (settledFrames >= 4 || now - startedAt >= 2500) {
            cleanup();
            updateScrollDownCue();
            return;
          }
        } else if (now - startedAt >= 2500) {
          el.scrollTop = desiredTop;
          cleanup();
          updateScrollDownCue();
          return;
        } else {
          settledFrames = 0;
          const alpha = 1 - Math.exp(-12 * dt);
          const rawStep = remaining * alpha;
          const step =
            Math.abs(rawStep) < 1
              ? Math.sign(remaining) * Math.min(Math.abs(remaining), 1)
              : rawStep;
          el.scrollTop = Math.max(0, Math.min(maxScroll, el.scrollTop + step));
        }

        rafId = requestAnimationFrame(tick);
      };

      rafId = requestAnimationFrame(tick);
    },
    [cancelProgrammaticScroll, updateScrollDownCue]
  );

  const scrollToLatest = useCallback(() => {
    const el = stageScrollRef.current;
    if (!el) return;
    userPausedTraceFollowRef.current = false;
    if (turns.length > 0) {
      streamActionsRef.current?.hydrateAroundIndex(turns.length - 1, 5, 0);
    }
    startProgrammaticScroll({ kind: 'bottom' });
  }, [startProgrammaticScroll, turns.length]);

  const turnsRefForJump = useRef(turns);
  turnsRefForJump.current = turns;

  const handleCloseFindBar = useCallback(() => {
    setConversationFindOpen(false);
  }, [setConversationFindOpen]);

  const flashNavHighlight = useCallback((turnId: string, scope: 'turn' | 'assistant') => {
    if (navHighlightTimerRef.current) clearTimeout(navHighlightTimerRef.current);
    setNavHighlight({ turnId, scope });
    navHighlightTimerRef.current = setTimeout(() => {
      navHighlightTimerRef.current = null;
      setNavHighlight((cur) => (cur?.turnId === turnId && cur.scope === scope ? null : cur));
    }, scope === 'assistant' ? 1100 : 900);
  }, []);

  const handleJumpToTurn = useCallback(
    (turnId: string) => {
      const el = stageScrollRef.current;
      if (!el) return;
      const targetIdx = turnsRefForJump.current.findIndex((t) => t.id === turnId);
      if (targetIdx === -1) {
        showToast('原消息已不在当前对话中');
        return;
      }
      quoteHighlightCleanupRef.current?.();
      quoteHighlightCleanupRef.current = null;
      userPausedTraceFollowRef.current = true;
      streamActionsRef.current?.hydrateAroundIndex(targetIdx, 3, 4);
      startProgrammaticScroll({ kind: 'turn', turnId });
      flashNavHighlight(turnId, 'turn');
    },
    [startProgrammaticScroll, flashNavHighlight, showToast]
  );

  const handleJumpToQuote = useCallback(
    (quote: QuotedReplyRef) => {
      const el = stageScrollRef.current;
      if (!el) return;
      const targetIdx = turnsRefForJump.current.findIndex((t) => t.id === quote.turnId);
      if (targetIdx === -1) {
        showToast('原消息已不在当前对话中');
        return;
      }
      quoteHighlightCleanupRef.current?.();
      quoteHighlightCleanupRef.current = null;
      if (navHighlightTimerRef.current) {
        clearTimeout(navHighlightTimerRef.current);
        navHighlightTimerRef.current = null;
      }
      setNavHighlight(null);
      userPausedTraceFollowRef.current = true;
      streamActionsRef.current?.hydrateAroundIndex(targetIdx, 3, 4);

      if (quote.isPartialSelection && quote.excerpt.trim()) {
        startProgrammaticScroll({
          kind: 'quote',
          turnId: quote.turnId,
          excerpt: quote.excerpt,
          onMatched: (rects) => {
            quoteHighlightCleanupRef.current?.();
            quoteHighlightCleanupRef.current = showQuoteHighlightOverlay(el, rects);
          },
          onFallback: () => {
            flashNavHighlight(quote.turnId, 'assistant');
          },
        });
      } else {
        startProgrammaticScroll({ kind: 'turn', turnId: quote.turnId });
        flashNavHighlight(quote.turnId, 'assistant');
      }
    },
    [startProgrammaticScroll, flashNavHighlight, showToast]
  );

  const copyText = useCallback(async (
    text: string,
    mode: { kind: 'code'; id: string } | { kind: 'turn'; id: string } | { kind: 'user'; id: string }
  ) => {
    try {
      await writeTextToClipboard(text);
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

  const startEditTurn = useCallback(
    (turn: ChatTurn) => {
      if (runningId || !activeConvId) return;
      editComposingRef.current = false;
      beginEditingTurn(activeConvId, turn);
      setEditingInitialText(turn.userText);
      setEditingHasText(Boolean(turn.userText.trim()));
      setEditingTurnId(turn.id);
    },
    [runningId, activeConvId, beginEditingTurn]
  );

  const cancelEditTurn = useCallback(() => {
    editComposingRef.current = false;
    cancelEditingTurn();
    setEditingTurnId(null);
  }, [cancelEditingTurn]);

  const handleEnsureTurnHydrated = useCallback(
    (turnIdx: number) => streamActionsRef.current?.hydrateAroundIndex(turnIdx, 1, 2) ?? false,
    []
  );

  const handleFindHighlightTurn = useCallback(
    (turnId: string) => {
      flashNavHighlight(turnId, 'turn');
    },
    [flashNavHighlight]
  );

  const submitEditTurn = useCallback(async () => {
    if (!activeConvId || !editingTurnId || runningId) return;
    const nextText = (editTextareaRef.current?.value ?? editingInitialText).trim();
    const { editingAttachments, editingQuotedReply } = useAppStore.getState();
    if (!nextText && editingAttachments.length === 0) return;
    const targetId = editingTurnId;
    editComposingRef.current = false;
    setEditingTurnId(null);
    await editTurnPrompt(activeConvId, targetId, nextText, {
      attachments: editingAttachments,
      quotedReply: editingQuotedReply,
    });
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
    (turnId: string, blockId?: string) => {
      if (activeConvId) {
        toggleTurnTrace(activeConvId, turnId, blockId);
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

  const handleQuoteReply = useCallback(
    (turn: ChatTurn) => {
      const prose = formatTurnProseForCopy(turn);
      const excerpt = buildQuoteExcerpt(prose, 600);
      if (!excerpt) {
        showToast('该条回答暂无可引用的文本内容');
        return;
      }
      setQuotedReply({
        turnId: turn.id,
        role: 'assistant',
        excerpt,
        isPartialSelection: false,
      });
    },
    [setQuotedReply, showToast]
  );

  useEffect(() => {
    if (!pendingEditTurnId) return;
    const target = turnsRefForJump.current.find((t) => t.id === pendingEditTurnId);
    requestEditTurn(null);
    if (target) {
      startEditTurn(target);
    }
  }, [pendingEditTurnId, requestEditTurn, startEditTurn]);

  const handleOpenProviderSettings = useCallback(() => {
    openSettings('providers');
  }, [openSettings]);

  const handleEditHasTextChange = useCallback((hasText: boolean) => {
    setEditingHasText(hasText);
  }, []);

  useEffect(() => {
    setEditingTurnId(null);
    setPreviewAttachment(null);
    quoteHighlightCleanupRef.current?.();
    quoteHighlightCleanupRef.current = null;
    setNavHighlight(null);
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
          <ConversationLoadingSkeleton />
        ) : (
          <ConversationTurnList
            key={activeConvId ?? 'active'}
            convId={activeConvId}
            turns={turns}
            scrollPositionsRef={scrollPositionsRef}
            stageScrollRef={stageScrollRef}
            isRestoringScrollRef={isRestoringScrollRef}
            turnHeightCacheRef={turnHeightCacheRef}
            recordMeasuredTurnHeights={recordMeasuredTurnHeights}
            streamActionsRef={streamActionsRef}
            navHighlight={navHighlight}
            editingTurnId={editingTurnId}
            isRunning={Boolean(runningId)}
            copiedCodeId={copiedCodeId}
            copiedTurnId={copiedTurnId}
            copiedUserId={copiedUserId}
            editingInitialText={editingInitialText}
            editingHasText={editingHasText}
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
            onQuoteReply={handleQuoteReply}
            onJumpToQuote={handleJumpToQuote}
            onOpenProviderSettings={handleOpenProviderSettings}
          />
        )}
      </div>

      {!isEmpty && !isLoadingConv && (
        <ConversationFindBar
          open={conversationFindOpen}
          focusTick={conversationFindFocusTick}
          turns={turns}
          stageScrollRef={stageScrollRef}
          onClose={handleCloseFindBar}
          onEnsureTurnHydrated={handleEnsureTurnHydrated}
          onHighlightTurn={handleFindHighlightTurn}
        />
      )}

      {!isEmpty && !isLoadingConv && (
        <TurnReplyScrollIndex turns={turns} scrollContainerRef={stageScrollRef} />
      )}

      {!isEmpty && !isLoadingConv && (
        <ConversationQuickNav
          turns={turns}
          scrollContainerRef={stageScrollRef}
          onSelectTurn={handleJumpToTurn}
        />
      )}

      {!isEmpty && (
        <ComposerIsland
          showScrollDown={showScrollDown}
          onScrollToLatest={scrollToLatest}
          onJumpToQuote={handleJumpToQuote}
        />
      )}

      <AttachmentPreviewModal attachment={previewAttachment} onClose={handleClosePreview} />
    </div>
  );
}

function isProviderAuthError(msg?: string): boolean {
  return Boolean(msg && /API Key|密钥|认证失败|401|未配置|Unauthorized|invalid_api_key/i.test(msg));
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

const EMPTY_PRIOR_TURNS: readonly ChatTurn[] = [];

function getEditExtBadgeClass(ext: string): string {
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

interface UserMessageEditCardProps {
  turnId: string;
  priorTurns: readonly ChatTurn[];
  subsequentTurnsCount: number;
  isRunning: boolean;
  editingInitialText: string;
  editingHasText: boolean;
  editTextareaRef: RefObject<HTMLTextAreaElement | null>;
  editComposingRef: MutableRefObject<boolean>;
  onEditHasTextChange: (hasText: boolean) => void;
  onSyncEditTextareaHeight: (growOnly?: boolean) => void;
  onCancelEdit: () => void;
  onSubmitEdit: () => Promise<void>;
  onPreviewAttachment: (att: AttachmentItem) => void;
  onJumpToQuote: (quote: QuotedReplyRef) => void;
}

const UserMessageEditCard = memo(function UserMessageEditCard({
  turnId,
  priorTurns,
  subsequentTurnsCount,
  isRunning,
  editingInitialText,
  editingHasText,
  editTextareaRef,
  editComposingRef,
  onEditHasTextChange,
  onSyncEditTextareaHeight,
  onCancelEdit,
  onSubmitEdit,
  onPreviewAttachment,
  onJumpToQuote,
}: UserMessageEditCardProps) {
  const editingAttachments = useAppStore((s) => s.editingAttachments);
  const editingQuotedReply = useAppStore((s) => s.editingQuotedReply);
  const editingFocusNonce = useAppStore((s) => s.editingFocusNonce);
  const setEditingQuotedReply = useAppStore((s) => s.setEditingQuotedReply);
  const removeEditAttachment = useAppStore((s) => s.removeEditAttachment);
  const ingestEditAttachmentFiles = useAppStore((s) => s.ingestEditAttachmentFiles);
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const projects = useAppStore((s) => s.projects);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const quotePickerRef = useRef<HTMLDivElement | null>(null);
  const suggestItemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [quotePickerOpen, setQuotePickerOpen] = useState(false);
  const [mentionTrigger, setMentionTrigger] = useState<{
    query: string;
    tokenStart: number;
    caretPos: number;
  } | null>(null);
  const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
  const [suggestIdx, setSuggestIdx] = useState(0);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const canMentionWorkspace = Boolean(activeProject?.rootPath && window.quietAgent?.listWorkspaceFiles);

  const priorAssistantTurns = useMemo(() => {
    const out: Array<{ turnNumber: number; turnId: string; excerpt: string }> = [];
    for (let i = priorTurns.length - 1; i >= 0; i--) {
      const t = priorTurns[i]!;
      if (t.status === 'streaming') continue;
      const prose = formatTurnProseForCopy(t);
      const excerpt = buildQuoteExcerpt(prose, 240);
      if (excerpt) {
        out.push({ turnNumber: i + 1, turnId: t.id, excerpt });
      }
    }
    return out;
  }, [priorTurns]);

  useEffect(() => {
    if (editingFocusNonce === 0) return;
    const rafId = requestAnimationFrame(() => {
      const ta = editTextareaRef.current;
      if (!ta || document.activeElement === ta) return;
      ta.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(rafId);
  }, [editingFocusNonce, editTextareaRef]);

  useEffect(() => {
    if (!quotePickerOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (quotePickerRef.current && !quotePickerRef.current.contains(e.target as Node)) {
        setQuotePickerOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [quotePickerOpen]);

  useEffect(() => {
    if (!mentionTrigger || !canMentionWorkspace) {
      setWorkspaceFiles([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void window.quietAgent
        ?.listWorkspaceFiles?.(activeProjectId, mentionTrigger.query)
        .then((files) => {
          if (!cancelled) {
            setWorkspaceFiles(files);
            setSuggestIdx(0);
          }
        })
        .catch(() => {
          if (!cancelled) setWorkspaceFiles([]);
        });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mentionTrigger, canMentionWorkspace, activeProjectId]);

  const showSuggestPopover = Boolean(mentionTrigger && workspaceFiles.length > 0);

  useEffect(() => {
    if (!showSuggestPopover) return;
    suggestItemRefs.current[suggestIdx]?.scrollIntoView({ block: 'nearest' });
  }, [suggestIdx, showSuggestPopover]);

  const updateMentionFromTextarea = (ta: HTMLTextAreaElement) => {
    if (!canMentionWorkspace) {
      if (mentionTrigger) setMentionTrigger(null);
      return;
    }
    const caret = ta.selectionStart ?? ta.value.length;
    const beforeCaret = ta.value.slice(0, caret);
    const match = /(?:^|\s)@([^\s@]*)$/.exec(beforeCaret);
    if (!match) {
      if (mentionTrigger) setMentionTrigger(null);
      return;
    }
    const tokenStart = beforeCaret.lastIndexOf('@');
    setMentionTrigger({
      query: match[1]!.toLowerCase(),
      tokenStart,
      caretPos: caret,
    });
  };

  const applyMention = (filePath: string) => {
    const ta = editTextareaRef.current;
    if (!ta || !mentionTrigger) return;
    const before = ta.value.slice(0, mentionTrigger.tokenStart);
    const after = ta.value.slice(mentionTrigger.caretPos);
    const inserted = `@${filePath} `;
    ta.value = `${before}${inserted}${after}`;
    const nextCaret = before.length + inserted.length;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(nextCaret, nextCaret);
    setMentionTrigger(null);
    onEditHasTextChange(Boolean(ta.value.trim()));
    onSyncEditTextareaHeight(false);
  };

  const handleInsertAtSign = () => {
    const ta = editTextareaRef.current;
    if (!ta) return;
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? start;
    const prevChar = start > 0 ? ta.value[start - 1] : '';
    const prefix = prevChar && !/\s/.test(prevChar) ? ' @' : '@';
    const nextVal = `${ta.value.slice(0, start)}${prefix}${ta.value.slice(end)}`;
    ta.value = nextVal;
    const nextCaret = start + prefix.length;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(nextCaret, nextCaret);
    onEditHasTextChange(Boolean(nextVal.trim()));
    onSyncEditTextareaHeight(false);
    updateMentionFromTextarea(ta);
  };

  return (
    <div className="user-edit-card">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          void ingestEditAttachmentFiles(e.target.files);
          e.target.value = '';
        }}
      />

      {showSuggestPopover && (
        <div
          className="user-edit-suggest-popover elevated-popover"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="composer-suggest-head">
            <span>引用工作区文件</span>
            <span className="mono">↑↓ 选择 · Enter 插入 · Esc 关闭</span>
          </div>
          {workspaceFiles.map((filePath, idx) => (
            <button
              key={filePath}
              ref={(el) => {
                suggestItemRefs.current[idx] = el;
              }}
              type="button"
              className={`composer-suggest-item${idx === suggestIdx ? ' active' : ''}`}
              onMouseEnter={() => setSuggestIdx(idx)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => applyMention(filePath)}
            >
              <span className="composer-suggest-item-left">
                <FileCode2 size={13.5} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                <span className="mono truncate">{filePath}</span>
              </span>
            </button>
          ))}
        </div>
      )}

      {editingQuotedReply && (
        <div className="user-edit-quote">
          <button
            type="button"
            className="user-edit-quote-body"
            title="点击定位到原消息"
            onClick={() => onJumpToQuote(editingQuotedReply)}
          >
            <span className="user-edit-quote-bar" aria-hidden="true" />
            <span className="user-edit-quote-content">
              <span className="user-edit-quote-head">
                <Reply size={11} strokeWidth={1.8} aria-hidden="true" />
                <span>
                  {editingQuotedReply.isPartialSelection ? '引用回复 · 选中片段' : '引用回复 · AI 回答'}
                </span>
              </span>
              <span className="user-edit-quote-excerpt">{editingQuotedReply.excerpt}</span>
            </span>
          </button>
          <button
            type="button"
            className="user-edit-quote-dismiss"
            title="取消引用"
            aria-label="取消引用"
            onClick={() => setEditingQuotedReply(null)}
          >
            <X size={12.5} strokeWidth={1.8} />
          </button>
        </div>
      )}

      {editingAttachments.length > 0 && (
        <div className="user-edit-attachments">
          {editingAttachments.map((att) => {
            const isPreviewable = Boolean(
              att.imageDataUrl ||
                att.textContent !== undefined ||
                (att.pageImages && att.pageImages.length > 0)
            );
            return (
              <div
                key={att.id}
                className={`user-edit-att-chip${isPreviewable ? ' is-previewable' : ''}`}
                title={isPreviewable ? `${att.name}（点击预览）` : att.name}
              >
                <button
                  type="button"
                  className="user-edit-att-main"
                  disabled={!isPreviewable}
                  onClick={() => {
                    if (isPreviewable) onPreviewAttachment(att);
                  }}
                >
                  {att.imageDataUrl ? (
                    <img src={att.imageDataUrl} alt={att.name} className="user-edit-att-thumb" />
                  ) : (
                    <span className={getEditExtBadgeClass(att.extLabel)}>{att.extLabel}</span>
                  )}
                  <span className="truncate">{att.name}</span>
                </button>
                <button
                  type="button"
                  className="user-edit-att-remove"
                  title="移除附件"
                  aria-label={`移除附件 ${att.name}`}
                  onClick={() => removeEditAttachment(att.id)}
                >
                  <X size={11.5} strokeWidth={2} />
                </button>
              </div>
            );
          })}
        </div>
      )}

      <textarea
        key={turnId}
        ref={editTextareaRef}
        className="user-edit-textarea"
        rows={2}
        defaultValue={editingInitialText}
        placeholder={
          canMentionWorkspace
            ? '修改消息内容，@ 引用工作区文件，或粘贴图片/附件…'
            : '修改消息内容，或粘贴图片/附件…'
        }
        onPaste={(e) => {
          const pastedFiles = e.clipboardData?.files;
          if (pastedFiles && pastedFiles.length > 0) {
            e.preventDefault();
            void ingestEditAttachmentFiles(pastedFiles);
          }
        }}
        onClick={(e) => updateMentionFromTextarea(e.currentTarget)}
        onKeyUp={(e) => {
          if (
            e.key === 'ArrowLeft' ||
            e.key === 'ArrowRight' ||
            e.key === 'Home' ||
            e.key === 'End'
          ) {
            updateMentionFromTextarea(e.currentTarget);
          }
        }}
        onCompositionStart={() => {
          editComposingRef.current = true;
        }}
        onCompositionEnd={(e) => {
          editComposingRef.current = false;
          onEditHasTextChange(Boolean(e.currentTarget.value.trim()));
          onSyncEditTextareaHeight(false);
          updateMentionFromTextarea(e.currentTarget);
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
          updateMentionFromTextarea(e.target);
        }}
        onKeyDown={(e) => {
          const composing =
            editComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229;
          if (showSuggestPopover && !composing) {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              setMentionTrigger(null);
              return;
            }
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setSuggestIdx((i) => (i + 1) % workspaceFiles.length);
              return;
            }
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              setSuggestIdx((i) => (i - 1 + workspaceFiles.length) % workspaceFiles.length);
              return;
            }
            if (e.key === 'Enter' || e.key === 'Tab') {
              e.preventDefault();
              const picked = workspaceFiles[suggestIdx];
              if (picked) applyMention(picked);
              return;
            }
          }
          if (e.key === 'Escape' && !composing) {
            e.preventDefault();
            e.stopPropagation();
            if (quotePickerOpen) {
              setQuotePickerOpen(false);
              return;
            }
            onCancelEdit();
            return;
          }
          if (e.key === 'Enter' && !e.shiftKey && !composing) {
            e.preventDefault();
            void onSubmitEdit();
          }
        }}
      />

      {subsequentTurnsCount > 0 && (
        <div className="user-edit-rollback-note">
          保存后将重新生成并替换后续 {subsequentTurnsCount} 轮 · Esc 取消
        </div>
      )}

      <div className="user-edit-footer">
        <div className="user-edit-tools" ref={quotePickerRef}>
          <button
            type="button"
            className="user-edit-tool-btn"
            title="添加文件或图片附件"
            onClick={() => fileInputRef.current?.click()}
          >
            <Paperclip size={12.5} strokeWidth={1.6} />
            <span>添加文件</span>
          </button>

          {canMentionWorkspace && (
            <button
              type="button"
              className="user-edit-tool-btn"
              title="引用工作区文件 (@)"
              onClick={handleInsertAtSign}
            >
              <AtSign size={12.5} strokeWidth={1.6} />
              <span>引用文件</span>
            </button>
          )}

          {priorAssistantTurns.length > 0 && (
            <div className="user-edit-quote-anchor">
              <button
                type="button"
                className={`user-edit-tool-btn${quotePickerOpen ? ' active' : ''}`}
                title="引用或更换之前的 AI 回答"
                onClick={() => setQuotePickerOpen((v) => !v)}
              >
                <Reply size={12.5} strokeWidth={1.6} />
                <span>{editingQuotedReply ? '更换引用' : '添加引用'}</span>
              </button>

              {quotePickerOpen && (
                <div className="user-edit-quote-popover elevated-popover" role="menu">
                  <div className="composer-suggest-head">
                    <span>选择要引用的 AI 回答</span>
                  </div>
                  <div className="user-edit-quote-list">
                    {priorAssistantTurns.map((item) => {
                      const isSelected = editingQuotedReply?.turnId === item.turnId;
                      return (
                        <button
                          key={item.turnId}
                          type="button"
                          className={`user-edit-quote-option${isSelected ? ' active' : ''}`}
                          onClick={() => {
                            setEditingQuotedReply({
                              turnId: item.turnId,
                              role: 'assistant',
                              excerpt: item.excerpt,
                              isPartialSelection: false,
                            });
                            setQuotePickerOpen(false);
                          }}
                        >
                          <span className="user-edit-quote-opt-meta mono">#{item.turnNumber}</span>
                          <span className="user-edit-quote-opt-text truncate">{item.excerpt}</span>
                          {isSelected && <Check size={12.5} strokeWidth={2} style={{ color: 'var(--accent)', flexShrink: 0 }} />}
                        </button>
                      );
                    })}
                  </div>
                  <div className="user-edit-quote-tip">
                    也可直接选中上方回答文字，右键「引用回复选中内容」
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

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
            disabled={(!editingHasText && editingAttachments.length === 0) || isRunning}
            onClick={() => void onSubmitEdit()}
          >
            保存并发送
          </button>
        </div>
      </div>
    </div>
  );
});

interface TurnRowProps {
  turn: ChatTurn;
  subsequentTurnsCount: number;
  isSupersededTodo?: boolean;
  lateHydrated?: boolean;
  isNavTarget: boolean;
  isAssistantNavTarget: boolean;
  isEditing: boolean;
  priorTurns: readonly ChatTurn[];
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
  onToggleTrace: (turnId: string, blockId?: string) => void;
  onOpenArtifact: (artifactId: string, options?: { viewMode?: 'preview' | 'source' | 'diff' }) => void;
  onRequestOpenExternalLink: (url: string, label?: string) => void;
  onResolveApproval: (turnId: string, approvalId: string, resolution: ApprovalResolution) => void;
  onResolveQuestion: (
    turnId: string,
    questionId: string,
    resolution: UserQuestionResolution
  ) => void;
  onRegenerate: (turnId: string) => void;
  onQuoteReply: (turn: ChatTurn) => void;
  onJumpToQuote: (quote: QuotedReplyRef) => void;
  onOpenProviderSettings: () => void;
}

const TurnRow = memo(function TurnRow({
  turn,
  subsequentTurnsCount,
  isSupersededTodo = false,
  lateHydrated = false,
  isNavTarget,
  isAssistantNavTarget,
  isEditing,
  priorTurns,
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
  onQuoteReply,
  onJumpToQuote,
  onOpenProviderSettings,
}: TurnRowProps) {
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});
  const [expandedCompactions, setExpandedCompactions] = useState<Record<string, boolean>>({});
  const [confirmRegen, setConfirmRegen] = useState(false);
  const [isUserOverflowing, setIsUserOverflowing] = useState(false);
  const [isUserExpanded, setIsUserExpanded] = useState(false);
  const userTextRef = useRef<HTMLDivElement | null>(null);
  const [isBubbleEntering, setIsBubbleEntering] = useState(() =>
    Boolean(turn.justSentAt && Date.now() - turn.justSentAt < 800)
  );

  useLayoutEffect(() => {
    if (isEditing || !turn.userText || turn.userText.length < 180) {
      setIsUserOverflowing(false);
      return;
    }
    const el = userTextRef.current;
    if (!el) return;
    const measure = () => {
      setIsUserOverflowing(el.scrollHeight > 224);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    let rafId = 0;
    const scheduleMeasure = () => {
      if (document.body.classList.contains('is-resizing')) return;
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        measure();
      });
    };
    const ro = new ResizeObserver(scheduleMeasure);
    ro.observe(el);
    window.addEventListener('qa-split-resize-end', scheduleMeasure);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
      window.removeEventListener('qa-split-resize-end', scheduleMeasure);
    };
  }, [isEditing, turn.userText]);

  useEffect(() => {
    if (!confirmRegen) return;
    if (isRunning || subsequentTurnsCount === 0) {
      setConfirmRegen(false);
      return;
    }
    const timer = setTimeout(() => setConfirmRegen(false), 4000);
    return () => clearTimeout(timer);
  }, [confirmRegen, isRunning, subsequentTurnsCount]);

  useEffect(() => {
    if (!isBubbleEntering) return;
    const timer = setTimeout(() => setIsBubbleEntering(false), 420);
    return () => clearTimeout(timer);
  }, [isBubbleEntering]);

  const isStepExpanded = useCallback(
    (stepId: string) => Boolean(expandedSteps[stepId]),
    [expandedSteps]
  );

  const handleToggleTraceStep = useCallback((stepId: string) => {
    setExpandedSteps((prev) => ({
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

  const beforeProseSurfaces = useMemo(
    () => (turn.interactiveSurfaces ?? []).filter((s) => s.placement === 'before_prose'),
    [turn.interactiveSurfaces]
  );
  const afterProseSurfaces = useMemo(
    () => (turn.interactiveSurfaces ?? []).filter((s) => s.placement !== 'before_prose'),
    [turn.interactiveSurfaces]
  );

  const streamedText = turn.streamChunks && turn.streamChunks.length > 0 ? turn.streamChunks.join('') : '';
  const legacyRealStepCount = countRealTraceSteps(turn.traceSteps ?? []);
  const liveDirectionHint = turn.traceRunning
    ? deriveSmartWorkDirection(turn.traceSteps ?? [], undefined)
    : undefined;
  const traceHeadingText = turn.traceRunning
    ? turn.currentFocus || liveDirectionHint || turn.traceSummary
    : turn.currentFocus || turn.traceSummary;
  const legacyCompletedMeta =
    !turn.traceRunning && turn.currentFocus
      ? turn.traceSummary && turn.traceSummary !== turn.currentFocus
        ? turn.traceSummary
        : summarizeTraceSteps(turn.traceSteps ?? [])
      : undefined;
  const showLiveSubhint = Boolean(
    turn.traceRunning &&
      turn.currentFocus &&
      liveDirectionHint &&
      liveDirectionHint !== turn.currentFocus
  );

  return (
    <div className={`turn${lateHydrated ? ' is-late-hydrated' : ''}${isAssistantNavTarget ? ' is-assistant-nav-target' : ''}`} data-turn-id={turn.id}>
      {turn.compactionsBefore?.map((banner) => (
        <CompactionBannerItem
          key={banner.id}
          banner={banner}
          open={Boolean(expandedCompactions[banner.id])}
          onToggle={handleToggleCompaction}
        />
      ))}
      <div className={`user-row${isEditing ? ' is-editing' : ''}`}>
        <div
          className={`user-bubble-wrap${isEditing ? ' is-editing' : ''}${
            isBubbleEntering && !isEditing ? ' is-bubble-enter' : ''
          }`}
          onAnimationEnd={(e) => {
            if (e.animationName === 'userBubbleRiseIn' && isBubbleEntering) {
              setIsBubbleEntering(false);
            }
          }}
        >
          {isEditing ? (
            <UserMessageEditCard
              turnId={turn.id}
              priorTurns={priorTurns}
              subsequentTurnsCount={subsequentTurnsCount}
              isRunning={isRunning}
              editingInitialText={editingInitialText}
              editingHasText={editingHasText}
              editTextareaRef={editTextareaRef}
              editComposingRef={editComposingRef}
              onEditHasTextChange={onEditHasTextChange}
              onSyncEditTextareaHeight={onSyncEditTextareaHeight}
              onCancelEdit={onCancelEdit}
              onSubmitEdit={onSubmitEdit}
              onPreviewAttachment={onPreviewAttachment}
              onJumpToQuote={onJumpToQuote}
            />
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
              {turn.quotedReply && (
                <button
                  type="button"
                  className="user-quote-card"
                  title="点击定位到原消息"
                  onClick={() => onJumpToQuote(turn.quotedReply!)}
                >
                  <span className="user-quote-bar" aria-hidden="true" />
                  <span className="user-quote-content">
                    <span className="user-quote-head">
                      <Reply size={11} strokeWidth={1.8} aria-hidden="true" />
                      <span>
                        {turn.quotedReply.isPartialSelection ? '引用片段' : '引用 AI 回答'}
                      </span>
                    </span>
                    <span className="user-quote-excerpt">{turn.quotedReply.excerpt}</span>
                  </span>
                </button>
              )}
              {turn.userText && (
                <div
                  className={`user-bubble${isNavTarget ? ' is-nav-target' : ''}${
                    isUserOverflowing && !isUserExpanded ? ' is-collapsed' : ''
                  }`}
                >
                  <div ref={userTextRef} className="user-bubble-text">
                    {turn.userText}
                  </div>
                  {isUserOverflowing && (
                    <>
                      {!isUserExpanded && (
                        <div className="user-bubble-collapse-fade" aria-hidden="true" />
                      )}
                      <button
                        type="button"
                        className="user-bubble-expand-btn"
                        aria-expanded={isUserExpanded}
                        onClick={() => setIsUserExpanded((v) => !v)}
                      >
                        {isUserExpanded ? (
                          <>
                            <ChevronUp size={12.5} strokeWidth={1.8} />
                            <span>收起</span>
                          </>
                        ) : (
                          <>
                            <ChevronDown size={12.5} strokeWidth={1.8} />
                            <span>展开全文</span>
                          </>
                        )}
                      </button>
                    </>
                  )}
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

      {/* Chronological Interleaved Execution Timeline, Prose, Approvals, Questions & Surfaces */}
      {turn.blocks ? (
        <>
          {turn.blocks.map((block, idx) => {
            switch (block.kind) {
              case 'trace':
                return (
                  <TraceGroupView
                    key={block.id}
                    turnId={turn.id}
                    block={block}
                    isStepExpanded={isStepExpanded}
                    onToggleGroup={onToggleTrace}
                    onToggleStep={handleToggleTraceStep}
                    onOpenArtifact={onOpenArtifact}
                    onRequestOpenExternalLink={onRequestOpenExternalLink}
                  />
                );
              case 'prose':
                return block.text.length > 0 ? (
                  <article
                    key={block.id}
                    className="agent-prose agent-prose-segment"
                    data-prose-block-id={block.id}
                  >
                    <ErrorBoundary
                      variant="inline"
                      resetKey={`${turn.id}_${block.id}`}
                      fallbackText={block.text}
                    >
                      <MarkdownProse
                        content={block.text}
                        streaming={
                          turn.status === 'streaming' &&
                          !turn.traceRunning &&
                          idx === turn.blocks!.length - 1
                        }
                        mode={turn.waterfall ? 'waterfall' : 'stream'}
                      />
                    </ErrorBoundary>
                  </article>
                ) : null;
              case 'approval': {
                const callSet = new Set(block.callIds);
                const blockApprovals = (turn.approvals ?? []).filter((a) =>
                  callSet.has(a.callId)
                );
                return blockApprovals.length > 0 ? (
                  <ApprovalStack
                    key={block.id}
                    approvals={blockApprovals}
                    onResolve={handleResolveTurnApproval}
                  />
                ) : null;
              }
              case 'question': {
                const callSet = new Set(block.callIds);
                const blockQuestions = (turn.questions ?? []).filter((q) =>
                  callSet.has(q.callId)
                );
                return blockQuestions.length > 0 ? (
                  <QuestionStack
                    key={block.id}
                    questions={blockQuestions}
                    onResolve={handleResolveTurnQuestion}
                  />
                ) : null;
              }
              case 'surface': {
                const idSet = new Set(block.surfaceIds);
                const blockSurfaces = (turn.interactiveSurfaces ?? []).filter((s) =>
                  idSet.has(s.id)
                );
                return blockSurfaces.length > 0 ? (
                  <InteractiveSurfaceStack key={block.id} surfaces={blockSurfaces} />
                ) : null;
              }
              case 'todo':
                return turn.todoList && turn.todoList.items.length > 0 ? (
                  <TodoChecklistCard
                    key={block.id}
                    todoList={turn.todoList}
                    turnStatus={turn.status}
                    superseded={isSupersededTodo}
                  />
                ) : null;
              default:
                return null;
            }
          })}

          {turn.status === 'error' && turn.errorMessage && (
            <div className="turn-error-banner" role="alert">
              <span className="turn-error-text">{turn.errorMessage}</span>
              <div className="turn-error-actions">
                {isProviderAuthError(turn.errorMessage) && (
                  <button
                    type="button"
                    className="turn-error-retry-btn turn-error-action-btn primary"
                    onClick={onOpenProviderSettings}
                  >
                    <KeyRound size={12} strokeWidth={1.7} />
                    <span>配置模型</span>
                  </button>
                )}
                {!isRunning && (
                  <button
                    type="button"
                    className="turn-error-retry-btn"
                    onClick={() => onRegenerate(turn.id)}
                  >
                    <RotateCcw size={12} strokeWidth={1.7} />
                    <span>重试</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </>
      ) : (
        <>
          {/* Legacy / Static Turn Fallback */}
          {turn.traceSummary && (
            <div className={`trace-block${turn.traceOpen ? ' open' : ''}`}>
              <button
                type="button"
                className="trace-toggle"
                onClick={() => onToggleTrace(turn.id)}
              >
                {turn.currentFocus ? (
                  <Compass
                    size={14}
                    strokeWidth={1.6}
                    className={`trace-toggle-ico${turn.traceRunning ? ' is-focus' : ''}`}
                  />
                ) : (
                  <Lightbulb size={14} strokeWidth={1.5} className="trace-toggle-ico" />
                )}
                <span className={`trace-toggle-heading truncate${turn.traceRunning ? ' shimmer' : ''}`}>
                  {traceHeadingText}
                </span>
                {showLiveSubhint && liveDirectionHint && (
                  <AnimatedTracePill
                    text={liveDirectionHint}
                    className="trace-live-subhint"
                    maxInnerWidth={224}
                  />
                )}
                {turn.traceRunning && legacyRealStepCount > 0 && (
                  <AnimatedTracePill
                    text={`${legacyRealStepCount} 步`}
                    className="trace-step-count mono"
                  />
                )}
                {legacyCompletedMeta && (
                  <span className="trace-toggle-meta">· {legacyCompletedMeta}</span>
                )}
                <ChevronDown className="chevron" size={13} strokeWidth={1.5} />
              </button>
              <div className="trace-timeline-shell">
                <div className="trace-timeline-inner">
                  {turn.traceOpen && (
                    <div className="trace-timeline">
                      {(turn.traceSteps ?? []).map((step) =>
                        step.kind === 'focus' ? (
                          <div key={step.id} className="trace-phase-row">
                            <span className="trace-step-node">
                              <Compass size={12.5} strokeWidth={1.7} />
                            </span>
                            <span>{step.label}</span>
                          </div>
                        ) : (
                          <TraceStepRow
                            key={step.id}
                            step={step}
                            isExpanded={isStepExpanded(step.id)}
                            onToggle={handleToggleTraceStep}
                            onOpenArtifact={onOpenArtifact}
                            onRequestOpenExternalLink={onRequestOpenExternalLink}
                          />
                        )
                      )}
                      {turn.traceRunning &&
                        !(turn.traceSteps ?? []).some((st) => st.status === 'running') && (
                          <div className="trace-working-foot shimmer">
                            {turn.currentFocus || liveDirectionHint || '正在处理…'}
                          </div>
                        )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {turn.todoList && turn.todoList.items.length > 0 && (
            <TodoChecklistCard
              todoList={turn.todoList}
              turnStatus={turn.status}
              superseded={isSupersededTodo}
            />
          )}

          {turn.approvals && turn.approvals.length > 0 && (
            <ApprovalStack
              approvals={turn.approvals}
              onResolve={handleResolveTurnApproval}
            />
          )}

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
                    className={`btn-ghost${copiedCode ? ' is-copied' : ''}`}
                    title={copiedCode ? '已复制' : '复制代码'}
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
              <div className="turn-error-banner" role="alert">
                <span className="turn-error-text">{turn.errorMessage}</span>
                <div className="turn-error-actions">
                  {isProviderAuthError(turn.errorMessage) && (
                    <button
                      type="button"
                      className="turn-error-retry-btn turn-error-action-btn primary"
                      onClick={onOpenProviderSettings}
                    >
                      <KeyRound size={12} strokeWidth={1.7} />
                      <span>配置模型</span>
                    </button>
                  )}
                  {!isRunning && (
                    <button
                      type="button"
                      className="turn-error-retry-btn"
                      onClick={() => onRegenerate(turn.id)}
                    >
                      <RotateCcw size={12} strokeWidth={1.7} />
                      <span>重试</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </article>
        </>
      )}

      <TurnOutputsOverview
        fileChanges={turn.fileChanges}
        interactiveSurfaces={turn.interactiveSurfaces}
        onOpenArtifact={onOpenArtifact}
      />

      {/* Subtle Message Footer Actions */}
      {turn.status !== 'streaming' && (
        <div className="msg-actions">
          <button
            type="button"
            className="msg-action-btn"
            title="引用回复"
            aria-label="引用回复"
            onClick={() => onQuoteReply(turn)}
          >
            <Reply size={15} strokeWidth={1.5} />
          </button>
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
            className={`msg-action-btn${confirmRegen ? ' is-confirming-danger' : ''}`}
            disabled={isRunning}
            title={
              isRunning
                ? '输出中暂不可重新生成'
                : subsequentTurnsCount > 0
                  ? confirmRegen
                    ? `再次点击确认回滚并丢弃后续 ${subsequentTurnsCount} 轮对话`
                    : `退回此轮重新生成（将替换后续 ${subsequentTurnsCount} 轮对话）`
                  : '退回此条消息重新生成'
            }
            onBlur={() => setConfirmRegen(false)}
            onClick={() => {
              if (subsequentTurnsCount > 0 && !confirmRegen) {
                setConfirmRegen(true);
                return;
              }
              setConfirmRegen(false);
              onRegenerate(turn.id);
            }}
          >
            <RotateCcw size={confirmRegen ? 13.5 : 15} strokeWidth={confirmRegen ? 1.8 : 1.5} />
            {confirmRegen && <span>确认回滚（丢弃后 {subsequentTurnsCount} 轮）</span>}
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
