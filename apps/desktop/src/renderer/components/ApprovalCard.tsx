import { memo, useState } from 'react';
import {
  Check,
  ChevronDown,
  FilePenLine,
  FilePlus2,
  FileText,
  FolderOpen,
  Globe,
  MessageSquare,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import type { ApprovalDecision, ApprovalResolution, ToolRiskLevel } from '@quiet-agent/core';
import type { ApprovalItemState } from '../data/seedData';
import { HighlightedCode } from './HighlightedCode';

interface ApprovalCardProps {
  approval: ApprovalItemState;
  onResolve: (resolution: ApprovalResolution) => void;
}

const TOOL_META: Record<string, { label: string; icon: typeof Terminal }> = {
  run_command: { label: '执行终端命令', icon: Terminal },
  write_file: { label: '写入文件', icon: FilePlus2 },
  edit_file: { label: '编辑文件', icon: FilePenLine },
  read_file: { label: '读取文件', icon: FileText },
  list_dir: { label: '列出目录', icon: FolderOpen },
  grep_search: { label: '检索工作区', icon: Search },
  search_web: { label: '联网搜索', icon: Globe },
  scrape_web: { label: '抓取网页', icon: FileText },
};

const RISK_META: Record<ToolRiskLevel, { label: string; tone: 'neutral' | 'warn' | 'danger' }> = {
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

export const ApprovalCard = memo(function ApprovalCard({ approval, onResolve }: ApprovalCardProps) {
  const [bypassSandbox, setBypassSandbox] = useState(false);
  const [showRejectNote, setShowRejectNote] = useState(false);
  const [rejectNote, setRejectNote] = useState('');
  const [expandedDetail, setExpandedDetail] = useState(false);
  const [expandedResolved, setExpandedResolved] = useState(false);

  const meta = TOOL_META[approval.toolName] ?? { label: `调用工具 ${approval.toolName}`, icon: ShieldAlert };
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

  // 2. Resolved / Auto-approved compact collapsible paper strip
  if (approval.phase === 'resolved' || approval.phase === 'auto_approved') {
    const isRejected = approval.decision === 'reject';
    const isAutoDm = approval.phase === 'auto_approved' && approval.resolutionSource === 'decision_model';
    const isAutoRule = approval.phase === 'auto_approved' && approval.resolutionSource === 'rule';

    const statusText = isAutoDm
      ? `决策模型自动放行${
          approval.decisionModel?.confidence
            ? ` · ${Math.round(approval.decisionModel.confidence * 100)}%`
            : ''
        }`
      : isAutoRule
        ? '规则自动放行'
        : approval.decision
          ? DECISION_LABELS[approval.decision]
          : '已处理';

    return (
      <div
        className={`approval-card resolved${isRejected ? ' is-rejected' : ' is-approved'}${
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
            {isRejected ? (
              <X size={13.5} strokeWidth={2} className="approval-status-ico danger" />
            ) : isAutoDm ? (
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
            <span
              className={`approval-status-text${
                isRejected ? ' danger' : isAutoDm ? ' accent' : ' success'
              }`}
            >
              {statusText}
            </span>
            <ChevronDown size={13} strokeWidth={1.6} className="approval-chevron" />
          </div>
        </button>

        <div className="approval-resolved-shell" aria-hidden={!expandedResolved}>
          <div className="approval-resolved-inner">
            <div className="approval-resolved-body">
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
  const dm = approval.decisionModel;
  const isHighDanger = isHardBlocked || dm?.verdict === 'deny';

  const args = approval.args ?? {};
  const canRememberRule =
    !isHardBlocked &&
    (approval.toolName !== 'run_command' || Boolean(approval.suggestedRulePattern));

  const ruleScopeLabel =
    approval.toolName === 'run_command' && approval.suggestedRulePattern
      ? approval.suggestedRulePattern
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
    <div className={`approval-card pending${isHighDanger ? ' high-danger' : ''}`}>
      {/* Header Row */}
      <div className="approval-card-head">
        <div className="approval-head-left">
          <span className={`approval-tool-icon${isHighDanger ? ' danger' : ''}`}>
            <ToolIcon size={14.5} strokeWidth={1.7} />
          </span>
          <span className="approval-head-title">{meta.label}</span>
          <span className={`approval-pill ${risk.tone}`}>{risk.label}</span>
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

      {/* Policy Reason & Decision Model Assessment */}
      <div className="approval-insights">
        {approval.reason && <div className="approval-reason-line">{approval.reason}</div>}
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
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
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
            className="btn-subtle"
            onClick={() => submitDecision('allow_once')}
          >
            允许一次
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
