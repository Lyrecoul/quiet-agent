import {
  DEFAULT_BUILTIN_PROVIDERS,
  type ApprovalDecision,
  type AttachmentItem,
  type ConversationItem,
  type DecisionModelAssessment,
  type ProviderConfig,
  type SandboxBackend,
  type ToolRiskLevel,
  type WorkspaceProject,
} from '@quiet-agent/core';

export interface TraceStepItem {
  id: string;
  label: string;
  detail?: string;
  fullCommand?: string;
  status: 'running' | 'done' | 'error';
  durationLabel?: string;
  sandboxed?: boolean;
  sandboxBackend?: SandboxBackend;
  filePills?: { label: string; artifactId: string }[];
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
  decisionModel?: DecisionModelAssessment;
  phase: 'evaluating' | 'pending' | 'resolved' | 'auto_approved';
  evaluatingModelName?: string;
  decision?: ApprovalDecision | 'auto_approved';
  resolutionSource?: 'user' | 'decision_model' | 'rule';
  feedback?: string;
  bypassSandbox?: boolean;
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
  if (toolName === 'run_command') return String(args.command ?? '');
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
          label: '思考过程',
          detail: item.text,
          status: 'done',
          durationLabel: item.durationMs ? `${(item.durationMs / 1000).toFixed(2)}s` : undefined,
        },
      ];
      current.traceSummary = '已完成思考';
      current.traceOpen = false;
    } else if (item.type === 'tool_call') {
      const parsedArgs = parseArgsSafe(item.argumentsJson);
      const fullCommand =
        item.toolName === 'run_command' && typeof parsedArgs.command === 'string'
          ? parsedArgs.command.trim()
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
      current.traceSteps = [
        ...(current.traceSteps ?? []),
        {
          id: item.callId,
          label: stepLabel,
          fullCommand,
          status: item.status === 'failed' || item.status === 'rejected' ? 'error' : 'done',
          durationLabel: item.durationMs ? `${(item.durationMs / 1000).toFixed(2)}s` : undefined,
          sandboxed: item.sandboxed,
          sandboxBackend: item.sandboxBackend,
          filePills: item.artifactId ? [{ label: item.artifactId, artifactId: item.artifactId }] : undefined,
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
            resolutionSource:
              item.approvalAudit.source === 'policy' ? 'rule' : item.approvalAudit.source,
            feedback: item.approvalAudit.feedback,
            bypassSandbox: item.approvalAudit.bypassSandbox,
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

      const toolCount = current.traceSteps.filter(
        (s) => s.label !== '思考过程' && s.label !== '推理过程'
      ).length;
      current.traceSummary = toolCount > 0 ? `已完成思考 · 调用 ${toolCount} 项工具` : '已完成思考';
      current.traceOpen = false;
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
