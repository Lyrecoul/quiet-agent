import { useEffect, useRef, useState } from 'react';
import { useAppStore } from '../store/useAppStore';
import { formatTokensCompact } from '../utils/time';

export type CompactBtnState = 'idle' | 'loading' | 'success' | 'error';

const RING_CIRCUMFERENCE = 34.56; // 2 * PI * 5.5

export function ContextMeterTrigger({
  onOpen,
  onScheduleClose,
  onToggle,
}: {
  onOpen: () => void;
  onScheduleClose: () => void;
  onToggle: () => void;
}) {
  const usage = useAppStore((s) => s.contextUsage);
  const totalUsed = usage.systemAndToolsTokens + usage.historyTokens + usage.attachmentsTokens;
  const ratio = Math.min(1, totalUsed / Math.max(1, usage.modelContextWindow));
  const pct = totalUsed === 0 ? 0 : Math.max(1, Math.round(ratio * 100));
  const dashOffset = RING_CIRCUMFERENCE * (1 - ratio);
  const levelClass = pct >= 85 ? 'danger' : pct >= 65 ? 'warn' : '';

  return (
    <button
      type="button"
      className={`ctx-meter-trigger${levelClass ? ` ${levelClass}` : ''}`}
      aria-label="当前上下文占比与状态"
      onMouseEnter={onOpen}
      onMouseLeave={onScheduleClose}
      onFocus={onOpen}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
    >
      <svg className="ctx-ring-svg" viewBox="0 0 16 16" aria-hidden="true">
        <circle className="ctx-ring-track" cx="8" cy="8" r="5.5" />
        <circle
          className="ctx-ring-arc"
          cx="8"
          cy="8"
          r="5.5"
          strokeDasharray={RING_CIRCUMFERENCE}
          strokeDashoffset={dashOffset.toFixed(2)}
        />
      </svg>
      <span>{pct}%</span>
    </button>
  );
}

/**
 * Elevated Paper Context Status Card.
 * MUST be mounted as a direct child of `.composer-island` (OUTSIDE `.composer-env-shell`
 * which has `overflow: hidden`) so it floats cleanly above the island without clipping.
 */
export function ContextHoverCard({
  open,
  onOpen,
  onScheduleClose,
  onLoadingChange,
}: {
  open: boolean;
  onOpen: () => void;
  onScheduleClose: () => void;
  onLoadingChange: (loading: boolean) => void;
}) {
  const usage = useAppStore((s) => s.contextUsage);
  const attachmentsCount = useAppStore((s) => s.attachments.length);
  const runningId = useAppStore((s) => s.runningId);
  const activeConvId = useAppStore((s) => s.activeConvId);
  const compactContext = useAppStore((s) => s.compactContext);
  const showToast = useAppStore((s) => s.showToast);

  const [btnState, setBtnState] = useState<CompactBtnState>('idle');
  const [btnLabel, setBtnLabel] = useState('压缩上下文');

  const totalUsed = usage.systemAndToolsTokens + usage.historyTokens + usage.attachmentsTokens;
  const ratio = Math.min(1, totalUsed / Math.max(1, usage.modelContextWindow));
  const pct = totalUsed === 0 ? 0 : Math.max(1, Math.round(ratio * 100));

  const levelClass = pct >= 85 ? 'danger' : pct >= 65 ? 'warn' : '';
  const statusLabel = pct >= 85 ? '临近上限' : pct >= 65 ? '偏高' : '充裕';

  const sysW = usage.systemAndToolsTokens > 0 ? Math.max(2, (usage.systemAndToolsTokens / usage.modelContextWindow) * 100) : 0;
  const histW = usage.historyTokens > 0 ? Math.max(2, (usage.historyTokens / usage.modelContextWindow) * 100) : 0;
  const attW = usage.attachmentsTokens > 0 ? Math.max(1.5, (usage.attachmentsTokens / usage.modelContextWindow) * 100) : 0;

  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  const handleCompact = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (btnState === 'loading' || runningId) return;
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    setBtnState('loading');
    setBtnLabel('正在压缩…');
    onLoadingChange(true);
    try {
      const result = await compactContext();
      if (result.status === 'ok') {
        setBtnState('success');
        setBtnLabel('已压缩');
      } else if (result.status === 'limit') {
        setBtnState('error');
        setBtnLabel('已达精简上限');
      } else {
        setBtnState('error');
        setBtnLabel('压缩失败');
        if (result.message) showToast(result.message);
      }
    } catch (err) {
      setBtnState('error');
      setBtnLabel('压缩失败');
      showToast(err instanceof Error ? err.message : '上下文压缩失败');
    } finally {
      onLoadingChange(false);
      resetTimerRef.current = setTimeout(() => {
        resetTimerRef.current = null;
        setBtnState('idle');
        setBtnLabel('压缩上下文');
      }, 1800);
    }
  };

  return (
    <div
      className={`ctx-hover-card elevated-popover${open ? ' open' : ''}${btnState === 'loading' ? ' compacting' : ''}`}
      role="tooltip"
      onMouseEnter={onOpen}
      onMouseLeave={onScheduleClose}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="ctx-card-head">
        <span className="ctx-card-title">上下文窗口状态</span>
        <span className={`ctx-status-pill${levelClass ? ` ${levelClass}` : ''}`}>{statusLabel}</span>
      </div>
      <div className="ctx-card-total">
        <span>
          <strong>{formatTokensCompact(totalUsed)}</strong> / {formatTokensCompact(usage.modelContextWindow)} tokens
        </span>
        <span>{pct}%</span>
      </div>
      <div className="ctx-bar-track" aria-hidden="true">
        <div className="ctx-bar-seg sys" style={{ width: `${sysW}%` }} />
        <div className="ctx-bar-seg hist" style={{ width: `${histW}%` }} />
        <div className="ctx-bar-seg att" style={{ width: `${attW}%` }} />
      </div>
      <div className="ctx-breakdown">
        <div className="ctx-row">
          <span className="ctx-row-left">
            <span className="ctx-dot" style={{ background: 'var(--text-muted)', opacity: 0.7 }} />
            系统与工具定义
          </span>
          <span className="ctx-row-val">{formatTokensCompact(usage.systemAndToolsTokens)}</span>
        </div>
        <div className="ctx-row">
          <span className="ctx-row-left">
            <span className="ctx-dot" style={{ background: 'var(--accent)' }} />
            历史对话与结果
          </span>
          <span className="ctx-row-val">{formatTokensCompact(usage.historyTokens)}</span>
        </div>
        <div className="ctx-row">
          <span className="ctx-row-left">
            <span className="ctx-dot" style={{ background: 'var(--status-success)' }} />
            引用附件（{attachmentsCount}）
          </span>
          <span className="ctx-row-val">{formatTokensCompact(usage.attachmentsTokens)}</span>
        </div>
      </div>
      <div className="ctx-card-footer">
        <span className="mono">缓存命中 {Math.round((usage.cacheHitRatio ?? 0.8) * 100)}%</span>
        <button
          type="button"
          className="ctx-compact-btn"
          data-state={btnState}
          disabled={Boolean(runningId) || !activeConvId}
          title={
            runningId
              ? '模型输出中，请等待本轮结束后再压缩'
              : !activeConvId
                ? '开始对话后可压缩上下文'
                : '将较早的对话压缩为高密度摘要，保留最近几轮原文'
          }
          onClick={(e) => void handleCompact(e)}
        >
          <span key={btnState} className="ctx-btn-inner">
            <span className="ctx-btn-icon" aria-hidden="true">
              {btnState === 'idle' && (
                <svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4 12h16" />
                  <path d="m8 6 4 4 4-4" />
                  <path d="m8 18 4-4 4 4" />
                </svg>
              )}
              {btnState === 'loading' && (
                <svg className="ctx-ico-spin" width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round">
                  <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                </svg>
              )}
              {btnState === 'success' && (
                <svg className="ctx-ico-check" width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              )}
              {btnState === 'error' && (
                <svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="9" />
                  <line x1="12" y1="8" x2="12" y2="12.5" />
                  <line x1="12" y1="16" x2="12.01" y2="16" />
                </svg>
              )}
            </span>
            <span>{btnLabel}</span>
          </span>
        </button>
      </div>
    </div>
  );
}
