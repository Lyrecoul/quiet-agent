import {
  DEFAULT_BUILTIN_PROVIDERS,
  normalizeAskQuestionSpec,
  normalizeChartSpec,
  normalizeFocusUpdate,
  normalizeTodoListSpec,
  normalizeWidgetSpec,
  parseQuestionResolutionFromToolOutput,
  type ApprovalDecision,
  type AskUserQuestionSpec,
  type AttachmentItem,
  type ChartSpec,
  type ConversationItem,
  type DecisionModelAssessment,
  type FileChangeMeta,
  type ProviderConfig,
  type QuotedReplyRef,
  type SandboxBackend,
  type TodoListSpec,
  type ToolRiskLevel,
  type UserQuestionResolution,
  type WidgetSpec,
  type WorkspaceProject,
} from '@quiet-agent/core';

export interface TraceStepItem {
  id: string;
  kind?: 'reasoning' | 'tool' | 'focus';
  toolName?: string;
  targetLabel?: string;
  label: string;
  detail?: string;
  fullCommand?: string;
  inputPreview?: string;
  status: 'running' | 'done' | 'error';
  durationMs?: number;
  durationLabel?: string;
  sandboxed?: boolean;
  sandboxBackend?: SandboxBackend;
  filePills?: { label: string; artifactId: string }[];
  parallelGroupId?: string;
  parallelBatchSize?: number;
  backgroundTaskId?: string;
}

export interface TraceGroupBlock {
  kind: 'trace';
  id: string;
  summary?: string;
  focus?: string;
  running?: boolean;
  open?: boolean;
  userToggled?: boolean;
  steps: TraceStepItem[];
}

export interface ProseBlock {
  kind: 'prose';
  id: string;
  text: string;
}

export interface ApprovalBlock {
  kind: 'approval';
  id: string;
  callIds: string[];
}

export interface QuestionBlock {
  kind: 'question';
  id: string;
  callIds: string[];
}

export interface SurfaceBlock {
  kind: 'surface';
  id: string;
  surfaceIds: string[];
}

export interface TodoBlock {
  kind: 'todo';
  id: string;
}

export type TurnBlock =
  | TraceGroupBlock
  | ProseBlock
  | ApprovalBlock
  | QuestionBlock
  | SurfaceBlock
  | TodoBlock;

export interface TurnFileChangeItem {
  path: string;
  changeType: 'created' | 'modified';
  addedLines: number;
  removedLines: number;
  editCount: number;
  artifactId?: string;
  diffPreview?: string;
}

export function upsertTurnFileChange(
  existing: TurnFileChangeItem[] | undefined,
  change: FileChangeMeta,
  diffPreview?: string
): TurnFileChangeItem[] {
  const list = existing ? [...existing] : [];
  const normPath = change.path.replace(/\\/g, '/');
  const idx = list.findIndex((item) => item.path === normPath);
  if (idx >= 0) {
    const prev = list[idx]!;
    list[idx] = {
      path: normPath,
      changeType: prev.changeType === 'created' ? 'created' : change.changeType,
      addedLines: prev.addedLines + change.addedLines,
      removedLines: prev.removedLines + change.removedLines,
      editCount: prev.editCount + 1,
      artifactId: change.artifactId ?? prev.artifactId,
      diffPreview: diffPreview || prev.diffPreview,
    };
  } else {
    list.push({
      path: normPath,
      changeType: change.changeType,
      addedLines: change.addedLines,
      removedLines: change.removedLines,
      editCount: 1,
      artifactId: change.artifactId,
      diffPreview,
    });
  }
  return list;
}

function shortTargetName(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const firstLine = trimmed.split('\n')[0]?.trim() ?? trimmed;
  return firstLine.length > 36 ? `${firstLine.slice(0, 35)}…` : firstLine;
}

export const AUTO_COLLAPSE_TRACE_STEP_LIMIT = 5;

export function countRealTraceSteps(steps: readonly TraceStepItem[]): number {
  let count = 0;
  for (const st of steps) {
    if (st.kind !== 'focus' && st.toolName !== 'update_focus' && st.toolName !== 'update_todos') {
      count++;
    }
  }
  return count;
}

export function deriveSmartWorkDirection(
  steps: readonly TraceStepItem[],
  currentFocus?: string
): string | undefined {
  if (currentFocus && currentFocus.trim()) {
    return currentFocus.trim();
  }
  const running = steps.filter((st) => st.kind === 'tool' && st.status === 'running');
  if (running.length === 0) {
    const completedTools = steps.filter((st) => st.kind === 'tool' && st.status !== 'running');
    if (completedTools.length > 0) {
      const editTools = completedTools.filter(
        (st) => st.toolName === 'edit_file' || st.toolName === 'write_file'
      );
      if (editTools.length > 0) {
        if (editTools.length === 1) {
          const t = shortTargetName(editTools[0]!.targetLabel);
          const base = t?.includes('/') || t?.includes('\\') ? t.split(/[\\/]/).pop() || t : t;
          return base ? `已更新 · ${base}，正在整理…` : '已更新文件，正在整理…';
        }
        return `已修改 ${editTools.length} 处文件，正在继续处理…`;
      }
      const cmdTools = completedTools.filter((st) => st.toolName === 'run_command');
      if (cmdTools.length > 0) {
        return '已执行命令，正在分析结果…';
      }
      const readTools = completedTools.filter(
        (st) =>
          st.toolName === 'read_file' ||
          st.toolName === 'list_dir' ||
          st.toolName === 'grep_search' ||
          st.toolName === 'search_web' ||
          st.toolName === 'scrape_web' ||
          st.toolName === 'read_attachment_pages' ||
          st.toolName === 'search_attachment_document'
      );
      if (readTools.length > 0) {
        if (readTools.length === 1) {
          const t = shortTargetName(readTools[0]!.targetLabel);
          const base = t?.includes('/') || t?.includes('\\') ? t.split(/[\\/]/).pop() || t : t;
          return base ? `已查阅 · ${base}，正在分析…` : '已查阅资料，正在分析…';
        }
        return `已查阅 ${readTools.length} 处资料，正在分析…`;
      }
      return `已完成 ${completedTools.length} 步工具调用，正在整理…`;
    }
    if (steps.some((st) => st.kind === 'reasoning' && st.status === 'running')) {
      return '正在思考分析…';
    }
    return undefined;
  }
  if (running.length >= 2) {
    const readOnlyTools = new Set([
      'read_file',
      'list_dir',
      'grep_search',
      'search_web',
      'scrape_web',
      'read_attachment_pages',
      'search_attachment_document',
      'list_background_tasks',
      'check_background_task',
    ]);
    const allReadOnly = running.every((st) => st.toolName && readOnlyTools.has(st.toolName));
    return allReadOnly
      ? `正在并行查阅 ${running.length} 处资料…`
      : `正在并行执行 ${running.length} 个工具…`;
  }

  const active = running[0]!;
  const target = shortTargetName(active.targetLabel ?? active.fullCommand);
  const basename = target?.includes('/') || target?.includes('\\')
    ? target.split(/[\\/]/).pop() || target
    : target;

  switch (active.toolName) {
    case 'read_file':
      return basename ? `正在查阅 · ${basename}` : '正在查阅文件…';
    case 'edit_file':
      return basename ? `正在修改 · ${basename}` : '正在修改文件…';
    case 'write_file':
      return basename ? `正在写入 · ${basename}` : '正在写入文件…';
    case 'list_dir':
      return target ? `正在浏览目录 · ${target}` : '正在浏览工作区目录…';
    case 'grep_search':
      return target ? `正在检索 · "${target}"` : '正在检索工作区…';
    case 'run_command':
      return target ? `正在运行命令 · ${target}` : '正在运行命令…';
    case 'search_web':
      return target ? `正在联网搜索 · ${target}` : '正在联网搜索…';
    case 'scrape_web':
      return target ? `正在抓取网页 · ${target}` : '正在抓取网页…';
    case 'read_attachment_pages':
      return target ? `正在阅读文档 · ${target}` : '正在阅读文档页面…';
    case 'search_attachment_document':
      return target ? `正在检索文档 · ${target}` : '正在检索文档内容…';
    case 'ask_user_question':
      return '等待您的回答…';
    case 'render_chart':
      return target ? `正在绘制图表 · ${target}` : '正在绘制交互图表…';
    case 'render_widget':
      return target ? `正在生成微件 · ${target}` : '正在生成交互微件…';
    case 'list_background_tasks':
      return '正在查看后台任务…';
    case 'check_background_task':
      return target ? `正在查看后台 · ${target}` : '正在查看后台输出…';
    case 'stop_background_task':
      return target ? `正在停止后台 · ${target}` : '正在停止后台任务…';
    default:
      return active.label;
  }
}

export function formatCompactDuration(ms?: number): string | undefined {
  if (!ms || ms <= 0) return undefined;
  if (ms < 1000) return `${Math.max(0.1, Number((ms / 1000).toFixed(1)))}s`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function summarizeTraceSteps(steps: readonly TraceStepItem[]): string {
  const realSteps = steps.filter(
    (st) =>
      st.kind !== 'focus' &&
      st.toolName !== 'update_focus' &&
      st.toolName !== 'update_todos'
  );
  if (realSteps.length === 0) return '已完成思考';
  const totalMs = realSteps.reduce((sum, st) => sum + (st.durationMs ?? 0), 0);
  const dur = formatCompactDuration(totalMs);
  const toolCount = realSteps.filter(
    (st) => st.kind !== 'reasoning' && st.label !== '思考过程' && st.label !== '推理过程'
  ).length;
  if (toolCount === 0) {
    return dur ? `已思考 ${dur}` : '已完成思考';
  }
  return dur ? `已完成 ${realSteps.length} 步 · 耗时 ${dur}` : `已完成 ${realSteps.length} 步`;
}

export interface ApprovalItemState {
  id: string;
  callId: string;
  runId?: string;
  toolName: string;
  riskLevel: ToolRiskLevel;
  command: string;
  reason?: string;
  args?: Record<string, unknown>;
  workspaceRoot?: string;
  suggestedRulePattern?: string;
  riskFlags?: string[];
  sandboxPlanned?: boolean;
  sandboxBackend?: SandboxBackend;
  sandboxNetworkAllowed?: boolean;
  canBypassSandbox?: boolean;
  bypassSandboxRequested?: boolean;
  bypassSandboxReason?: string;
  decisionModel?: DecisionModelAssessment;
  phase: 'evaluating' | 'pending' | 'resolved' | 'auto_approved';
  evaluatingModelName?: string;
  decision?: ApprovalDecision | 'auto_approved';
  resolutionSource?: 'user' | 'decision_model' | 'rule' | 'policy';
  feedback?: string;
  bypassSandbox?: boolean;
}

export interface QuestionItemState {
  id: string;
  callId: string;
  runId?: string;
  spec: AskUserQuestionSpec;
  phase: 'pending' | 'resolved';
  resolution?: UserQuestionResolution;
}

export interface InteractiveSurfaceState {
  id: string;
  callId: string;
  kind: 'chart' | 'widget';
  placement: 'before_prose' | 'after_prose';
  chartSpec?: ChartSpec;
  widgetSpec?: WidgetSpec;
}

export interface CodeBlockContent {
  title: string;
  language: string;
  code: string;
  streaming?: boolean;
}

export interface MermaidBlockContent {
  title: string;
  source: string;
  drafting?: boolean;
}

export interface EditorialTableContent {
  headers: string[];
  rows: string[][];
}

export interface CompactionBannerState {
  id: string;
  summaryText: string;
  tokensBefore: number;
  tokensAfter: number;
  compactedTurns?: number;
  strategy?: 'native' | 'model_summary' | 'extractive';
  automatic?: boolean;
  createdAt: string;
}

export interface ChatTurn {
  id: string;
  /** Stable React key across optimistic tempTurnId -> persisted turnId swap. */
  clientKey?: string;
  /** Epoch ms timestamp set when the user sends/edits a prompt to play the rise-in entrance once. */
  justSentAt?: number;
  userText: string;
  attachments?: AttachmentItem[];
  quotedReply?: QuotedReplyRef;
  timestamp: string;
  traceSummary?: string;
  traceRunning?: boolean;
  traceOpen?: boolean;
  traceSteps?: TraceStepItem[];
  blocks?: TurnBlock[];
  activeTraceStepId?: string;
  currentFocus?: string;
  todoList?: TodoListSpec;
  fileChanges?: TurnFileChangeItem[];
  approvals?: ApprovalItemState[];
  questions?: QuestionItemState[];
  interactiveSurfaces?: InteractiveSurfaceState[];
  proseParagraphs?: string[];
  proseHeading?: string;
  proseBullets?: { bold: string; body: string }[];
  table?: EditorialTableContent;
  codeBlock?: CodeBlockContent;
  mermaid?: MermaidBlockContent;
  streamChunks?: string[];
  lastTextItemId?: string;
  waterfall?: boolean;
  status: 'streaming' | 'completed' | 'cancelled' | 'error';
  finishReason?: 'stop' | 'max_tokens' | 'tool_limit';
  errorMessage?: string;
  compactionsBefore?: CompactionBannerState[];
  compactionsAfter?: CompactionBannerState[];
}

export const INITIAL_PROJECTS: WorkspaceProject[] = [
  {
    id: 'default',
    name: '默认工作区',
    shortName: '默认工作区',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
];

export const INITIAL_PROVIDERS: ProviderConfig[] = DEFAULT_BUILTIN_PROVIDERS;

function parseArgsSafe(raw: string): Record<string, unknown> {
  try {
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function formatPreviewArgValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  let text: string;
  if (typeof value === 'string') {
    if (!value.trim()) return undefined;
    text = value.replace(/\s+/g, ' ').trim();
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    text = String(value);
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      return undefined;
    }
    if (!text || text === '{}' || text === '[]') return undefined;
  }
  return text.length > 220 ? `${text.slice(0, 219)}…` : text;
}

/**
 * Formats tool call arguments into a compact, readable `key: value` preview for expanded step details.
 */
export function formatToolInputPreview(
  toolName: string,
  args: Record<string, unknown>
): string | undefined {
  if (toolName === 'run_command') {
    const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined;
    return cwd ? `cwd: ${cwd}` : undefined;
  }

  const lines: string[] = [];
  for (const [key, val] of Object.entries(args)) {
    const formatted = formatPreviewArgValue(val);
    if (formatted !== undefined) {
      lines.push(`${key}: ${formatted}`);
    }
  }
  if (lines.length === 0) return undefined;
  const joined = lines.join('\n');
  return joined.length > 600 ? `${joined.slice(0, 599)}…` : joined;
}

export function joinProseText(prevText: string, nextText: string): string {
  if (!prevText) return nextText;
  if (!nextText) return prevText;
  const endsTwo = prevText.endsWith('\n\n');
  const endsOne = !endsTwo && prevText.endsWith('\n');
  const startsTwo = nextText.startsWith('\n\n');
  const startsOne = !startsTwo && nextText.startsWith('\n');
  const sep =
    endsTwo || startsTwo
      ? ''
      : endsOne && startsOne
        ? ''
        : endsOne || startsOne
          ? '\n'
          : '\n\n';
  return prevText + sep + nextText;
}

/**
 * Finds or creates the active tail `TraceGroupBlock`, keeping an adjacent trailing `ApprovalBlock`
 * paired beneath its trace group without splitting contiguous tool phases.
 */
export function ensureOpenTraceGroup(
  blocks: readonly TurnBlock[],
  idSeed: string,
  options: { open: boolean; running: boolean; summary?: string; inheritFocus?: string }
): { blocks: TurnBlock[]; groupIndex: number } {
  const next = blocks.slice();
  const lastIdx = next.length - 1;
  const last = lastIdx >= 0 ? next[lastIdx] : undefined;

  if (last?.kind === 'trace') {
    next[lastIdx] = {
      ...last,
      running: options.running,
      open: last.userToggled ? last.open : options.open ? true : last.open,
      focus: last.focus ?? options.inheritFocus,
      summary: last.summary ?? options.summary,
    };
    return { blocks: next, groupIndex: lastIdx };
  }

  if (last?.kind === 'approval') {
    const prevIdx = lastIdx - 1;
    const prev = prevIdx >= 0 ? next[prevIdx] : undefined;
    if (prev?.kind === 'trace') {
      next[prevIdx] = {
        ...prev,
        running: options.running,
        open: prev.userToggled ? prev.open : options.open ? true : prev.open,
        focus: prev.focus ?? options.inheritFocus,
        summary: prev.summary ?? options.summary,
      };
      return { blocks: next, groupIndex: prevIdx };
    }
    if (options.running) {
      for (let i = 0; i < next.length; i++) {
        const b = next[i]!;
        if (b.kind === 'trace' && b.running) {
          next[i] = {
            ...b,
            running: false,
            open: false,
            userToggled: false,
            summary: b.steps.length > 0 ? summarizeTraceSteps(b.steps) : b.summary,
          };
        }
      }
    }
    const created: TraceGroupBlock = {
      kind: 'trace',
      id: `tg_${idSeed}`,
      summary: options.summary,
      focus: options.inheritFocus,
      running: options.running,
      open: options.open,
      steps: [],
    };
    next.splice(lastIdx, 0, created);
    return { blocks: next, groupIndex: lastIdx };
  }

  if (options.running) {
    for (let i = 0; i < next.length; i++) {
      const b = next[i]!;
      if (b.kind === 'trace' && b.running) {
        next[i] = {
          ...b,
          running: false,
          open: false,
          userToggled: false,
          summary: b.steps.length > 0 ? summarizeTraceSteps(b.steps) : b.summary,
        };
      }
    }
  }

  const created: TraceGroupBlock = {
    kind: 'trace',
    id: `tg_${idSeed}`,
    summary: options.summary,
    focus: options.inheritFocus,
    running: options.running,
    open: options.open,
    steps: [],
  };
  next.push(created);
  return { blocks: next, groupIndex: next.length - 1 };
}

/**
 * Marks running trace groups as completed, optionally collapsing and pruning empty placeholders.
 */
export function finalizeRunningTraceGroups(
  blocks: readonly TurnBlock[],
  options?: { collapse?: boolean; dropEmpty?: boolean }
): TurnBlock[] {
  const collapse = options?.collapse !== false;
  const dropEmpty = Boolean(options?.dropEmpty);

  let needsChange = false;
  for (const block of blocks) {
    if (block.kind !== 'trace') continue;
    if (block.running) {
      needsChange = true;
      break;
    }
    if (dropEmpty && countRealTraceSteps(block.steps) === 0) {
      needsChange = true;
      break;
    }
    if (collapse && !block.userToggled && block.open) {
      needsChange = true;
      break;
    }
  }
  if (!needsChange) {
    return blocks as TurnBlock[];
  }

  let mutated = false;
  const out: TurnBlock[] = [];
  for (const block of blocks) {
    if (block.kind !== 'trace') {
      out.push(block);
      continue;
    }
    if (dropEmpty && countRealTraceSteps(block.steps) === 0) {
      mutated = true;
      continue;
    }
    const shouldCollapse = collapse && (block.running || !block.userToggled) && block.open;
    const shouldClearUserToggled = collapse && (block.running || !block.userToggled) && block.userToggled;
    if (!block.running && !shouldCollapse && !shouldClearUserToggled) {
      out.push(block);
      continue;
    }
    mutated = true;
    const finalizedSteps = block.steps;
    const nextSummary =
      finalizedSteps.length > 0 ? summarizeTraceSteps(finalizedSteps) : block.summary;
    out.push({
      ...block,
      running: false,
      summary: nextSummary,
      ...(collapse && (block.running || !block.userToggled) ? { open: false, userToggled: false } : {}),
    });
  }
  return mutated ? out : (blocks as TurnBlock[]);
}

export function upsertApprovalBlock(blocks: readonly TurnBlock[], callId: string): TurnBlock[] {
  if (blocks.some((b) => b.kind === 'approval' && b.callIds.includes(callId))) {
    return blocks as TurnBlock[];
  }
  const next = blocks.slice();
  const lastIdx = next.length - 1;
  const last = lastIdx >= 0 ? next[lastIdx] : undefined;
  if (last?.kind === 'approval') {
    next[lastIdx] = { ...last, callIds: [...last.callIds, callId] };
    return next;
  }
  next.push({ kind: 'approval', id: `ab_${callId}`, callIds: [callId] });
  return next;
}

export function upsertQuestionBlock(blocks: readonly TurnBlock[], callId: string): TurnBlock[] {
  if (blocks.some((b) => b.kind === 'question' && b.callIds.includes(callId))) {
    return blocks as TurnBlock[];
  }
  const next = blocks.slice();
  const lastIdx = next.length - 1;
  const last = lastIdx >= 0 ? next[lastIdx] : undefined;
  if (last?.kind === 'question') {
    next[lastIdx] = { ...last, callIds: [...last.callIds, callId] };
    return next;
  }
  next.push({ kind: 'question', id: `qb_${callId}`, callIds: [callId] });
  return next;
}

export function upsertSurfaceBlock(blocks: readonly TurnBlock[], surfaceId: string): TurnBlock[] {
  if (blocks.some((b) => b.kind === 'surface' && b.surfaceIds.includes(surfaceId))) {
    return blocks as TurnBlock[];
  }
  const next = blocks.slice();
  const lastIdx = next.length - 1;
  const last = lastIdx >= 0 ? next[lastIdx] : undefined;
  if (last?.kind === 'surface') {
    next[lastIdx] = { ...last, surfaceIds: [...last.surfaceIds, surfaceId] };
    return next;
  }
  next.push({ kind: 'surface', id: `sb_${surfaceId}`, surfaceIds: [surfaceId] });
  return next;
}

export function ensureTodoBlock(blocks: readonly TurnBlock[], turnId: string): TurnBlock[] {
  if (blocks.some((b) => b.kind === 'todo')) {
    return blocks as TurnBlock[];
  }
  return [...blocks, { kind: 'todo', id: `todo_${turnId}` }];
}

export function appendProseToBlocks(
  blocks: readonly TurnBlock[],
  itemId: string,
  delta: string
): TurnBlock[] {
  const next = finalizeRunningTraceGroups(blocks, { collapse: true, dropEmpty: true });
  const lastIdx = next.length - 1;
  const last = lastIdx >= 0 ? next[lastIdx] : undefined;
  if (last?.kind === 'prose') {
    const nextText = last.id === itemId ? last.text + delta : joinProseText(last.text, delta);
    next[lastIdx] = { ...last, text: nextText };
    return next;
  }
  next.push({ kind: 'prose', id: itemId, text: delta });
  return next;
}

export function findTraceStepInBlocks(
  blocks: readonly TurnBlock[],
  stepId: string
): TraceStepItem | undefined {
  for (const block of blocks) {
    if (block.kind !== 'trace') continue;
    const found = block.steps.find((st) => st.id === stepId);
    if (found) return found;
  }
  return undefined;
}

export function updateTraceStepInBlocks(
  blocks: readonly TurnBlock[],
  stepId: string,
  updater: (step: TraceStepItem) => TraceStepItem
): TurnBlock[] {
  let changed = false;
  const next = blocks.map((block) => {
    if (block.kind !== 'trace') return block;
    const idx = block.steps.findIndex((st) => st.id === stepId);
    if (idx < 0) return block;
    changed = true;
    const nextSteps = block.steps.slice();
    nextSteps[idx] = updater(nextSteps[idx]!);
    const nextSummary = block.running
      ? deriveSmartWorkDirection(nextSteps, block.focus) ?? block.summary
      : summarizeTraceSteps(nextSteps);
    return {
      ...block,
      steps: nextSteps,
      summary: nextSummary,
    };
  });
  return changed ? next : (blocks as TurnBlock[]);
}

export function getAllTraceStepsFromBlocks(blocks: readonly TurnBlock[]): TraceStepItem[] {
  const steps: TraceStepItem[] = [];
  for (const block of blocks) {
    if (block.kind === 'trace') {
      steps.push(...block.steps);
    }
  }
  return steps;
}

function formatTargetLabel(toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'run_command') {
    const cmd = String(args.command ?? '');
    return args.background === true ? `[后台] ${cmd}` : cmd;
  }
  if (toolName === 'list_background_tasks') return '全部后台任务';
  if (toolName === 'check_background_task') return String(args.taskId ?? '');
  if (toolName === 'stop_background_task') return String(args.taskId ?? '');
  if (toolName === 'search_web') return String(args.query ?? '');
  if (toolName === 'scrape_web') return String(args.url ?? '');
  if (toolName === 'ask_user_question' || toolName === 'render_chart' || toolName === 'render_widget') {
    return typeof args.title === 'string' && args.title.trim() ? args.title.trim() : toolName;
  }
  if (typeof args.path === 'string') return `${toolName} · ${args.path}`;
  return toolName;
}

/** Extracts the plain Markdown prose content from a rendered turn for copy or quote reply. */
export function formatTurnProseForCopy(turn: ChatTurn): string {
  const parts: string[] = [];
  if (turn.proseParagraphs) parts.push(...turn.proseParagraphs);
  if (turn.proseHeading) parts.push(`## ${turn.proseHeading}`);
  if (turn.proseBullets) {
    parts.push(...turn.proseBullets.map((b) => `- **${b.bold}**：${b.body}`));
  }
  const blockProse = (turn.blocks ?? [])
    .filter((b): b is Extract<typeof b, { kind: 'prose' }> => b.kind === 'prose')
    .map((b) => b.text)
    .filter((t) => t.length > 0);
  if (blockProse.length > 0) {
    parts.push(blockProse.join('\n\n'));
  } else if (turn.streamChunks?.length) {
    parts.push(turn.streamChunks.join(''));
  }
  return parts.join('\n\n');
}

/** Normalizes excessive blank lines and clips quoted text cleanly with an ellipsis. */
export function buildQuoteExcerpt(raw: string, maxChars: number): string {
  const normalized = raw
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!normalized) return '';
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/** Converts persisted `ConversationItem[]` back into renderer `ChatTurn[]`. */
export function conversationItemsToTurns(items: ConversationItem[]): ChatTurn[] {
  const turns: ChatTurn[] = [];
  let current: ChatTurn | null = null;
  let pendingLeadingCompactions: CompactionBannerState[] = [];

  const finalizeCurrentBlocks = (turn: ChatTurn | null) => {
    if (!turn?.blocks) return;
    turn.blocks = turn.blocks
      .filter((b) => !(b.kind === 'trace' && countRealTraceSteps(b.steps) === 0))
      .map((b) =>
        b.kind === 'trace'
          ? {
              ...b,
              running: false,
              open: false,
              userToggled: false,
              summary: b.steps.length > 0 ? summarizeTraceSteps(b.steps) : b.summary,
            }
          : b
      );
    turn.traceSteps = getAllTraceStepsFromBlocks(turn.blocks);
    if (turn.traceSteps.length > 0) {
      turn.traceSummary = summarizeTraceSteps(turn.traceSteps);
    }
    turn.traceOpen = false;
    turn.traceRunning = false;
  };

  for (const item of items) {
    if (item.type === 'compaction') {
      const banner: CompactionBannerState = {
        id: item.id,
        summaryText: item.summaryText,
        tokensBefore: item.tokensBefore,
        tokensAfter: item.tokensAfter,
        compactedTurns: item.compactedTurns,
        strategy: item.strategy,
        automatic: item.automatic,
        createdAt: item.createdAt,
      };
      if (current) {
        current.compactionsAfter = [...(current.compactionsAfter ?? []), banner];
      } else {
        pendingLeadingCompactions.push(banner);
      }
      continue;
    }

    if (item.type === 'user_message') {
      finalizeCurrentBlocks(current);
      current = {
        id: item.turnId,
        userText: item.text,
        attachments: item.attachments && item.attachments.length > 0 ? item.attachments : undefined,
        quotedReply: item.quotedReply,
        timestamp: new Date(item.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        traceSteps: [],
        blocks: [],
        approvals: [],
        questions: [],
        interactiveSurfaces: [],
        streamChunks: [],
        status: 'completed',
        compactionsBefore: pendingLeadingCompactions.length > 0 ? pendingLeadingCompactions : undefined,
      };
      pendingLeadingCompactions = [];
      turns.push(current);
      continue;
    }

    if (!current) continue;

    if (item.type === 'reasoning' && item.text) {
      const step: TraceStepItem = {
        id: item.id,
        kind: 'reasoning',
        label: '思考过程',
        detail: item.text,
        status: 'done',
        durationMs: item.durationMs,
        durationLabel: formatCompactDuration(item.durationMs),
      };
      const ensured = ensureOpenTraceGroup(current.blocks ?? [], item.id, {
        open: false,
        running: false,
      });
      const grp = ensured.blocks[ensured.groupIndex] as TraceGroupBlock;
      const nextSteps = [...grp.steps, step];
      ensured.blocks[ensured.groupIndex] = {
        ...grp,
        steps: nextSteps,
        summary: summarizeTraceSteps(nextSteps),
        open: false,
        running: false,
      };
      current.blocks = ensured.blocks;
      current.traceSteps = [...(current.traceSteps ?? []), step];
      current.traceSummary = summarizeTraceSteps(current.traceSteps);
      current.traceOpen = false;
    } else if (item.type === 'tool_call') {
      const parsedArgs = parseArgsSafe(item.argumentsJson);
      if (item.toolName === 'update_focus') {
        const focusNorm = normalizeFocusUpdate(parsedArgs);
        if (focusNorm.ok) {
          current.currentFocus = focusNorm.value.focus;
          const focusStep: TraceStepItem = {
            id: item.callId,
            kind: 'focus',
            toolName: 'update_focus',
            label: focusNorm.value.focus,
            status: 'done',
          };
          const ensured = ensureOpenTraceGroup(current.blocks ?? [], item.callId, {
            open: false,
            running: false,
          });
          const grp = ensured.blocks[ensured.groupIndex] as TraceGroupBlock;
          const nextSteps = [...grp.steps, focusStep];
          ensured.blocks[ensured.groupIndex] = {
            ...grp,
            focus: focusNorm.value.focus,
            steps: nextSteps,
            summary: summarizeTraceSteps(nextSteps),
            open: false,
            running: false,
          };
          current.blocks = ensured.blocks;
          current.traceSteps = [...(current.traceSteps ?? []), focusStep];
          current.traceSummary = summarizeTraceSteps(current.traceSteps);
          current.traceOpen = false;
        }
        continue;
      }
      if (item.toolName === 'update_todos') {
        const todoNorm = normalizeTodoListSpec(parsedArgs);
        if (todoNorm.ok) {
          current.todoList = todoNorm.value;
          current.blocks = ensureTodoBlock(current.blocks ?? [], current.id);
        }
        continue;
      }
      const fullCommand =
        item.toolName === 'run_command' && typeof parsedArgs.command === 'string'
          ? parsedArgs.command.trim()
          : undefined;
      const inputPreview = formatToolInputPreview(item.toolName, parsedArgs);
      const targetLabel =
        item.toolName === 'run_command'
          ? fullCommand
          : item.toolName === 'check_background_task' || item.toolName === 'stop_background_task'
            ? typeof parsedArgs.taskId === 'string' && parsedArgs.taskId.trim()
              ? parsedArgs.taskId.trim()
              : undefined
            : item.toolName === 'list_background_tasks'
              ? undefined
              : item.toolName === 'ask_user_question' ||
                  item.toolName === 'render_chart' ||
                  item.toolName === 'render_widget'
                ? typeof parsedArgs.title === 'string' && parsedArgs.title.trim()
                  ? parsedArgs.title.trim()
                  : undefined
                : typeof parsedArgs.path === 'string'
                  ? parsedArgs.path
                  : typeof parsedArgs.pattern === 'string'
                    ? parsedArgs.pattern
                    : typeof parsedArgs.query === 'string'
                      ? parsedArgs.query
                      : undefined;
      let stepLabel = item.summaryLabel ?? `调用工具 ${item.toolName}`;
      // Retroactively add ellipsis for legacy saved records truncated without `…`
      if (
        fullCommand &&
        !stepLabel.endsWith('…') &&
        stepLabel.startsWith('执行命令 ') &&
        stepLabel.slice('执行命令 '.length).length < fullCommand.length
      ) {
        stepLabel = `${stepLabel}…`;
      }
      const isErrorOrInterrupted = item.status !== 'completed';
      const fallbackDetail =
        item.status === 'cancelled' ||
        item.status === 'running' ||
        item.status === 'awaiting_approval' ||
        item.status === 'streaming_args'
          ? '工具调用已中断，未完成执行。'
          : undefined;
      const toolStep: TraceStepItem = {
        id: item.callId,
        kind: 'tool',
        toolName: item.toolName,
        targetLabel,
        label: stepLabel,
        fullCommand,
        inputPreview,
        detail: fallbackDetail,
        status: isErrorOrInterrupted ? 'error' : 'done',
        durationMs: item.durationMs,
        durationLabel: formatCompactDuration(item.durationMs),
        sandboxed: item.sandboxed,
        sandboxBackend: item.sandboxBackend,
        filePills: item.artifactId ? [{ label: item.artifactId, artifactId: item.artifactId }] : undefined,
        parallelGroupId: item.parallelGroupId,
        parallelBatchSize: item.parallelBatchSize,
        backgroundTaskId: item.backgroundTaskId,
      };
      const ensured = ensureOpenTraceGroup(current.blocks ?? [], item.callId, {
        open: false,
        running: false,
      });
      const grp = ensured.blocks[ensured.groupIndex] as TraceGroupBlock;
      const nextSteps = [...grp.steps, toolStep];
      ensured.blocks[ensured.groupIndex] = {
        ...grp,
        steps: nextSteps,
        summary: summarizeTraceSteps(nextSteps),
        open: false,
        running: false,
      };
      current.blocks = ensured.blocks;
      current.traceSteps = [...(current.traceSteps ?? []), toolStep];

      if (item.approvalAudit) {
        const isAuto = item.approvalAudit.decision === 'auto_approved';
        current.approvals = [
          ...(current.approvals ?? []),
          {
            id: `hist_${item.callId}`,
            callId: item.callId,
            toolName: item.toolName,
            riskLevel: item.riskLevel ?? 'command_sensitive',
            command: formatTargetLabel(item.toolName, parsedArgs),
            reason: item.approvalAudit.reason,
            args: parsedArgs,
            sandboxPlanned: item.sandboxed,
            sandboxBackend: item.sandboxBackend,
            phase: isAuto ? 'auto_approved' : 'resolved',
            decision: item.approvalAudit.decision,
            resolutionSource: item.approvalAudit.source,
            feedback: item.approvalAudit.feedback,
            bypassSandbox: item.approvalAudit.bypassSandbox,
            bypassSandboxRequested: item.approvalAudit.bypassSandboxRequested,
            bypassSandboxReason: item.approvalAudit.bypassSandboxReason,
            decisionModel:
              item.approvalAudit.modelName !== undefined
                ? {
                    verdict: isAuto ? 'approve' : 'ask',
                    confidence: item.approvalAudit.confidence ?? 0,
                    riskCategory: 'recorded',
                    reason: item.approvalAudit.reason ?? '',
                    modelId: item.approvalAudit.modelName,
                    modelName: item.approvalAudit.modelName,
                    latencyMs: 0,
                  }
                : undefined,
          },
        ];
        current.blocks = upsertApprovalBlock(current.blocks, item.callId);
      }

      current.traceSummary = summarizeTraceSteps(current.traceSteps);
      current.traceOpen = false;

      if (item.status === 'completed') {
        if (item.fileChange) {
          current.fileChanges = upsertTurnFileChange(current.fileChanges, item.fileChange);
        } else if (
          (item.toolName === 'write_file' || item.toolName === 'edit_file') &&
          typeof parsedArgs.path === 'string' &&
          parsedArgs.path.trim()
        ) {
          current.fileChanges = upsertTurnFileChange(current.fileChanges, {
            path: parsedArgs.path.trim(),
            changeType: item.toolName === 'write_file' ? 'created' : 'modified',
            addedLines: 0,
            removedLines: 0,
            artifactId: item.artifactId,
          });
        }
      }

      if (item.toolName === 'ask_user_question') {
        const qNorm = normalizeAskQuestionSpec(parsedArgs);
        if (qNorm.ok) {
          current.questions = [
            ...(current.questions ?? []),
            {
              id: `hist_q_${item.callId}`,
              callId: item.callId,
              spec: qNorm.value,
              phase: item.status === 'awaiting_input' ? 'pending' : 'resolved',
              resolution:
                item.status === 'cancelled'
                  ? { status: 'cancelled', answers: [] }
                  : undefined,
            },
          ];
          current.blocks = upsertQuestionBlock(current.blocks, item.callId);
        }
      } else if (
        (item.toolName === 'render_chart' || item.toolName === 'render_widget') &&
        item.status === 'completed'
      ) {
        const safeCallId = item.callId.replace(/[^a-zA-Z0-9_-]/g, '_');
        const placement: 'before_prose' | 'after_prose' =
          (current.streamChunks ?? []).join('').trim().length > 0 ? 'after_prose' : 'before_prose';
        if (item.toolName === 'render_chart') {
          const chartNorm = normalizeChartSpec(parsedArgs);
          if (chartNorm.ok) {
            const artId = item.artifactId ?? `chart_${safeCallId}`;
            const existing = current.interactiveSurfaces ?? [];
            if (!existing.some((s) => s.id === artId)) {
              current.interactiveSurfaces = [
                ...existing,
                {
                  id: artId,
                  callId: item.callId,
                  kind: 'chart',
                  placement,
                  chartSpec: chartNorm.value,
                },
              ];
            }
            current.blocks = upsertSurfaceBlock(current.blocks, artId);
          }
        } else {
          const widgetNorm = normalizeWidgetSpec(parsedArgs);
          if (widgetNorm.ok) {
            const artId = item.artifactId ?? `widget_${safeCallId}`;
            const existing = current.interactiveSurfaces ?? [];
            if (!existing.some((s) => s.id === artId)) {
              current.interactiveSurfaces = [
                ...existing,
                {
                  id: artId,
                  callId: item.callId,
                  kind: 'widget',
                  placement,
                  widgetSpec: widgetNorm.value,
                },
              ];
            }
            current.blocks = upsertSurfaceBlock(current.blocks, artId);
          }
        }
      }
    } else if (item.type === 'tool_result') {
      // Attach persisted tool output onto the matching trace step so historical rows are expandable
      const steps = current.traceSteps ?? [];
      const targetStep = steps.find((st) => st.id === item.callId);
      if (targetStep && item.outputText) {
        const isWebTool =
          targetStep.toolName === 'search_web' || targetStep.toolName === 'scrape_web';
        const limit = isWebTool ? 32_000 : 8_000;
        const formattedDetail =
          item.outputText.length > limit
            ? `${item.outputText.slice(0, limit)}\n…（输出已截断）`
            : item.outputText;
        targetStep.detail = formattedDetail;
        if (item.isError) targetStep.status = 'error';
        if (current.blocks) {
          current.blocks = updateTraceStepInBlocks(current.blocks, item.callId, (st) => ({
            ...st,
            detail: formattedDetail,
            ...(item.isError ? { status: 'error' as const } : {}),
          }));
        }
      }
      if (item.toolName === 'ask_user_question' && current.questions) {
        const parsedRes = parseQuestionResolutionFromToolOutput(item.outputText);
        current.questions = current.questions.map((q) =>
          q.callId === item.callId
            ? {
                ...q,
                phase: 'resolved',
                resolution:
                  parsedRes ??
                  q.resolution ?? {
                    status: item.isError ? 'cancelled' : 'submitted',
                    answers: [],
                  },
              }
            : q
        );
      }
    } else if (item.type === 'assistant_message') {
      if (item.text) {
        const existing = current.streamChunks ?? [];
        if (existing.length > 0) {
          const prev = existing[existing.length - 1]!;
          const sep =
            prev.endsWith('\n\n') || item.text.startsWith('\n\n')
              ? ''
              : prev.endsWith('\n') || item.text.startsWith('\n')
                ? '\n'
                : '\n\n';
          current.streamChunks = sep ? [...existing, sep, item.text] : [...existing, item.text];
        } else {
          current.streamChunks = [item.text];
        }
        current.lastTextItemId = item.id;
        if (item.text.trim().length > 0) {
          current.blocks = appendProseToBlocks(current.blocks ?? [], item.id, item.text);
        }
      }
      if (item.status === 'error' && item.errorMessage) {
        current.status = 'error';
        current.errorMessage = item.errorMessage;
      }
    }
  }

  finalizeCurrentBlocks(current);
  return turns;
}
