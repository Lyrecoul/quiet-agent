import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  Compass,
  FilePenLine,
  FilePlus2,
  FileText,
  FolderOpen,
  Globe,
  HelpCircle,
  ListTodo,
  MessageSquare,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import type { ApprovalDecision, ApprovalResolution, ToolRiskLevel } from '@quiet-agent/core';
import type { ApprovalItemState } from '../data/seedData';
import { HighlightedCode } from './HighlightedCode';

interface ApprovalCardProps {
  approval: ApprovalItemState;
  onResolve: (resolution: ApprovalResolution) => void;
  /** Optional queue indicator when multiple pending approvals are active simultaneously. */
  queueLabel?: string;
}

interface ApprovalStackProps {
  approvals: ApprovalItemState[];
  onResolve: (approvalId: string, resolution: ApprovalResolution) => void;
}

type HistoryFilter = 'all' | 'manual' | 'auto' | 'rejected';

const TOOL_META: Record<string, { label: string; shortVerb: string; icon: typeof Terminal }> = {
  run_command: { label: '执行终端命令', shortVerb: '运行', icon: Terminal },
  write_file: { label: '写入文件', shortVerb: '写入', icon: FilePlus2 },
  edit_file: { label: '编辑文件', shortVerb: '编辑', icon: FilePenLine },
  read_file: { label: '读取文件', shortVerb: '读取', icon: FileText },
  list_dir: { label: '列出目录', shortVerb: '列出目录', icon: FolderOpen },
  grep_search: { label: '检索工作区', shortVerb: '检索', icon: Search },
  search_web: { label: '联网搜索', shortVerb: '联网搜索', icon: Globe },
  scrape_web: { label: '抓取网页', shortVerb: '抓取网页', icon: FileText },
  ask_user_question: { label: '向用户提问', shortVerb: '提问', icon: HelpCircle },
  render_chart: { label: '生成交互图表', shortVerb: '绘图', icon: BarChart3 },
  render_widget: { label: '生成交互微件', shortVerb: '微件', icon: SlidersHorizontal },
  update_focus: { label: '更新工作方向', shortVerb: '方向', icon: Compass },
  update_todos: { label: '更新任务清单', shortVerb: '清单', icon: ListTodo },
  list_background_tasks: { label: '列出后台任务', shortVerb: '后台列表', icon: ListTodo },
  check_background_task: { label: '查看后台输出', shortVerb: '查看后台', icon: Activity },
  stop_background_task: { label: '停止后台任务', shortVerb: '停止后台', icon: Square },
};

const RISK_META: Record<ToolRiskLevel, { label: string; tone: 'neutral' | 'warn' | 'danger' }> = {
  interactive: { label: '界面交互', tone: 'neutral' },
  read: { label: '只读', tone: 'neutral' },
  write: { label: '工作区写入', tone: 'warn' },
  command_safe: { label: '安全命令', tone: 'neutral' },
  command_sensitive: { label: '敏感命令', tone: 'danger' },
  network: { label: '网络操作', tone: 'warn' },
};

const RISK_FLAG_LABELS: Record<string, string> = {
  destructive_rm: '破坏性删除',
  privilege_escalation: '权限提升',
  git_force_push: '强制推送',
  git_hard_reset: '硬重置仓库',
  git_clean: '清理未跟踪文件',
  disk_format: '磁盘格式化',
  raw_disk_write: '底层磁盘写入',
  system_power: '系统关机/重启',
  unsafe_chmod: '宽泛权限修改',
  recursive_chown: '递归修改属主',
  pipe_to_shell: '管道直跑脚本',
  shell_eval: '动态执行 eval',
  find_exec_or_delete: 'find 删除/执行',
  shell_chain: '含链式/管道/重定向',
  sensitive_path: '涉及敏感路径',
  network: '涉及外网访问',
  registry_mutation: '修改注册表',
  sandbox_bypass_requested: '申请沙盒外运行',
};

const HARD_BLOCK_FLAGS = new Set([
  'destructive_rm',
  'privilege_escalation',
  'git_force_push',
  'git_hard_reset',
  'git_clean',
  'disk_format',
  'raw_disk_write',
  'system_power',
  'unsafe_chmod',
  'recursive_chown',
  'pipe_to_shell',
  'shell_eval',
  'find_exec_or_delete',
  'registry_mutation',
]);

const DECISION_LABELS: Record<ApprovalDecision | 'auto_approved', string> = {
  reject: '已拒绝执行',
  allow_once: '已允许一次',
  allow_session: '本会话已放行',
  allow_always: '已记住永久规则',
  auto_approved: '已自动放行',
};

const COMPACT_DECISION_LABELS: Record<ApprovalDecision | 'auto_approved', string> = {
  reject: '已拒绝',
  allow_once: '允许一次',
  allow_session: '会话放行',
  allow_always: '永久规则',
  auto_approved: '自动放行',
};

function truncateLines(text: string, maxLines: number): { preview: string; truncated: boolean; totalLines: number } {
  const lines = text.split('\n');
  if (lines.length <= maxLines) {
    return { preview: text, truncated: false, totalLines: lines.length };
  }
  return {
    preview: lines.slice(0, maxLines).join('\n'),
    truncated: true,
    totalLines: lines.length,
  };
}

function getFullCommandOrTarget(approval: ApprovalItemState): string {
  if (approval.toolName === 'run_command' && typeof approval.args?.command === 'string') {
    return approval.args.command.trim();
  }
  if (typeof approval.args?.path === 'string' && approval.args.path.trim()) {
    return approval.args.path.trim();
  }
  const raw = approval.command.trim();
  const redundantPrefix = `${approval.toolName} · `;
  if (raw.startsWith(redundantPrefix)) {
    return raw.slice(redundantPrefix.length).trim();
  }
  return raw;
}

function formatSingleLineTarget(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const lines = trimmed.split(/\r?\n/);
  const first = lines[0]!.trim();
  return lines.length > 1 ? `${first} …` : first;
}

function getResolvedStatusMeta(approval: ApprovalItemState, compact = false): {
  isRejected: boolean;
  isAutoDm: boolean;
  isAutoRule: boolean;
  isAutoPolicy: boolean;
  label: string;
  tone: 'danger' | 'accent' | 'success';
} {
  const isRejected = approval.decision === 'reject';
  const isAutoDm = approval.phase === 'auto_approved' && approval.resolutionSource === 'decision_model';
  const isAutoRule = approval.phase === 'auto_approved' && approval.resolutionSource === 'rule';
  const isAutoPolicy = approval.phase === 'auto_approved' && approval.resolutionSource === 'policy';

  let label: string;
  if (isAutoDm) {
    const pct = approval.decisionModel?.confidence
      ? ` ${Math.round(approval.decisionModel.confidence * 100)}%`
      : '';
    label = compact ? `AI 放行${pct}` : `决策模型放行${pct ? ` ·${pct}` : ''}`;
  } else if (isAutoRule) {
    label = compact ? '规则放行' : '规则自动放行';
  } else if (isAutoPolicy) {
    label = compact ? '自动放行' : '权限策略自动放行';
  } else if (approval.decision) {
    label = compact ? COMPACT_DECISION_LABELS[approval.decision] : DECISION_LABELS[approval.decision];
  } else {
    label = '已处理';
  }

  return {
    isRejected,
    isAutoDm,
    isAutoRule,
    isAutoPolicy,
    label,
    tone: isRejected ? 'danger' : isAutoDm ? 'accent' : 'success',
  };
}

function ApprovalAuditDetails({ approval }: { approval: ApprovalItemState }) {
  const fullTarget = getFullCommandOrTarget(approval);
  const isCommand = approval.toolName === 'run_command';
  const showCommandBlock = isCommand && Boolean(fullTarget);

  return (
    <div className="approval-history-detail-card">
      {showCommandBlock && (
        <div className="approval-history-cmd-block">
          <span className="trace-cmd-prompt mono">$</span>
          <HighlightedCode code={fullTarget} language="bash" className="trace-cmd-code" />
        </div>
      )}
      <div className="approval-history-meta-list">
        {!showCommandBlock && fullTarget && (
          <div className="approval-meta-line">
            <span className="approval-meta-k">执行目标</span>
            <span className="approval-cmd mono">{fullTarget}</span>
          </div>
        )}
        {isCommand && (
          <div className="approval-meta-line">
            <span className="approval-meta-k">运行环境</span>
            <span>
              {approval.bypassSandbox
                ? '沙盒外（宿主机直跑）'
                : approval.sandboxPlanned
                  ? approval.bypassSandboxRequested && approval.decision !== 'reject'
                    ? `隔离沙盒 · ${approval.sandboxBackend ?? 'os'}（已改为沙盒内执行）`
                    : `隔离沙盒 · ${approval.sandboxBackend ?? 'os'}`
                  : '宿主机'}
            </span>
          </div>
        )}
        {approval.bypassSandboxRequested && (
          <div className="approval-meta-line">
            <span className="approval-meta-k">沙盒申请</span>
            <span>{approval.bypassSandboxReason || 'Agent 申请在沙盒外执行'}</span>
          </div>
        )}
        {approval.reason && (
          <div className="approval-meta-line">
            <span className="approval-meta-k">策略说明</span>
            <span>{approval.reason}</span>
          </div>
        )}
        {approval.decisionModel && (
          <div className="approval-meta-line">
            <span className="approval-meta-k">决策模型</span>
            <span>
              {approval.decisionModel.modelName}
              {approval.decisionModel.confidence > 0
                ? `（置信度 ${Math.round(approval.decisionModel.confidence * 100)}%）`
                : ''}
              {approval.decisionModel.reason ? ` · ${approval.decisionModel.reason}` : ''}
            </span>
          </div>
        )}
        {approval.feedback && (
          <div className="approval-meta-line">
            <span className="approval-meta-k">拒绝说明</span>
            <span>{approval.feedback}</span>
          </div>
        )}
      </div>
    </div>
  );
}

const ApprovalHistoryRow = memo(function ApprovalHistoryRow({
  approval,
  isExpanded,
  onToggle,
}: {
  approval: ApprovalItemState;
  isExpanded: boolean;
  onToggle: (id: string) => void;
}) {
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

  const meta = TOOL_META[approval.toolName] ?? {
    label: `调用工具 ${approval.toolName}`,
    shortVerb: approval.toolName,
    icon: ShieldAlert,
  };
  const status = getResolvedStatusMeta(approval, true);
  const fullTarget = getFullCommandOrTarget(approval);
  const singleLineTarget = formatSingleLineTarget(fullTarget);

  return (
    <div
      className={`approval-history-item${isExpanded ? ' is-expanded' : ''}${
        status.isRejected ? ' is-rejected' : ''
      }`}
    >
      <button
        type="button"
        className="approval-history-row"
        aria-expanded={isExpanded}
        onClick={() => onToggle(approval.id)}
      >
        <span className="approval-history-row-left">
          {status.isRejected ? (
            <X size={12.5} strokeWidth={2} className="approval-status-ico danger" />
          ) : status.isAutoDm ? (
            <Sparkles size={12.5} strokeWidth={1.7} className="approval-status-ico accent" />
          ) : (
            <Check size={12.5} strokeWidth={2} className="approval-status-ico success" />
          )}
          <span className="approval-history-verb">{meta.shortVerb}</span>
          {singleLineTarget && (
            <span
              className="approval-history-target approval-cmd mono truncate"
              title={fullTarget}
            >
              {singleLineTarget}
            </span>
          )}
        </span>
        <span className="approval-history-row-right">
          {approval.toolName === 'run_command' && approval.bypassSandbox && (
            <span className="approval-history-env warn">沙盒外</span>
          )}
          <span className={`approval-history-status ${status.tone}`}>{status.label}</span>
          <ChevronRight
            size={12}
            strokeWidth={1.6}
            className={`approval-history-row-chevron${isExpanded ? ' open' : ''}`}
          />
        </span>
      </button>

      <div className="approval-history-detail-shell" aria-hidden={!isExpanded}>
        <div className="approval-history-detail-inner">
          {renderBody && (
            <div className="approval-history-detail-pad">
              <ApprovalAuditDetails approval={approval} />
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

const ApprovalHistoryBlock = memo(function ApprovalHistoryBlock({
  approvals,
}: {
  approvals: ApprovalItemState[];
}) {
  const [open, setOpen] = useState(false);
  const [renderContent, setRenderContent] = useState(false);
  const [filter, setFilter] = useState<HistoryFilter>('all');
  const [expandedRows, setExpandedRows] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (open) {
      setRenderContent(true);
      return;
    }
    if (!renderContent) return;
    const timer = setTimeout(() => setRenderContent(false), 280);
    return () => clearTimeout(timer);
  }, [open, renderContent]);

  const stats = useMemo(() => {
    let manualApproved = 0;
    let autoApproved = 0;
    let rejected = 0;
    let autoDm = 0;
    for (const item of approvals) {
      if (item.decision === 'reject') {
        rejected += 1;
      } else if (item.phase === 'auto_approved') {
        autoApproved += 1;
        if (item.resolutionSource === 'decision_model') autoDm += 1;
      } else {
        manualApproved += 1;
      }
    }
    return { manualApproved, autoApproved, rejected, autoDm };
  }, [approvals]);

  const categoryCount =
    (stats.manualApproved > 0 ? 1 : 0) +
    (stats.autoApproved > 0 ? 1 : 0) +
    (stats.rejected > 0 ? 1 : 0);

  const showFilters = approvals.length >= 5 && categoryCount >= 2;

  const activeFilter: HistoryFilter =
    !showFilters ||
    (filter === 'manual' && stats.manualApproved === 0) ||
    (filter === 'auto' && stats.autoApproved === 0) ||
    (filter === 'rejected' && stats.rejected === 0)
      ? 'all'
      : filter;

  const visibleApprovals = useMemo(() => {
    if (activeFilter === 'all') return approvals;
    if (activeFilter === 'rejected') return approvals.filter((a) => a.decision === 'reject');
    if (activeFilter === 'auto') {
      return approvals.filter((a) => a.decision !== 'reject' && a.phase === 'auto_approved');
    }
    return approvals.filter((a) => a.decision !== 'reject' && a.phase !== 'auto_approved');
  }, [approvals, activeFilter]);

  const handleToggleRow = useCallback((id: string) => {
    setExpandedRows((prev) => ({
      ...prev,
      [id]: !prev[id],
    }));
  }, []);

  if (approvals.length === 0) return null;

  // Single resolved item: 1-line whisper-quiet toggle that opens its audit detail directly (1 click)
  if (approvals.length === 1) {
    const single = approvals[0]!;
    const meta = TOOL_META[single.toolName] ?? {
      label: `调用工具 ${single.toolName}`,
      shortVerb: single.toolName,
      icon: ShieldAlert,
    };
    const status = getResolvedStatusMeta(single, false);
    const fullTarget = getFullCommandOrTarget(single);
    const singleLineTarget = formatSingleLineTarget(fullTarget);

    return (
      <div className={`approval-history${open ? ' open' : ''}${status.isRejected ? ' has-rejected' : ''}`}>
        <button
          type="button"
          className="approval-history-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {status.isRejected ? (
            <ShieldAlert size={13.5} strokeWidth={1.6} className="approval-history-ico danger" />
          ) : status.isAutoDm ? (
            <Sparkles size={13.5} strokeWidth={1.6} className="approval-history-ico accent" />
          ) : (
            <ShieldCheck size={13.5} strokeWidth={1.55} className="approval-history-ico" />
          )}
          <span className={`approval-history-headline${status.isRejected ? ' danger' : ''}`}>
            {status.label}
          </span>
          <span className="approval-history-dot" aria-hidden="true">·</span>
          <span className="approval-history-verb-inline">{meta.shortVerb}</span>
          {singleLineTarget && (
            <span
              className="approval-history-single-cmd approval-cmd mono truncate"
              title={fullTarget}
            >
              {singleLineTarget}
            </span>
          )}
          <ChevronDown size={13} strokeWidth={1.5} className="approval-history-chevron" />
        </button>

        <div className="approval-history-shell" aria-hidden={!open} inert={!open || undefined}>
          <div className="approval-history-inner">
            {renderContent && (
              <div className="approval-history-panel single">
                <ApprovalAuditDetails approval={single} />
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // Multiple resolved items: always collapsed into 1 compact summary line with smooth expandable timeline
  const hasRejected = stats.rejected > 0;
  const allAutoDm =
    stats.autoDm === approvals.length && stats.manualApproved === 0 && stats.rejected === 0;

  return (
    <div className={`approval-history${open ? ' open' : ''}${hasRejected ? ' has-rejected' : ''}`}>
      <button
        type="button"
        className="approval-history-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {hasRejected ? (
          <ShieldAlert size={13.5} strokeWidth={1.6} className="approval-history-ico danger" />
        ) : allAutoDm ? (
          <Sparkles size={13.5} strokeWidth={1.6} className="approval-history-ico accent" />
        ) : (
          <ShieldCheck size={13.5} strokeWidth={1.55} className="approval-history-ico" />
        )}
        <span className="approval-history-headline">审批记录 {approvals.length} 项</span>
        <span className="approval-history-breakdown">
          {stats.manualApproved > 0 && (
            <span className="approval-history-stat">· 已允许 {stats.manualApproved}</span>
          )}
          {stats.autoApproved > 0 && (
            <span className="approval-history-stat">· 自动放行 {stats.autoApproved}</span>
          )}
          {stats.rejected > 0 && (
            <span className="approval-history-stat danger">· 已拒绝 {stats.rejected}</span>
          )}
        </span>
        <ChevronDown size={13} strokeWidth={1.5} className="approval-history-chevron" />
      </button>

      <div className="approval-history-shell" aria-hidden={!open} inert={!open || undefined}>
        <div className="approval-history-inner">
          {renderContent && (
            <div className="approval-history-panel">
              {showFilters && (
                <div className="approval-history-filters" role="tablist" aria-label="筛选审批记录">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeFilter === 'all'}
                    className={`approval-filter-chip${activeFilter === 'all' ? ' active' : ''}`}
                    onClick={() => setFilter('all')}
                  >
                    全部 {approvals.length}
                  </button>
                  {stats.manualApproved > 0 && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeFilter === 'manual'}
                      className={`approval-filter-chip${activeFilter === 'manual' ? ' active' : ''}`}
                      onClick={() => setFilter('manual')}
                    >
                      人工允许 {stats.manualApproved}
                    </button>
                  )}
                  {stats.autoApproved > 0 && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeFilter === 'auto'}
                      className={`approval-filter-chip${activeFilter === 'auto' ? ' active' : ''}`}
                      onClick={() => setFilter('auto')}
                    >
                      自动放行 {stats.autoApproved}
                    </button>
                  )}
                  {stats.rejected > 0 && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeFilter === 'rejected'}
                      className={`approval-filter-chip danger${activeFilter === 'rejected' ? ' active' : ''}`}
                      onClick={() => setFilter('rejected')}
                    >
                      已拒绝 {stats.rejected}
                    </button>
                  )}
                </div>
              )}

              <div className="approval-history-list">
                {visibleApprovals.map((appr) => (
                  <ApprovalHistoryRow
                    key={appr.id}
                    approval={appr}
                    isExpanded={Boolean(expandedRows[appr.id])}
                    onToggle={handleToggleRow}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

export const ApprovalStack = memo(function ApprovalStack({
  approvals,
  onResolve,
}: ApprovalStackProps) {
  const { resolvedApprovals, activeApprovals } = useMemo(() => {
    const resolved: ApprovalItemState[] = [];
    const active: ApprovalItemState[] = [];
    for (const appr of approvals) {
      if (appr.phase === 'resolved' || appr.phase === 'auto_approved') {
        resolved.push(appr);
      } else {
        active.push(appr);
      }
    }
    return { resolvedApprovals: resolved, activeApprovals: active };
  }, [approvals]);

  if (approvals.length === 0) return null;

  const isHistoryOnly = activeApprovals.length === 0 && resolvedApprovals.length > 0;
  const pendingApprovals = activeApprovals.filter((a) => a.phase === 'pending');

  return (
    <div className={`approval-stack${isHistoryOnly ? ' is-history-only' : ''}`}>
      {resolvedApprovals.length > 0 && (
        <ApprovalHistoryBlock approvals={resolvedApprovals} />
      )}
      {activeApprovals.map((appr) => {
        const pendingIdx =
          pendingApprovals.length > 1 && appr.phase === 'pending'
            ? pendingApprovals.findIndex((p) => p.id === appr.id)
            : -1;
        const queueLabel =
          pendingIdx >= 0 ? `待确认 ${pendingIdx + 1} / ${pendingApprovals.length}` : undefined;
        return (
          <ApprovalCard
            key={appr.id}
            approval={appr}
            queueLabel={queueLabel}
            onResolve={(resolution) => onResolve(appr.id, resolution)}
          />
        );
      })}
    </div>
  );
});

export const ApprovalCard = memo(function ApprovalCard({
  approval,
  onResolve,
  queueLabel,
}: ApprovalCardProps) {
  const [bypassSandbox, setBypassSandbox] = useState(() =>
    Boolean(approval.bypassSandboxRequested && approval.canBypassSandbox)
  );
  const [showRejectNote, setShowRejectNote] = useState(false);
  const [rejectNote, setRejectNote] = useState('');
  const [expandedDetail, setExpandedDetail] = useState(false);
  const [expandedResolved, setExpandedResolved] = useState(false);

  useEffect(() => {
    setBypassSandbox(Boolean(approval.bypassSandboxRequested && approval.canBypassSandbox));
  }, [approval.id, approval.bypassSandboxRequested, approval.canBypassSandbox]);

  const meta = TOOL_META[approval.toolName] ?? {
    label: `调用工具 ${approval.toolName}`,
    shortVerb: approval.toolName,
    icon: ShieldAlert,
  };
  const ToolIcon = meta.icon;
  const risk = RISK_META[approval.riskLevel] ?? RISK_META.command_sensitive;

  // 1. Evaluating state (Decision Model is analyzing risk)
  if (approval.phase === 'evaluating') {
    return (
      <div className="approval-card evaluating">
        <div className="approval-eval-row">
          <Sparkles size={14} strokeWidth={1.6} className="approval-eval-icon" />
          <span className="shimmer approval-eval-label">
            决策模型（{approval.evaluatingModelName ?? 'AI'}）正在评估风险…
          </span>
          <span className="approval-cmd truncate">{approval.command}</span>
        </div>
      </div>
    );
  }

  // 2. Standalone resolved fallback (when ApprovalCard is rendered directly outside ApprovalStack)
  if (approval.phase === 'resolved' || approval.phase === 'auto_approved') {
    const status = getResolvedStatusMeta(approval, false);

    return (
      <div
        className={`approval-card resolved${status.isRejected ? ' is-rejected' : ' is-approved'}${
          expandedResolved ? ' open' : ''
        }`}
      >
        <button
          type="button"
          className="approval-resolved-head"
          aria-expanded={expandedResolved}
          onClick={() => setExpandedResolved((v) => !v)}
        >
          <div className="approval-resolved-left">
            {status.isRejected ? (
              <X size={13.5} strokeWidth={2} className="approval-status-ico danger" />
            ) : status.isAutoDm ? (
              <Sparkles size={13.5} strokeWidth={1.7} className="approval-status-ico accent" />
            ) : (
              <Check size={13.5} strokeWidth={2} className="approval-status-ico success" />
            )}
            <span className="approval-resolved-tool">{meta.label}</span>
            <span className="approval-cmd truncate">{approval.command}</span>
          </div>
          <div className="approval-resolved-right">
            {approval.toolName === 'run_command' && (
              <span
                className={`approval-pill${
                  approval.bypassSandbox
                    ? ' warn'
                    : approval.sandboxPlanned
                      ? ' ok'
                      : ' neutral'
                }`}
              >
                {approval.bypassSandbox
                  ? '沙盒外'
                  : approval.sandboxPlanned
                    ? `沙盒 · ${approval.sandboxBackend ?? 'os'}`
                    : '宿主机'}
              </span>
            )}
            <span className={`approval-status-text ${status.tone}`}>{status.label}</span>
            <ChevronDown size={13} strokeWidth={1.6} className="approval-chevron" />
          </div>
        </button>

        <div className="approval-resolved-shell" aria-hidden={!expandedResolved}>
          <div className="approval-resolved-inner">
            <div className="approval-resolved-body">
              {approval.bypassSandboxRequested && (
                <div className="approval-meta-line">
                  <span className="approval-meta-k">沙盒申请</span>
                  <span>{approval.bypassSandboxReason || 'Agent 申请在沙盒外执行'}</span>
                </div>
              )}
              {approval.reason && (
                <div className="approval-meta-line">
                  <span className="approval-meta-k">策略说明</span>
                  <span>{approval.reason}</span>
                </div>
              )}
              {approval.decisionModel && (
                <div className="approval-meta-line">
                  <span className="approval-meta-k">决策模型</span>
                  <span>
                    {approval.decisionModel.modelName}
                    {approval.decisionModel.confidence > 0
                      ? `（置信度 ${Math.round(approval.decisionModel.confidence * 100)}%）`
                      : ''}
                    {approval.decisionModel.reason ? ` · ${approval.decisionModel.reason}` : ''}
                  </span>
                </div>
              )}
              {approval.feedback && (
                <div className="approval-meta-line">
                  <span className="approval-meta-k">拒绝说明</span>
                  <span>{approval.feedback}</span>
                </div>
              )}
              {!approval.reason && !approval.decisionModel && !approval.feedback && (
                <div className="approval-meta-line">
                  <span className="approval-meta-k">执行目标</span>
                  <span className="mono">{approval.command}</span>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // 3. Pending manual approval card
  const flags = approval.riskFlags ?? [];
  const isHardBlocked = flags.some((f) => HARD_BLOCK_FLAGS.has(f));
  const hasShellChain = flags.includes('shell_chain');
  const dm = approval.decisionModel;
  const isHighDanger = isHardBlocked || dm?.verdict === 'deny';

  const args = approval.args ?? {};
  const canRememberRule =
    !isHardBlocked &&
    (approval.toolName !== 'run_command' || Boolean(approval.suggestedRulePattern));

  const ruleScopeLabel =
    approval.toolName === 'run_command' && approval.suggestedRulePattern
      ? `${approval.suggestedRulePattern} *`
      : approval.toolName;

  const submitDecision = (decision: ApprovalDecision) => {
    onResolve({
      decision,
      feedback: decision === 'reject' && rejectNote.trim() ? rejectNote.trim() : undefined,
      bypassSandbox: decision !== 'reject' && approval.canBypassSandbox ? bypassSandbox : undefined,
      rulePattern:
        decision === 'allow_session' || decision === 'allow_always'
          ? approval.suggestedRulePattern
          : undefined,
    });
  };

  const renderPayloadPreview = () => {
    if (approval.toolName === 'run_command') {
      const cmdText = String(args.command ?? approval.command);
      return (
        <div className="approval-payload">
          <HighlightedCode code={cmdText} language="bash" className="approval-code-preview" />
          <div className="approval-payload-meta">
            {approval.workspaceRoot && (
              <span className="mono truncate" title={approval.workspaceRoot}>
                cwd: {approval.workspaceRoot}
              </span>
            )}
            {flags.length > 0 && (
              <div className="approval-flag-list">
                {flags.map((flag) => (
                  <span
                    key={flag}
                    className={`approval-pill${HARD_BLOCK_FLAGS.has(flag) ? ' danger' : ' warn'}`}
                  >
                    {RISK_FLAG_LABELS[flag] ?? flag}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      );
    }

    if (approval.toolName === 'edit_file') {
      const filePath = String(args.path ?? '');
      const target = String(args.target ?? '');
      const replacement = String(args.replacement ?? '');
      const tInfo = truncateLines(target, expandedDetail ? 40 : 5);
      const rInfo = truncateLines(replacement, expandedDetail ? 40 : 5);
      return (
        <div className="approval-payload">
          <div className="approval-file-bar">
            <span className="mono truncate">{filePath}</span>
            {(tInfo.truncated || rInfo.truncated) && (
              <button
                type="button"
                className="approval-link-btn"
                onClick={() => setExpandedDetail((v) => !v)}
              >
                {expandedDetail ? '收起预览' : '展开 Diff'}
              </button>
            )}
          </div>
          <div className="approval-diff-box">
            {tInfo.preview && (
              <pre className="approval-diff-del">
                {tInfo.preview
                  .split('\n')
                  .map((l) => `- ${l}`)
                  .join('\n')}
              </pre>
            )}
            {rInfo.preview && (
              <pre className="approval-diff-add">
                {rInfo.preview
                  .split('\n')
                  .map((l) => `+ ${l}`)
                  .join('\n')}
              </pre>
            )}
          </div>
        </div>
      );
    }

    if (approval.toolName === 'write_file') {
      const filePath = String(args.path ?? '');
      const content = String(args.content ?? '');
      const info = truncateLines(content, expandedDetail ? 48 : 6);
      return (
        <div className="approval-payload">
          <div className="approval-file-bar">
            <span className="mono truncate">{filePath}</span>
            <span className="mono approval-file-stats">
              {info.totalLines} 行 · {content.length} 字符
            </span>
            {info.truncated && (
              <button
                type="button"
                className="approval-link-btn"
                onClick={() => setExpandedDetail((v) => !v)}
              >
                {expandedDetail ? '收起内容' : '展开预览'}
              </button>
            )}
          </div>
          {content && (
            <HighlightedCode
              code={info.preview}
              language={filePath.split('.').pop() ?? ''}
              className="approval-code-preview"
            />
          )}
        </div>
      );
    }

    return (
      <div className="approval-payload">
        <div className="approval-cmd" style={{ display: 'inline-block', maxWidth: '100%' }}>
          {approval.command}
        </div>
      </div>
    );
  };

  return (
    <div
      className={`approval-card pending${isHighDanger ? ' high-danger' : ''}${
        approval.bypassSandboxRequested && !isHighDanger ? ' bypass-requested' : ''
      }`}
    >
      {/* Header Row */}
      <div className="approval-card-head">
        <div className="approval-head-left">
          <span className={`approval-tool-icon${isHighDanger ? ' danger' : ''}`}>
            <ToolIcon size={14.5} strokeWidth={1.7} />
          </span>
          <span className="approval-head-title">{meta.label}</span>
          {approval.toolName === 'run_command' && approval.args?.background === true && (
            <span className="approval-pill neutral">后台任务</span>
          )}
          <span className={`approval-pill ${risk.tone}`}>{risk.label}</span>
          {queueLabel && <span className="approval-pill neutral mono">{queueLabel}</span>}
        </div>

        <div className="approval-head-right">
          {approval.toolName === 'run_command' && (
            <span
              className={`approval-pill ${
                approval.sandboxPlanned && !bypassSandbox
                  ? 'ok'
                  : bypassSandbox
                    ? 'warn'
                    : 'neutral'
              }`}
              title={
                approval.sandboxPlanned && !bypassSandbox
                  ? `将在 ${approval.sandboxBackend ?? 'OS'} 沙盒中隔离执行`
                  : bypassSandbox
                    ? '已勾选本次绕过沙盒，将直接在宿主机运行'
                    : '当前未启用 OS 沙盒，将在宿主机直接运行'
              }
            >
              {approval.sandboxPlanned && !bypassSandbox ? (
                <>
                  <ShieldCheck size={11} strokeWidth={1.8} />
                  <span>
                    沙盒 · {approval.sandboxNetworkAllowed ? '联网' : '无网络'}
                  </span>
                </>
              ) : (
                <>
                  <ShieldOff size={11} strokeWidth={1.8} />
                  <span>{bypassSandbox ? '沙盒外执行' : '宿主机直跑'}</span>
                </>
              )}
            </span>
          )}
        </div>
      </div>

      {/* Structured Payload Preview */}
      {renderPayloadPreview()}

      {/* Policy Reason, Rule Scope Preview & Decision Model Assessment */}
      <div className="approval-insights">
        {approval.bypassSandboxRequested && (
          <div className={`approval-bypass-request-box${bypassSandbox ? '' : ' overridden'}`}>
            <ShieldOff size={13} strokeWidth={1.75} style={{ flexShrink: 0, marginTop: 1.5 }} />
            <div className="approval-bypass-content">
              <div className="approval-bypass-head">
                <span>
                  {bypassSandbox
                    ? 'Agent 申请在沙盒外（宿主机）运行此命令'
                    : '已切换回沙盒内执行（忽略沙盒外申请）'}
                </span>
                <span className="approval-bypass-note">单次生效 · 不会保存为自动放行规则</span>
              </div>
              {approval.bypassSandboxReason && (
                <div className="approval-bypass-reason">{approval.bypassSandboxReason}</div>
              )}
            </div>
          </div>
        )}
        {approval.reason && <div className="approval-reason-line">{approval.reason}</div>}
        {canRememberRule && approval.toolName === 'run_command' && approval.suggestedRulePattern && (
          <div className="approval-rule-hint">
            <span>放行前缀</span>
            <span className="approval-cmd mono">{ruleScopeLabel}</span>
          </div>
        )}
        {!canRememberRule && !isHardBlocked && approval.toolName === 'run_command' && hasShellChain && (
          <div className="approval-rule-hint muted">
            含链式 / 管道 / 重定向符号，仅支持单次确认以防越权放行
          </div>
        )}
        {dm && (
          <div className={`approval-dm-box${dm.verdict === 'deny' ? ' danger' : ''}`}>
            <Sparkles size={12.5} strokeWidth={1.7} style={{ flexShrink: 0, marginTop: 1 }} />
            <div className="approval-dm-content">
              <div className="approval-dm-head">
                <span>决策模型 · {dm.modelName}</span>
                <span
                  className={`approval-pill ${
                    dm.verdict === 'deny'
                      ? 'danger'
                      : dm.verdict === 'approve'
                        ? 'ok'
                        : 'warn'
                  }`}
                >
                  {dm.verdict === 'deny'
                    ? '建议拒绝'
                    : dm.verdict === 'approve'
                      ? '低置信度倾向放行'
                      : '建议人工确认'}
                </span>
                {!dm.fallback && dm.confidence > 0 && (
                  <span className="mono">{Math.round(dm.confidence * 100)}%</span>
                )}
                {dm.latencyMs > 0 && <span className="mono">{dm.latencyMs}ms</span>}
              </div>
              <div className="approval-dm-reason">{dm.reason}</div>
            </div>
          </div>
        )}
      </div>

      {/* Optional inline reject-with-note input */}
      {showRejectNote && (
        <div className="approval-reject-note-row">
          <input
            type="text"
            className="approval-reject-input"
            placeholder="补充拒绝原因或指导 Agent 改用其他方案（Enter 发送拒绝）…"
            value={rejectNote}
            autoFocus
            onChange={(e) => setRejectNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                submitDecision('reject');
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setShowRejectNote(false);
              }
            }}
          />
          <button
            type="button"
            className="btn-ghost"
            style={{ height: 26, fontSize: 12 }}
            onClick={() => submitDecision('reject')}
          >
            确认拒绝
          </button>
        </div>
      )}

      {/* Action Footer */}
      <div className="approval-card-footer">
        <div className="approval-footer-left">
          {approval.canBypassSandbox && (
            <button
              type="button"
              aria-pressed={bypassSandbox}
              className={`approval-toggle-pill${bypassSandbox ? ' active' : ''}`}
              title="勾选后本次命令将在沙盒外（宿主机）执行，适用于需要外网或宿主机访问的命令"
              onClick={() => setBypassSandbox((v) => !v)}
            >
              <ShieldOff size={12} strokeWidth={1.7} />
              <span>沙盒外执行</span>
            </button>
          )}
          <button
            type="button"
            aria-pressed={showRejectNote}
            className={`approval-toggle-pill${showRejectNote ? ' active-neutral' : ''}`}
            title="拒绝时附带文字说明，指导 Agent 调整方案"
            onClick={() => setShowRejectNote((v) => !v)}
          >
            <MessageSquare size={12} strokeWidth={1.6} />
            <span>附带说明</span>
          </button>
        </div>

        <div className="approval-actions">
          <button
            type="button"
            className="btn-ghost"
            onClick={() => submitDecision('reject')}
          >
            拒绝
          </button>
          <button
            type="button"
            className={
              bypassSandbox ? 'btn-bypass' : canRememberRule ? 'btn-subtle' : 'btn-primary'
            }
            onClick={() => submitDecision('allow_once')}
          >
            {bypassSandbox ? '沙盒外运行一次' : '允许一次'}
          </button>
          {canRememberRule && (
            <>
              <button
                type="button"
                className="btn-subtle"
                title={`本会话内自动放行「${ruleScopeLabel}」`}
                onClick={() => submitDecision('allow_session')}
              >
                本会话放行
              </button>
              <button
                type="button"
                className="btn-primary"
                title={`保存为永久允许规则：${ruleScopeLabel}`}
                onClick={() => submitDecision('allow_always')}
              >
                始终允许
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
});
