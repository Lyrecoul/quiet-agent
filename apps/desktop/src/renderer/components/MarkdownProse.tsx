import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import mermaid from 'mermaid';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { ChevronDown, ChevronUp, Columns2, Eye } from 'lucide-react';
import type { OutputMode } from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { useTransientFlag } from '../hooks/useTransientFlag';
import { CopyIconMorph } from './CopyIconMorph';
import { HighlightedCode } from './HighlightedCode';
import {
  closeUnclosedStreamingMath,
  DISPLAY_MATH_LANG,
  INLINE_MATH_PREFIX,
  INLINE_MATH_SUFFIX,
  preprocessMathMarkdown,
} from '../utils/mathMarkdown';
import { formatMathForCopy } from '../utils/mathSelection';
import { parseLocalFileHref } from '../utils/localLinks';

let lastMermaidIsDark: boolean | null = null;
function ensureMermaidInit(isDark: boolean) {
  if (lastMermaidIsDark === isDark) return;
  lastMermaidIsDark = isDark;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme: isDark ? 'dark' : 'neutral',
    fontFamily: 'var(--font-sans)',
  });
}

const MAX_MERMAID_SVG_CACHE = 40;
const mermaidSvgCache = new Map<string, string>();

function getCachedMermaidSvg(key: string): string | undefined {
  const hit = mermaidSvgCache.get(key);
  if (hit !== undefined) {
    mermaidSvgCache.delete(key);
    mermaidSvgCache.set(key, hit);
  }
  return hit;
}

function setCachedMermaidSvg(key: string, svg: string): void {
  if (mermaidSvgCache.has(key)) mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, svg);
  if (mermaidSvgCache.size > MAX_MERMAID_SVG_CACHE) {
    const oldest = mermaidSvgCache.keys().next().value;
    if (oldest !== undefined) mermaidSvgCache.delete(oldest);
  }
}

function hashStableId(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/**
 * Smoothly paces fast/bursty LLM token streams via requestAnimationFrame so the user
 * actually perceives the calligraphic Ink Blur-Reveal rhythm instead of jagged network bursts.
 * - Historical messages (streaming=false on mount) display instantaneously.
 * - Adaptive chase speed prevents falling behind on long fast outputs.
 */
function useSmoothedStream(rawText: string, streaming: boolean, enabled: boolean): {
  displayedText: string;
  isCatchingUp: boolean;
} {
  const [shownLen, setShownLen] = useState(() => (streaming && enabled ? 0 : rawText.length));
  const rawRef = useRef(rawText);
  const shownRef = useRef(shownLen);
  const streamingRef = useRef(streaming);
  const rafIdRef = useRef(0);
  const lastTsRef = useRef(0);
  const carryRef = useRef(0);

  rawRef.current = rawText;
  streamingRef.current = streaming;

  useEffect(() => {
    if (!enabled) {
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = 0;
      }
      carryRef.current = 0;
      shownRef.current = rawText.length;
      setShownLen(rawText.length);
      return;
    }

    // If text shrank (e.g. reset/regenerate), reset immediately
    if (rawText.length < shownRef.current) {
      carryRef.current = 0;
      shownRef.current = rawText.length;
      setShownLen(rawText.length);
    }

    if (shownRef.current >= rawText.length || rafIdRef.current !== 0) {
      return;
    }

    lastTsRef.current = performance.now();
    const tick = (now: number) => {
      const dt = Math.min((now - lastTsRef.current) / 1000, 0.05);
      lastTsRef.current = now;

      const target = rawRef.current.length;
      const backlog = target - shownRef.current;

      if (backlog <= 0) {
        rafIdRef.current = 0;
        carryRef.current = 0;
        return;
      }

      // Base calligraphic speed ~55 chars/sec; accelerates smoothly with backlog so long replies never lag
      const baseRate = streamingRef.current ? 55 : 140;
      const chaseRate = baseRate + backlog * (streamingRef.current ? 3.2 : 7.5);
      carryRef.current += chaseRate * dt;

      const step = Math.floor(carryRef.current);
      if (step >= 1) {
        carryRef.current -= step;
        const nextLen = Math.min(target, shownRef.current + step);
        shownRef.current = nextLen;
        setShownLen(nextLen);
      }

      if (shownRef.current < target) {
        rafIdRef.current = requestAnimationFrame(tick);
      } else {
        rafIdRef.current = 0;
        carryRef.current = 0;
      }
    };

    rafIdRef.current = requestAnimationFrame(tick);
  }, [rawText, streaming, enabled]);

  useEffect(() => {
    return () => {
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = 0;
      }
    };
  }, []);

  const displayedText = enabled ? rawText.slice(0, shownLen) : rawText;
  const isCatchingUp = enabled && shownLen < rawText.length;
  return { displayedText, isCatchingUp };
}

interface StreamBlockCtxValue {
  streaming: boolean;
  showInlineCursor: boolean;
  hasUnclosedFence: boolean;
  hasUnclosedMermaid: boolean;
  hasUnclosedMath: boolean;
}

const StreamBlockContext = createContext<StreamBlockCtxValue>({
  streaming: false,
  showInlineCursor: false,
  hasUnclosedFence: false,
  hasUnclosedMermaid: false,
  hasUnclosedMath: false,
});

/**
 * Splits a string into stable semantic micro-chunks (2-char CJK pairs / English words).
 * Because MD_COMPONENTS is module-level static, existing spans keep identical keys and
 * stay 100% mounted (zero blank flicker!), while ONLY newly revealed chunks mount fresh
 * with `.stream-chunk` (`blur(5.5px) -> 0`).
 */
const STREAM_TOKEN_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]{1,2}|[A-Za-z0-9_'-]+|\s+|[^\s]/g;

function wrapStreamingLeaves(node: ReactNode, keyPrefix = 's'): ReactNode {
  if (typeof node === 'string') {
    const tokens = node.match(STREAM_TOKEN_RE);
    if (!tokens) return node;
    return tokens.map((tok, i) => (
      <span key={`${keyPrefix}_${i}`} className="stream-chunk">
        {tok}
      </span>
    ));
  }
  if (Array.isArray(node)) {
    return node.map((child, idx) => wrapStreamingLeaves(child, `${keyPrefix}_${idx}`));
  }
  if (isValidElement<{ children?: ReactNode }>(node) && node.props.children !== undefined) {
    return cloneElement(node, undefined, wrapStreamingLeaves(node.props.children, keyPrefix));
  }
  return node;
}

/** Splits Markdown into top-level logical blocks while preserving fenced code/mermaid blocks intact. */
function splitTopLevelMarkdownBlocks(md: string): string[] {
  const lines = md.split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  let inFence = false;

  const flush = () => {
    const joined = current.join('\n').trim();
    if (joined) blocks.push(joined);
    current = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      if (!inFence) {
        if (current.length > 0) flush();
        inFence = true;
        current.push(line);
      } else {
        current.push(line);
        inFence = false;
        flush();
      }
      continue;
    }

    if (inFence) {
      current.push(line);
      continue;
    }

    if (trimmed === '') {
      flush();
    } else if (/^#{1,6}\s/.test(trimmed)) {
      if (current.length > 0) flush();
      current.push(line);
      flush();
    } else {
      current.push(line);
    }
  }
  flush();
  return blocks;
}

function WaterfallBlock({ delayMs, children }: { delayMs: number; children: ReactNode }) {
  const [done, setDone] = useState(false);
  return (
    <div
      className={`waterfall-block${done ? ' wf-done' : ''}`}
      style={{ '--wf-delay': `${delayMs}ms` } as CSSProperties}
      onAnimationEnd={() => setDone(true)}
    >
      {children}
    </div>
  );
}

function MermaidCard({
  source,
  drafting,
}: {
  source: string;
  drafting?: boolean;
}) {
  const theme = useAppStore((s) => s.settings.theme);
  const openArtifact = useAppStore((s) => s.openArtifact);
  const uid = useId().replace(/:/g, '');
  const [showSource, setShowSource] = useState(false);
  const [svgHtml, setSvgHtml] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [copied, triggerCopied] = useTransientFlag(1600);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(source.trim());
      triggerCopied();
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    if (drafting) {
      setSvgHtml(null);
      setRenderError(null);
      return;
    }
    const trimmed = source.trim();
    const isDark = theme === 'ink';
    const cacheKey = `${isDark ? 'dark' : 'light'}\0${trimmed}`;
    const cachedSvg = getCachedMermaidSvg(cacheKey);
    if (cachedSvg !== undefined) {
      setSvgHtml(cachedSvg);
      setRenderError(null);
      return;
    }

    let cancelled = false;
    ensureMermaidInit(isDark);
    void (async () => {
      try {
        const { svg } = await mermaid.render(`mmd_${uid}_${hashStableId(cacheKey)}`, trimmed);
        setCachedMermaidSvg(cacheKey, svg);
        if (!cancelled) {
          setSvgHtml(svg);
          setRenderError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setSvgHtml(null);
          setRenderError(err instanceof Error ? err.message : 'Mermaid 语法解析失败');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [source, drafting, theme, uid]);

  const handleOpenInSplit = () => {
    const trimmed = source.trim();
    useAppStore.setState((s) => {
      const convId = s.activeConvId ?? 'scratch';
      const id = `mmd_${hashStableId(`${convId}:${trimmed}`)}`;
      return {
        artifacts: {
          ...s.artifacts,
          [id]: {
            id,
            conversationId: convId,
            title: 'Mermaid 图表.mmd',
            kind: 'markdown',
            updatedAt: new Date().toISOString(),
            content: `\`\`\`mermaid\n${trimmed}\n\`\`\``,
          },
        },
      };
    });
    const convId = useAppStore.getState().activeConvId ?? 'scratch';
    openArtifact(`mmd_${hashStableId(`${convId}:${trimmed}`)}`);
  };

  return (
    <div className={`mermaid-card${showSource || renderError ? ' show-source' : ''}`}>
      <div className="mermaid-header">
        <span className={`mono${drafting ? ' shimmer' : ''}`}>
          {drafting ? '正在绘制 Mermaid 架构图…' : 'Mermaid · 图表预览'}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {!drafting && (
            <button
              type="button"
              className="btn-ghost"
              style={{
                height: 22,
                fontSize: 11.5,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                color: copied ? 'var(--status-success)' : undefined,
                transition: 'color 200ms var(--ease-decel)',
              }}
              onClick={() => void handleCopy()}
            >
              <CopyIconMorph copied={copied} size={12} />
              <span>{copied ? '已复制' : '复制'}</span>
            </button>
          )}
          <button
            type="button"
            className="btn-ghost"
            style={{ height: 22, fontSize: 11.5 }}
            onClick={() => setShowSource((v) => !v)}
          >
            {showSource ? '预览' : '源码'}
          </button>
          <button
            type="button"
            className="btn-ghost"
            style={{ height: 22, fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 4 }}
            onClick={handleOpenInSplit}
          >
            <Columns2 size={12} strokeWidth={1.6} />
            分屏
          </button>
        </div>
      </div>

      <div className="mermaid-stage">
        {drafting ? (
          <div className="mermaid-drafting">
            <div className="mermaid-skeleton-bars" aria-hidden="true">
              <div className="mermaid-skel-node" />
              <div className="mermaid-skel-node" />
              <div className="mermaid-skel-node" />
            </div>
            <span className="shimmer" style={{ fontSize: 12 }}>
              正在绘制 Mermaid 架构图…
            </span>
          </div>
        ) : renderError ? (
          <div
            style={{
              fontSize: 12,
              color: 'var(--status-danger)',
              fontFamily: 'var(--font-mono)',
              padding: '6px 8px',
              wordBreak: 'break-word',
            }}
          >
            Mermaid 渲染失败：{renderError}
          </div>
        ) : svgHtml ? (
          <div
            className="mermaid-svg-wrap"
            style={{ display: 'flex', justifyContent: 'center', overflowX: 'auto' }}
            dangerouslySetInnerHTML={{ __html: svgHtml }}
          />
        ) : (
          <span className="shimmer" style={{ fontSize: 12 }}>
            正在显影图表…
          </span>
        )}
      </div>

      <pre className="mermaid-source">{source}</pre>
    </div>
  );
}

function MathInline({ tex }: { tex: string }) {
  const html = useMemo(() => {
    try {
      return katex.renderToString(tex, {
        displayMode: false,
        output: 'html',
        throwOnError: false,
        strict: 'ignore',
      });
    } catch {
      return null;
    }
  }, [tex]);

  if (!html) {
    return (
      <code className="math-fallback" data-math-tex={tex} data-math-display="inline">
        {tex}
      </code>
    );
  }

  return (
    <span
      className="math-inline"
      data-math-tex={tex}
      data-math-display="inline"
      aria-label={tex}
      draggable={false}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

function MathBlock({ tex, drafting }: { tex: string; drafting?: boolean }) {
  const [copied, triggerCopied] = useTransientFlag(1600);

  const rendered = useMemo(() => {
    const clean = tex.trim();
    if (!clean) return { html: null as string | null, incomplete: true };
    if (drafting) {
      try {
        return {
          html: katex.renderToString(clean, {
            displayMode: true,
            output: 'html',
            throwOnError: true,
            strict: 'ignore',
          }),
          incomplete: false,
        };
      } catch {
        return { html: null, incomplete: true };
      }
    }
    try {
      return {
        html: katex.renderToString(clean, {
          displayMode: true,
          output: 'html',
          throwOnError: false,
          strict: 'ignore',
        }),
        incomplete: false,
      };
    } catch {
      return { html: null, incomplete: true };
    }
  }, [tex, drafting]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(formatMathForCopy(tex, 'block'));
      triggerCopied();
    } catch {
      // ignore
    }
  };

  if (rendered.incomplete || !rendered.html) {
    return (
      <div className="math-block drafting">
        <span className="shimmer math-drafting-label">正在排版数学公式…</span>
        <pre className="math-drafting-source">{tex.trim()}</pre>
      </div>
    );
  }

  return (
    <div className="math-block">
      <div className="math-block-scroll">
        <span
          className="math-block-inner"
          data-math-tex={tex.trim()}
          data-math-display="block"
          aria-label={tex.trim()}
          draggable={false}
          dangerouslySetInnerHTML={{ __html: rendered.html }}
        />
      </div>
      {!drafting && (
        <button
          type="button"
          className="math-copy-btn"
          title={copied ? '已复制公式 Markdown' : '复制公式（单行 Markdown）'}
          onClick={() => void handleCopy()}
        >
          <CopyIconMorph copied={copied} size={12.5} />
        </button>
      )}
    </div>
  );
}

function CodeCard({ language, code, streaming }: { language: string; code: string; streaming?: boolean }) {
  const openArtifact = useAppStore((s) => s.openArtifact);
  const [copied, triggerCopied] = useTransientFlag(1600);
  const [expanded, setExpanded] = useState(false);

  const lineCount = useMemo(() => (code ? code.split('\n').length : 0), [code]);
  const lowerLang = (language || '').toLowerCase();
  const isSvgSnippet = useMemo(
    () =>
      lowerLang === 'svg' ||
      ((lowerLang === 'xml' || lowerLang === 'html' || !lowerLang) &&
        /^(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(code.trim())),
    [lowerLang, code]
  );
  const isPreviewable =
    isSvgSnippet || ['html', 'htm', 'csv', 'tsv', 'json', 'markdown', 'md'].includes(lowerLang);
  const isCollapsible = !streaming && lineCount > 28;
  const isCollapsed = isCollapsible && !expanded;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      triggerCopied();
    } catch {
      // ignore
    }
  };

  const handleOpenInSplit = () => {
    const convId = useAppStore.getState().activeConvId ?? 'scratch';
    const resolvedLang = isSvgSnippet ? 'svg' : lowerLang || 'text';
    const resolvedKind =
      lowerLang === 'html' || lowerLang === 'htm'
        ? 'html'
        : lowerLang === 'markdown' || lowerLang === 'md'
          ? 'markdown'
          : 'code';
    const id = `code_${hashStableId(`${convId}:${resolvedLang}:${code}`)}`;
    useAppStore.setState((s) => ({
      artifacts: {
        ...s.artifacts,
        [id]: {
          id,
          conversationId: convId,
          title: isSvgSnippet
            ? 'SVG 图形.svg'
            : language
              ? `代码片段.${lowerLang}`
              : '代码片段.txt',
          kind: resolvedKind,
          language: resolvedLang,
          content: code,
          updatedAt: new Date().toISOString(),
        },
      },
    }));
    openArtifact(id, isPreviewable ? { viewMode: 'preview' } : undefined);
  };

  return (
    <div className="code-card">
      <div className="code-header">
        <span className="code-header-meta">
          <span className="mono">{language || 'text'}</span>
          {!streaming && lineCount >= 5 && (
            <span className="code-line-count mono">· {lineCount} 行</span>
          )}
        </span>
        {streaming ? (
          <span className="shimmer" style={{ fontSize: 11.5 }}>
            正在输出代码…
          </span>
        ) : (
          <div className="code-header-actions">
            {(isPreviewable || lineCount >= 8) && (
              <button
                type="button"
                className="btn-ghost"
                style={{
                  height: 22,
                  fontSize: 11.5,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                }}
                title={isPreviewable ? '在右侧分屏中实时预览' : '在右侧分屏中查看代码'}
                onClick={handleOpenInSplit}
              >
                {isPreviewable ? (
                  <Eye size={12} strokeWidth={1.6} />
                ) : (
                  <Columns2 size={12} strokeWidth={1.6} />
                )}
                <span>{isPreviewable ? '预览' : '分屏'}</span>
              </button>
            )}
            <button
              type="button"
              className="btn-ghost"
              style={{
                height: 22,
                fontSize: 11.5,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                color: copied ? 'var(--status-success)' : undefined,
                transition: 'color 200ms var(--ease-decel)',
              }}
              onClick={() => void handleCopy()}
            >
              <CopyIconMorph copied={copied} size={12} />
              <span>{copied ? '已复制' : '复制'}</span>
            </button>
          </div>
        )}
      </div>
      <div className={`code-body-wrap${isCollapsed ? ' is-collapsed' : ''}`}>
        <HighlightedCode code={code} language={language} streaming={streaming} />
        {isCollapsed && <div className="code-collapse-fade" aria-hidden="true" />}
      </div>
      {isCollapsible && (
        <button
          type="button"
          className="code-expand-bar"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? (
            <>
              <ChevronUp size={13} strokeWidth={1.7} />
              <span>收起代码</span>
            </>
          ) : (
            <>
              <ChevronDown size={13} strokeWidth={1.7} />
              <span>展开全部 {lineCount} 行</span>
            </>
          )}
        </button>
      )}
    </div>
  );
}

/* ============================================================================
   Module-level static Markdown components (NEVER recreated per render!)
   Prevents React from unmounting/remounting lists & code blocks on every token.
   ============================================================================ */
function MdParagraph({ children }: { children?: ReactNode }) {
  const { streaming, showInlineCursor } = useContext(StreamBlockContext);
  return (
    <p>
      {streaming ? wrapStreamingLeaves(children, 'p') : children}
      {showInlineCursor && <span className="stream-cursor" aria-hidden="true" />}
    </p>
  );
}

function MdH1({ children }: { children?: ReactNode }) {
  const { streaming, showInlineCursor } = useContext(StreamBlockContext);
  return (
    <h1>
      {streaming ? wrapStreamingLeaves(children, 'h1') : children}
      {showInlineCursor && <span className="stream-cursor" aria-hidden="true" />}
    </h1>
  );
}

function MdH2({ children }: { children?: ReactNode }) {
  const { streaming, showInlineCursor } = useContext(StreamBlockContext);
  return (
    <h2>
      {streaming ? wrapStreamingLeaves(children, 'h2') : children}
      {showInlineCursor && <span className="stream-cursor" aria-hidden="true" />}
    </h2>
  );
}

function MdH3({ children }: { children?: ReactNode }) {
  const { streaming, showInlineCursor } = useContext(StreamBlockContext);
  return (
    <h3>
      {streaming ? wrapStreamingLeaves(children, 'h3') : children}
      {showInlineCursor && <span className="stream-cursor" aria-hidden="true" />}
    </h3>
  );
}

function MdLi({ children }: { children?: ReactNode }) {
  const { streaming } = useContext(StreamBlockContext);
  return <li>{streaming ? wrapStreamingLeaves(children, 'li') : children}</li>;
}

function MdUl({ children }: { children?: ReactNode }) {
  const { showInlineCursor } = useContext(StreamBlockContext);
  if (!showInlineCursor) return <ul>{children}</ul>;
  const items = Children.toArray(children);
  return (
    <ul>
      {items.map((child, idx) => {
        if (idx === items.length - 1 && isValidElement<{ children?: ReactNode }>(child)) {
          return cloneElement(
            child,
            undefined,
            <>
              {child.props.children}
              <span className="stream-cursor" aria-hidden="true" />
            </>
          );
        }
        return child;
      })}
    </ul>
  );
}

function MdOl({ children }: { children?: ReactNode }) {
  const { showInlineCursor } = useContext(StreamBlockContext);
  if (!showInlineCursor) return <ol>{children}</ol>;
  const items = Children.toArray(children);
  return (
    <ol>
      {items.map((child, idx) => {
        if (idx === items.length - 1 && isValidElement<{ children?: ReactNode }>(child)) {
          return cloneElement(
            child,
            undefined,
            <>
              {child.props.children}
              <span className="stream-cursor" aria-hidden="true" />
            </>
          );
        }
        return child;
      })}
    </ol>
  );
}

function MdTable({ children }: { children?: ReactNode }) {
  return (
    <div className="editorial-table-wrap">
      <table className="editorial-table">{children}</table>
    </div>
  );
}

const InsidePreContext = createContext(false);

function MdPre({ children }: { children?: ReactNode }) {
  return <InsidePreContext.Provider value={true}>{children}</InsidePreContext.Provider>;
}

function MdCode({ className, children }: { className?: string; children?: ReactNode }) {
  const insidePre = useContext(InsidePreContext);
  const { streaming, hasUnclosedFence, hasUnclosedMermaid, hasUnclosedMath } =
    useContext(StreamBlockContext);
  const match = /language-([\w-]+)/.exec(className || '');
  const rawText = String(children ?? '').replace(/\n$/, '');
  const isBlock = insidePre || Boolean(match) || rawText.includes('\n');
  if (!isBlock) {
    if (rawText.startsWith(INLINE_MATH_PREFIX) && rawText.endsWith(INLINE_MATH_SUFFIX)) {
      const tex = rawText.slice(INLINE_MATH_PREFIX.length, -INLINE_MATH_SUFFIX.length);
      return <MathInline tex={tex} />;
    }
    return <code>{children}</code>;
  }
  const lang = (match?.[1] ?? '').toLowerCase();
  if (lang === DISPLAY_MATH_LANG || lang === 'math') {
    return <MathBlock tex={rawText} drafting={streaming && hasUnclosedMath} />;
  }
  if (lang === 'mermaid') {
    return <MermaidCard source={rawText} drafting={streaming && hasUnclosedMermaid} />;
  }
  return <CodeCard language={lang} code={rawText} streaming={streaming && hasUnclosedFence} />;
}

function extractPlainText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractPlainText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractPlainText(node.props.children);
  return '';
}

function MdLink({ href, children }: { href?: string; children?: ReactNode }) {
  const { streaming } = useContext(StreamBlockContext);
  const targetHref = href ?? '';
  const localLink = useMemo(() => parseLocalFileHref(targetHref), [targetHref]);
  const isHashAnchor = targetHref.trim().startsWith('#');
  return (
    <a
      href={targetHref}
      className={localLink ? 'md-link md-link-local' : 'md-link'}
      title={
        localLink
          ? `点击预览或使用系统方式打开：${localLink.filePath}${localLink.lineLabel ? ` (${localLink.lineLabel})` : ''}`
          : targetHref && !isHashAnchor
            ? `外部链接：${targetHref}`
            : undefined
      }
      onClick={(e) => {
        e.preventDefault();
        if (!targetHref || isHashAnchor) return;
        const label = extractPlainText(children).trim();
        if (localLink) {
          void useAppStore.getState().openLocalFilePreview(targetHref, label);
        } else {
          useAppStore.getState().requestOpenExternalLink(targetHref, label);
        }
      }}
    >
      {streaming ? wrapStreamingLeaves(children, 'a') : children}
    </a>
  );
}

const STATIC_MD_COMPONENTS: Components = {
  p: MdParagraph,
  h1: MdH1,
  h2: MdH2,
  h3: MdH3,
  li: MdLi,
  ul: MdUl,
  ol: MdOl,
  a: MdLink,
  table: MdTable,
  pre: MdPre,
  code: MdCode,
};

const REMARK_PLUGINS = [remarkGfm];

function markdownUrlTransform(value: string): string {
  const trimmed = value.trim();
  if (
    /^(?:file|sandbox|workspace):/i.test(trimmed) ||
    /^[a-zA-Z]:[\\/]/.test(trimmed)
  ) {
    return trimmed;
  }
  if (/^[^:/\\]+\.[a-zA-Z0-9]{1,12}:\d+(?:-\d+)?(?::\d+)?$/.test(trimmed)) {
    return trimmed;
  }
  return defaultUrlTransform(value);
}

const SingleMarkdownBlock = memo(function SingleMarkdownBlock({
  content,
  streaming = false,
  isLastBlock = false,
  hasUnclosedFence = false,
  hasUnclosedMermaid = false,
  hasUnclosedMath = false,
}: {
  content: string;
  streaming?: boolean;
  isLastBlock?: boolean;
  hasUnclosedFence?: boolean;
  hasUnclosedMermaid?: boolean;
  hasUnclosedMath?: boolean;
}) {
  const ctxValue = useMemo<StreamBlockCtxValue>(
    () => ({
      streaming,
      showInlineCursor: streaming && isLastBlock && !hasUnclosedFence && !hasUnclosedMath,
      hasUnclosedFence,
      hasUnclosedMermaid,
      hasUnclosedMath,
    }),
    [streaming, isLastBlock, hasUnclosedFence, hasUnclosedMermaid, hasUnclosedMath]
  );

  return (
    <StreamBlockContext.Provider value={ctxValue}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        components={STATIC_MD_COMPONENTS}
        urlTransform={markdownUrlTransform}
      >
        {content}
      </ReactMarkdown>
    </StreamBlockContext.Provider>
  );
});

/**
 * High-fidelity Quiet Agent Markdown renderer matching design-showcase.html:
 * - Zero blank flicker: static `STATIC_MD_COMPONENTS` + memoized completed blocks ensure
 *   lists & code cards NEVER unmount/remount while streaming.
 * - Calligraphic pacing: `useSmoothedStream` turns jagged fast LLM bursts into silky
 *   ink-on-paper flow so `inkBlurReveal` (`blur(5.5px) -> 0`) is clearly felt.
 * - Waterfall mode: buffers during generation, then cascades every top-level block at
 *   115ms intervals with diagonal 172° spotlight mask (`spotlightWaterfall` 660ms).
 */
const LINE_START_FENCE_RE = /^[ \t]{0,3}```([^\n]*)/gm;

function findStablePrefixBoundaries(text: string, fromOffset: number): number[] {
  const boundaries: number[] = [];
  let inFence = false;
  let inDollarBlock = false;
  let inBracketBlock = false;
  let pos = fromOffset;
  const len = text.length;

  while (pos < len) {
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl === -1 ? len : nl;
    const line = text.slice(pos, lineEnd);
    const trimmed = line.trim();

    if (/^[ \t]{0,3}```/.test(line)) {
      inFence = !inFence;
    } else if (!inFence) {
      let dPos = 0;
      while (dPos < line.length) {
        const idx = line.indexOf('$$', dPos);
        if (idx === -1) break;
        if (idx === 0 || line[idx - 1] !== '\\') {
          inDollarBlock = !inDollarBlock;
        }
        dPos = idx + 2;
      }
      if (!inDollarBlock) {
        let bPos = 0;
        while (bPos < line.length) {
          const openIdx = line.indexOf('\\[', bPos);
          const closeIdx = line.indexOf('\\]', bPos);
          if (openIdx === -1 && closeIdx === -1) break;
          if (openIdx !== -1 && (closeIdx === -1 || openIdx < closeIdx)) {
            if (openIdx === 0 || line[openIdx - 1] !== '\\') inBracketBlock = true;
            bPos = openIdx + 2;
          } else {
            if (closeIdx === 0 || line[closeIdx - 1] !== '\\') inBracketBlock = false;
            bPos = closeIdx + 2;
          }
        }
      }
      if (
        trimmed === '' &&
        nl !== -1 &&
        nl + 1 < len &&
        !inFence &&
        !inDollarBlock &&
        !inBracketBlock
      ) {
        boundaries.push(nl + 1);
      }
    }

    if (nl === -1) break;
    pos = nl + 1;
  }

  return boundaries;
}

export const MarkdownProse = memo(function MarkdownProse({
  content,
  streaming = false,
  mode = 'stream',
  animateWaterfall = false,
}: {
  content: string;
  streaming?: boolean;
  mode?: OutputMode;
  animateWaterfall?: boolean;
}) {
  const wasStreamingRef = useRef(streaming);
  const [playWaterfall, setPlayWaterfall] = useState(animateWaterfall);
  const prefixCacheRef = useRef<{ stableEnd: number; prefix: string; blocks: string[] }>({
    stableEnd: 0,
    prefix: '',
    blocks: [],
  });

  useEffect(() => {
    if (wasStreamingRef.current && !streaming && mode === 'waterfall') {
      setPlayWaterfall(true);
    }
    wasStreamingRef.current = streaming;
  }, [streaming, mode]);

  const { displayedText, isCatchingUp } = useSmoothedStream(
    content,
    streaming,
    mode === 'stream'
  );
  const activeStreaming = mode === 'stream' && (streaming || isCatchingUp);

  const { blocks, hasUnclosedFence, hasUnclosedMermaid, hasUnclosedMath } = useMemo(() => {
    const sourceText = mode === 'stream' ? displayedText : content;
    if (!sourceText) {
      prefixCacheRef.current = { stableEnd: 0, prefix: '', blocks: [] };
      return {
        blocks: [],
        hasUnclosedFence: false,
        hasUnclosedMermaid: false,
        hasUnclosedMath: false,
      };
    }

    const cache = prefixCacheRef.current;
    if (cache.stableEnd > 0 && !sourceText.startsWith(cache.prefix)) {
      cache.stableEnd = 0;
      cache.prefix = '';
      cache.blocks = [];
    }

    if (activeStreaming && sourceText.length - cache.stableEnd > 512) {
      const boundaries = findStablePrefixBoundaries(sourceText, cache.stableEnd);
      if (boundaries.length >= 2) {
        const nextStableEnd = boundaries[boundaries.length - 2]!;
        if (nextStableEnd > cache.stableEnd) {
          const settledSlice = sourceText.slice(cache.stableEnd, nextStableEnd);
          const settledBlocks = splitTopLevelMarkdownBlocks(preprocessMathMarkdown(settledSlice));
          cache.blocks = [...cache.blocks, ...settledBlocks];
          cache.stableEnd = nextStableEnd;
          cache.prefix = sourceText.slice(0, nextStableEnd);
        }
      }
    }

    const tailText = cache.stableEnd > 0 ? sourceText.slice(cache.stableEnd) : sourceText;
    let safeTail = tailText;
    let unclosedFence = false;
    let unclosedMermaid = false;
    let unclosedMath = false;

    if (activeStreaming) {
      LINE_START_FENCE_RE.lastIndex = 0;
      let openHeader: string | null = null;
      let fenceMatch: RegExpExecArray | null;
      while ((fenceMatch = LINE_START_FENCE_RE.exec(tailText)) !== null) {
        if (openHeader === null) {
          openHeader = (fenceMatch[1] ?? '').trim().toLowerCase();
        } else {
          openHeader = null;
        }
      }
      if (openHeader !== null) {
        unclosedFence = true;
        unclosedMermaid = openHeader.startsWith('mermaid');
        unclosedMath = openHeader.startsWith('math');
        safeTail = `${tailText}\n\`\`\``;
      } else {
        const mathClosed = closeUnclosedStreamingMath(tailText);
        safeTail = mathClosed.text;
        unclosedMath = mathClosed.hasUnclosedMath;
      }
    }

    const tailBlocks = splitTopLevelMarkdownBlocks(preprocessMathMarkdown(safeTail));
    const combinedBlocks =
      cache.blocks.length > 0 ? [...cache.blocks, ...tailBlocks] : tailBlocks;

    return {
      blocks: combinedBlocks,
      hasUnclosedFence: unclosedFence,
      hasUnclosedMermaid: unclosedMermaid,
      hasUnclosedMath: unclosedMath,
    };
  }, [displayedText, content, mode, activeStreaming]);

  if (mode === 'waterfall' && streaming) {
    return (
      <p style={{ margin: '6px 0' }}>
        <span className="shimmer" style={{ fontFamily: 'var(--font-sans)', fontSize: 13 }}>
          正在整理回复内容…
        </span>
      </p>
    );
  }

  if (mode === 'waterfall' && playWaterfall) {
    return (
      <>
        {blocks.map((block, idx) => (
          <WaterfallBlock key={idx} delayMs={idx * 115}>
            <SingleMarkdownBlock content={block} />
          </WaterfallBlock>
        ))}
      </>
    );
  }

  return (
    <>
      {blocks.map((block, idx) => {
        const isLast = idx === blocks.length - 1;
        return (
          <SingleMarkdownBlock
            key={idx}
            content={block}
            streaming={activeStreaming && isLast}
            isLastBlock={isLast}
            hasUnclosedFence={isLast && hasUnclosedFence}
            hasUnclosedMermaid={isLast && hasUnclosedMermaid}
            hasUnclosedMath={isLast && hasUnclosedMath}
          />
        );
      })}
    </>
  );
});
