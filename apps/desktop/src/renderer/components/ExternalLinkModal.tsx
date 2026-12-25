import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ExternalLink,
  Globe,
  ShieldAlert,
  X,
} from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { CopyIconMorph } from './CopyIconMorph';
import { useTransientFlag } from '../hooks/useTransientFlag';

export interface AnalyzedExternalLink {
  rawUrl: string;
  valid: boolean;
  allowedProtocol: boolean;
  protocol: string;
  hostname: string;
  isHttpUnencrypted: boolean;
  isIpAddress: boolean;
  isPunycode: boolean;
  spoofedLabelDomain: string | null;
}

export function analyzeExternalLink(rawUrl: string, label?: string): AnalyzedExternalLink {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    const allowedProtocol = protocol === 'https:' || protocol === 'http:' || protocol === 'mailto:';
    const hostname = parsed.hostname.toLowerCase();
    const isHttpUnencrypted = protocol === 'http:';
    const isIpAddress = /^(\d{1,3}\.){3}\d{1,3}$/.test(hostname) || hostname.includes(':');
    const isPunycode = hostname.split('.').some((part) => part.startsWith('xn--'));

    // Detect link-text spoofing like `[https://github.com](https://evil.test)`
    let spoofedLabelDomain: string | null = null;
    if (label && allowedProtocol && hostname) {
      const cleanLabel = label.trim();
      const urlLike = /^(?:https?:\/\/)?([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)(?:[/?#:]|$)/.exec(
        cleanLabel
      );
      if (urlLike) {
        const shownHost = urlLike[1]!.toLowerCase();
        if (shownHost !== hostname && !hostname.endsWith(`.${shownHost}`)) {
          spoofedLabelDomain = shownHost;
        }
      }
    }

    return {
      rawUrl: parsed.toString(),
      valid: true,
      allowedProtocol,
      protocol,
      hostname,
      isHttpUnencrypted,
      isIpAddress,
      isPunycode,
      spoofedLabelDomain,
    };
  } catch {
    return {
      rawUrl: trimmed,
      valid: false,
      allowedProtocol: false,
      protocol: '',
      hostname: '',
      isHttpUnencrypted: false,
      isIpAddress: false,
      isPunycode: false,
      spoofedLabelDomain: null,
    };
  }
}

export function ExternalLinkModal() {
  const pending = useAppStore((s) => s.pendingExternalLink);
  const dismissExternalLink = useAppStore((s) => s.dismissExternalLink);
  const confirmOpenExternalLink = useAppStore((s) => s.confirmOpenExternalLink);

  const [displayed, setDisplayed] = useState(pending);
  const [trustDomain, setTrustDomain] = useState(false);
  const [copied, triggerCopied, clearCopied] = useTransientFlag(1600);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (pending) {
      setDisplayed(pending);
      return;
    }
    const timer = window.setTimeout(() => {
      setDisplayed(null);
    }, 260);
    return () => window.clearTimeout(timer);
  }, [pending]);

  useEffect(() => {
    setTrustDomain(false);
    clearCopied();
  }, [pending?.url, clearCopied]);

  const activeData = pending ?? displayed;
  const info = activeData ? analyzeExternalLink(activeData.url, activeData.label) : null;
  const blocked = Boolean(info && (!info.valid || !info.allowedProtocol));
  const hasHighWarning = Boolean(
    blocked || info?.spoofedLabelDomain || info?.isPunycode || info?.isIpAddress
  );
  const canTrustDomain = Boolean(
    info &&
      !blocked &&
      !info.spoofedLabelDomain &&
      info.hostname &&
      (info.protocol === 'https:' || info.protocol === 'http:')
  );

  useEffect(() => {
    if (!pending) return;
    const raf = requestAnimationFrame(() => {
      if (blocked || hasHighWarning) {
        cancelBtnRef.current?.focus();
      } else {
        confirmBtnRef.current?.focus();
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [pending, blocked, hasHighWarning]);

  const handleCopy = async () => {
    if (!activeData) return;
    try {
      await navigator.clipboard.writeText(activeData.url);
      triggerCopied();
    } catch {
      // ignore
    }
  };

  return (
    <div
      className={`modal-backdrop${pending ? ' open' : ''}`}
      aria-hidden={!pending}
      onClick={(e) => {
        if (e.target === e.currentTarget) dismissExternalLink();
      }}
    >
      {activeData && info && (
        <div
          className="ext-link-modal elevated-popover"
          role="dialog"
          aria-modal="true"
          aria-label="外部链接安全提示"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="ext-link-head">
            <div className="ext-link-head-left">
              <span className={`ext-link-icon${hasHighWarning ? ' danger' : ''}`}>
                {hasHighWarning ? (
                  <ShieldAlert size={16} strokeWidth={1.7} />
                ) : (
                  <ExternalLink size={15} strokeWidth={1.7} />
                )}
              </span>
              <span>{blocked ? '已拦截非安全外部链接' : '即将在系统浏览器打开外部链接'}</span>
            </div>
            <button
              type="button"
              className="canvas-icon-btn"
              style={{ width: 26, height: 26 }}
              onClick={dismissExternalLink}
              aria-label="关闭"
            >
              <X size={15} strokeWidth={1.6} />
            </button>
          </div>

          <div className="ext-link-body">
            <p className="ext-link-desc">
              {blocked
                ? '该链接使用了不受信任的协议，出于安全原因已禁止直接拉起系统处理程序。'
                : '此链接由模型生成，将在你的系统默认浏览器中打开。请先核对目标域名是否可信。'}
            </p>

            {/* Target Domain & Risk Badges */}
            {info.hostname && (
              <div className="ext-link-domain-row">
                <Globe size={13.5} strokeWidth={1.6} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                <span className="ext-link-domain mono truncate">{info.hostname}</span>
                {info.protocol === 'https:' && !hasHighWarning && (
                  <span className="approval-pill ok">HTTPS</span>
                )}
                {info.isHttpUnencrypted && <span className="approval-pill warn">非加密 HTTP</span>}
                {info.isIpAddress && <span className="approval-pill warn">IP 直连</span>}
                {info.isPunycode && <span className="approval-pill danger">Punycode 域名</span>}
              </div>
            )}

            {info.spoofedLabelDomain && (
              <div className="ext-link-warning-banner">
                <AlertTriangle size={14} strokeWidth={1.7} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>
                  链接显示文本指向 <code className="mono">{info.spoofedLabelDomain}</code>，但实际目标为{' '}
                  <code className="mono">{info.hostname}</code>，请警惕钓鱼伪装！
                </span>
              </div>
            )}

            <div className="ext-link-url-box mono">{activeData.url}</div>

            {canTrustDomain && (
              <button
                type="button"
                role="checkbox"
                aria-checked={trustDomain}
                className={`ext-link-trust-row${trustDomain ? ' checked' : ''}`}
                onClick={() => setTrustDomain((v) => !v)}
              >
                <span className="ext-link-checkbox" aria-hidden="true">
                  {trustDomain && <Check size={11} strokeWidth={2.8} />}
                </span>
                <span className="ext-link-trust-text">
                  <span className="ext-link-trust-title">始终信任 {info.hostname}</span>
                  <span className="ext-link-trust-sub">
                    以后打开该域名将直接跳转系统浏览器，不再弹窗提示（可在设置中移除）
                  </span>
                </span>
              </button>
            )}
          </div>

          <div className="ext-link-footer">
            <div className="ext-link-actions">
              <button ref={cancelBtnRef} type="button" className="btn-ghost" onClick={dismissExternalLink}>
                取消
              </button>
              <button
                type="button"
                className="btn-subtle"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                onClick={() => void handleCopy()}
              >
                <CopyIconMorph copied={copied} size={12.5} />
                <span>{copied ? '已复制' : '复制链接'}</span>
              </button>
              {!blocked && (
                <button
                  ref={confirmBtnRef}
                  type="button"
                  className="btn-primary"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                  onClick={() => void confirmOpenExternalLink(trustDomain)}
                >
                  <ExternalLink size={12.5} strokeWidth={1.8} />
                  <span>{trustDomain ? '信任并在浏览器中打开' : '在浏览器中打开'}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
