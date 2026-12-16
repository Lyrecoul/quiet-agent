import {
  DEFAULT_BUILTIN_PROVIDERS,
  normalizeAskQuestionSpec,
  normalizeChartSpec,
  normalizeWidgetSpec,
  parseQuestionResolutionFromToolOutput,
  type ApprovalDecision,
  type AskUserQuestionSpec,
  type AttachmentItem,
  type ChartSpec,
  type ConversationItem,
  type DecisionModelAssessment,
  type ProviderConfig,
  type SandboxBackend,
  type ToolRiskLevel,
  type UserQuestionResolution,
  type WidgetSpec,
  type WorkspaceProject,
} from '@quiet-agent/core';

export interface TraceStepItem {
  id: string;
  kind?: 'reasoning' | 'tool';
  toolName?: string;
  targetLabel?: string;
  label: string;
  detail?: string;
  fullCommand?: string;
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

export function formatCompactDuration(ms?: number): string | undefined {
  if (!ms || ms <= 0) return undefined;
  if (ms < 1000) return `${Math.max(0.1, Number((ms / 1000).toFixed(1)))}s`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function summarizeTraceSteps(steps: readonly TraceStepItem[]): string {
  if (steps.length === 0) return '已完成思考';
  const totalMs = steps.reduce((sum, st) => sum + (st.durationMs ?? 0), 0);
  const dur = formatCompactDuration(totalMs);
  const toolCount = steps.filter(
    (st) => st.kind !== 'reasoning' && st.label !== '思考过程' && st.label !== '推理过程'
  ).length;
  if (toolCount === 0) {
    return dur ? `已思考 ${dur}` : '已完成思考';
  }
  return dur ? `已完成 ${steps.length} 步 · 耗时 ${dur}` : `已完成 ${steps.length} 步`;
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
  userText: string;
  attachments?: AttachmentItem[];
  timestamp: string;
  traceSummary?: string;
  traceRunning?: boolean;
  traceOpen?: boolean;
  traceSteps?: TraceStepItem[];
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

/** Converts persisted `ConversationItem[]` back into renderer `ChatTurn[]`. */
export function conversationItemsToTurns(items: ConversationItem[]): ChatTurn[] {
  const turns: ChatTurn[] = [];
  let current: ChatTurn | null = null;
  let pendingLeadingCompactions: CompactionBannerState[] = [];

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
      current = {
        id: item.turnId,
        userText: item.text,
        attachments: item.attachments && item.attachments.length > 0 ? item.attachments : undefined,
        timestamp: new Date(item.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        traceSteps: [],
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
      current.traceSteps = [
        ...(current.traceSteps ?? []),
        {
          id: item.id,
          kind: 'reasoning',
          label: '思考过程',
          detail: item.text,
          status: 'done',
          durationMs: item.durationMs,
          durationLabel: formatCompactDuration(item.durationMs),
        },
      ];
      current.traceSummary = summarizeTraceSteps(current.traceSteps);
      current.traceOpen = false;
    } else if (item.type === 'tool_call') {
      const parsedArgs = parseArgsSafe(item.argumentsJson);
      const fullCommand =
        item.toolName === 'run_command' && typeof parsedArgs.command === 'string'
          ? parsedArgs.command.trim()
          : undefined;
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
      current.traceSteps = [
        ...(current.traceSteps ?? []),
        {
          id: item.callId,
          kind: 'tool',
          toolName: item.toolName,
          targetLabel,
          label: stepLabel,
          fullCommand,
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
        },
      ];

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
      }

      current.traceSummary = summarizeTraceSteps(current.traceSteps);
      current.traceOpen = false;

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
        targetStep.detail =
          item.outputText.length > limit
            ? `${item.outputText.slice(0, limit)}\n…（输出已截断）`
            : item.outputText;
        if (item.isError) targetStep.status = 'error';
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
    } else if (item.type === 'assistant_message' && item.text) {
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
      if (item.status === 'error' && item.errorMessage) {
        current.status = 'error';
        current.errorMessage = item.errorMessage;
      }
    }
  }

  return turns;
}
