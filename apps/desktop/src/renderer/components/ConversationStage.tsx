import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  FileText,
  Globe,
  Lightbulb,
  RotateCcw,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import type { AgentMode, ApprovalDecision } from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { useSmoothWheelScroll } from '../hooks/useQuietScroll';
import { GlisseSegmented } from './GlisseSegmented';
import { ComposerIsland } from './ComposerIsland';
import { MarkdownProse } from './MarkdownProse';
import { CopyIconMorph } from './CopyIconMorph';
import type { ChatTurn } from '../data/seedData';

const QUICK_PROMPTS = [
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

const APPROVAL_LABELS: Record<ApprovalDecision, string> = {
  reject: '已拒绝执行',
  allow_once: '已允许本次执行',
  allow_session: '已本会话放行',
};

export function ConversationStage() {
  const activeConvId = useAppStore((s) => s.activeConvId);
  const turnsByConv = useAppStore((s) => s.turnsByConv);
  const agentMode = useAppStore((s) => s.settings.activeAgentMode);
  const setAgentMode = useAppStore((s) => s.setAgentMode);
  const setDraft = useAppStore((s) => s.setDraft);
  const openArtifact = useAppStore((s) => s.openArtifact);
  const resolveTurnApproval = useAppStore((s) => s.resolveTurnApproval);
  const toggleTurnTrace = useAppStore((s) => s.toggleTurnTrace);
  const regenerateTurn = useAppStore((s) => s.regenerateTurn);
  const showToast = useAppStore((s) => s.showToast);

  const stageScrollRef = useRef<HTMLDivElement | null>(null);
  const prevTurnStateRef = useRef<{
    convId: string | null;
    count: number;
    lastId: string | null;
    lastStatus: ChatTurn['status'] | null;
  }>({ convId: null, count: 0, lastId: null, lastStatus: null });
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [copiedCodeId, setCopiedCodeId] = useState<string | null>(null);
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);

  useSmoothWheelScroll(stageScrollRef);

  const turns: ChatTurn[] = activeConvId ? (turnsByConv[activeConvId] ?? []) : [];
  const isEmpty = !activeConvId || turns.length === 0;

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
    el.addEventListener('scroll', onScroll, { passive: true });
    updateScrollDownCue();
    return () => el.removeEventListener('scroll', onScroll);
  }, [updateScrollDownCue, turns.length, activeConvId]);

  const scrollTurnToTop = useCallback((turnEl: HTMLElement) => {
    const el = stageScrollRef.current;
    if (!el) return;
    const topbarH =
      parseInt(getComputedStyle(document.documentElement).getPropertyValue('--topbar-height'), 10) || 44;
    const isSticky = document.body.classList.contains('sticky-prompt-mode');
    // Clear the full topbar + progressive blur feather skirt (44 + 26 = 70px) in normal mode
    const topOffset = isSticky ? topbarH + 4 : topbarH + 28;
    const scRect = el.getBoundingClientRect();
    const turnRect = turnEl.getBoundingClientRect();
    const targetTop = Math.max(0, el.scrollTop + (turnRect.top - scRect.top) - topOffset);
    el.scrollTo({ top: targetTop, behavior: 'smooth' });
  }, []);

  // Reader-first scroll discipline (DESIGN_SPEC Module 5):
  // 1) Anchor to the top of `.turn:last-child` ONCE when sending a new message OR clicking Regenerate.
  // 2) For non-streaming (Waterfall) replies, re-align once when the full reply materializes.
  // 3) NEVER hijack scroll during streaming tokens.
  const lastTurn = turns.length > 0 ? turns[turns.length - 1]! : null;
  useEffect(() => {
    const prev = prevTurnStateRef.current;
    const next = {
      convId: activeConvId,
      count: turns.length,
      lastId: lastTurn?.id ?? null,
      lastStatus: lastTurn?.status ?? null,
    };
    prevTurnStateRef.current = next;

    const el = stageScrollRef.current;
    if (!el || !lastTurn) return;

    const sameConv = prev.convId === activeConvId;
    const startedNewOrRegeneratedTurn =
      lastTurn.status === 'streaming' &&
      (!sameConv || prev.lastStatus !== 'streaming' || turns.length !== prev.count);

    const finishedWaterfallTurn =
      sameConv &&
      Boolean(lastTurn.waterfall) &&
      prev.lastStatus === 'streaming' &&
      lastTurn.status === 'completed';

    if (startedNewOrRegeneratedTurn) {
      requestAnimationFrame(() => {
        const lastTurnEl = el.querySelector<HTMLElement>('.turn:last-child');
        if (lastTurnEl) scrollTurnToTop(lastTurnEl);
      });
    } else if (finishedWaterfallTurn) {
      requestAnimationFrame(() => {
        const lastTurnEl = el.querySelector<HTMLElement>('.turn:last-child');
        if (!lastTurnEl) return;
        const scRect = el.getBoundingClientRect();
        const turnRect = lastTurnEl.getBoundingClientRect();
        // Only re-anchor if user hasn't manually scrolled far up into earlier turns
        if (turnRect.top <= scRect.bottom + 160) {
          scrollTurnToTop(lastTurnEl);
        }
        updateScrollDownCue();
      });
    }
  }, [activeConvId, turns.length, lastTurn?.id, lastTurn?.status, lastTurn?.waterfall, scrollTurnToTop, updateScrollDownCue]);

  const scrollToLatest = () => {
    const el = stageScrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  const copyText = async (text: string, mode: { kind: 'code'; id: string } | { kind: 'turn'; id: string }) => {
    try {
      await navigator.clipboard.writeText(text);
      if (mode.kind === 'code') {
        setCopiedCodeId(mode.id);
        setTimeout(() => setCopiedCodeId((cur) => (cur === mode.id ? null : cur)), 1600);
      } else {
        setCopiedTurnId(mode.id);
        setTimeout(() => setCopiedTurnId((cur) => (cur === mode.id ? null : cur)), 1600);
      }
    } catch {
      showToast('复制失败，请检查剪贴板权限');
    }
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
              {QUICK_PROMPTS.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.label}
                    type="button"
                    className="quick-prompt-item"
                    onClick={() => setDraft(item.prompt)}
                  >
                    <Icon size={15} strokeWidth={1.5} />
                    {item.label}
                  </button>
                );
              })}
            </div>
          </>
        ) : (
          <div key={activeConvId} className="reading-container stage-slide-in" id="chatStream">
            {turns.map((turn) => (
              <div key={turn.id} className="turn">
                <div className="user-row">
                  <div className="user-bubble-wrap">
                    <div className="user-bubble">{turn.userText}</div>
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
                          {(turn.traceSteps ?? []).map((step) => (
                            <div key={step.id} className="trace-step">
                              <div className="trace-step-label">
                                <span>{step.label}</span>
                                {step.durationLabel && (
                                  <span className="mono" style={{ marginLeft: 8, fontSize: 11, color: 'var(--text-muted)' }}>
                                    {step.durationLabel}
                                  </span>
                                )}
                              </div>
                              {step.detail && <div>{step.detail}</div>}
                              {step.filePills?.map((pill) => (
                                <span
                                  key={pill.artifactId}
                                  className="file-pill"
                                  onClick={() => openArtifact(pill.artifactId)}
                                >
                                  {pill.label}
                                </span>
                              ))}
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {/* Inline Minimalist Paper Approval Strip */}
                {turn.approval && (
                  <div className="approval-strip">
                    <div className="approval-left">
                      <ShieldAlert size={16} strokeWidth={1.6} style={{ color: 'var(--status-warning)', flexShrink: 0 }} />
                      <div style={{ fontSize: 13 }}>
                        <span style={{ color: 'var(--text-secondary)' }}>请求执行命令</span>
                        <span className="approval-cmd">{turn.approval.command}</span>
                      </div>
                    </div>
                    <div className="approval-actions">
                      {turn.approval.decision ? (
                        <span
                          className="mono"
                          style={{
                            fontSize: 12,
                            color:
                              turn.approval.decision === 'reject'
                                ? 'var(--status-danger)'
                                : 'var(--status-success)',
                          }}
                        >
                          {APPROVAL_LABELS[turn.approval.decision]}
                        </span>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="btn-ghost"
                            onClick={() => activeConvId && resolveTurnApproval(activeConvId, turn.id, 'reject')}
                          >
                            拒绝
                          </button>
                          <button
                            type="button"
                            className="btn-subtle"
                            onClick={() => activeConvId && resolveTurnApproval(activeConvId, turn.id, 'allow_once')}
                          >
                            允许一次
                          </button>
                          <button
                            type="button"
                            className="btn-primary"
                            onClick={() => activeConvId && resolveTurnApproval(activeConvId, turn.id, 'allow_session')}
                          >
                            本会话放行
                          </button>
                        </>
                      )}
                    </div>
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
                      <pre>{turn.codeBlock.code}</pre>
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
              </div>
            ))}
          </div>
        )}
      </div>

      {!isEmpty && <ComposerIsland showScrollDown={showScrollDown} onScrollToLatest={scrollToLatest} />}
    </div>
  );
}
