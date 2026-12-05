import {
  DEFAULT_BUILTIN_PROVIDERS,
  type ApprovalDecision,
  type ConversationItem,
  type ProviderConfig,
  type WorkspaceProject,
} from '@quiet-agent/core';

export interface TraceStepItem {
  id: string;
  label: string;
  detail?: string;
  status: 'running' | 'done' | 'error';
  durationLabel?: string;
  filePills?: { label: string; artifactId: string }[];
}

export interface ApprovalItemState {
  id: string;
  runId?: string;
  command: string;
  reason?: string;
  decision?: ApprovalDecision;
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

export interface ChatTurn {
  id: string;
  userText: string;
  timestamp: string;
  traceSummary?: string;
  traceRunning?: boolean;
  traceOpen?: boolean;
  traceSteps?: TraceStepItem[];
  approval?: ApprovalItemState;
  proseParagraphs?: string[];
  proseHeading?: string;
  proseBullets?: { bold: string; body: string }[];
  table?: EditorialTableContent;
  codeBlock?: CodeBlockContent;
  mermaid?: MermaidBlockContent;
  streamChunks?: string[];
  waterfall?: boolean;
  status: 'streaming' | 'completed' | 'cancelled' | 'error';
  errorMessage?: string;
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

/** Converts persisted `ConversationItem[]` back into renderer `ChatTurn[]`. */
export function conversationItemsToTurns(items: ConversationItem[]): ChatTurn[] {
  const turns: ChatTurn[] = [];
  let current: ChatTurn | null = null;

  for (const item of items) {
    if (item.type === 'user_message') {
      current = {
        id: item.turnId,
        userText: item.text,
        timestamp: new Date(item.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        traceSteps: [],
        streamChunks: [],
        status: 'completed',
      };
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
      current.traceSteps = [
        ...(current.traceSteps ?? []),
        {
          id: item.callId,
          label: item.summaryLabel ?? `调用工具 ${item.toolName}`,
          status: item.status === 'failed' || item.status === 'rejected' ? 'error' : 'done',
          durationLabel: item.durationMs ? `${(item.durationMs / 1000).toFixed(2)}s` : undefined,
          filePills: item.artifactId ? [{ label: item.artifactId, artifactId: item.artifactId }] : undefined,
        },
      ];
      const toolCount = current.traceSteps.filter((s) => s.label !== '思考过程').length;
      current.traceSummary = `已完成思考 · 调用 ${toolCount} 项工具`;
      current.traceOpen = false;
    } else if (item.type === 'assistant_message' && item.text) {
      current.streamChunks = [...(current.streamChunks ?? []), item.text];
      if (item.status === 'error' && item.errorMessage) {
        current.status = 'error';
        current.errorMessage = item.errorMessage;
      }
    }
  }

  return turns;
}
