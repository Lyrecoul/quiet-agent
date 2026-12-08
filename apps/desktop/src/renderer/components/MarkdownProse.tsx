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
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import mermaid from 'mermaid';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { Columns2 } from 'lucide-react';
import type { OutputMode } from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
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

function ensureMermaidInit(isDark: boolean) {
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme: isDark ? 'dark' : 'neutral',
    fontFamily: 'var(--font-sans)',
  });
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

  rawRef.current = rawText;
  streamingRef.current = streaming;

  useEffect(() => {
    if (!enabled) {
      shownRef.current = rawText.length;
      setShownLen(rawText.length);
      return;
    }

    // If text shrank (e.g. reset/regenerate), reset immediately
    if (rawText.length < shownRef.current) {
      shownRef.current = rawText.length;
      setShownLen(rawText.length);
    }

    if (shownRef.current >= rawText.length) return;

    let rafId = 0;
    let lastTs = performance.now();
    let carry = 0;

    const tick = (now: number) => {
      const dt = Math.min((now - lastTs) / 1000, 0.05);
      lastTs = now;

      const target = rawRef.current.length;
      const backlog = target - shownRef.current;

      if (backlog <= 0) {
        rafId = 0;
        return;
      }

      // Base calligraphic speed ~55 chars/sec; accelerates smoothly with backlog so long replies never lag
      const baseRate = streamingRef.current ? 55 : 140;
      const chaseRate = baseRate + backlog * (streamingRef.current ? 3.2 : 7.5);
      carry += chaseRate * dt;

      const step = Math.floor(carry);
      if (step >= 1) {
        carry -= step;
        const nextLen = Math.min(target, shownRef.current + step);
        shownRef.current = nextLen;
        setShownLen(nextLen);
      }

      if (shownRef.current < target) {
        rafId = requestAnimationFrame(tick);
      } else {
        rafId = 0;
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [rawText, streaming, enabled]);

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

  useEffect(() => {
    if (drafting) {
      setSvgHtml(null);
      setRenderError(null);
      return;
    }
    let cancelled = false;
    ensureMermaidInit(theme === 'ink');
    void (async () => {
      try {
        const { svg } = await mermaid.render(`mmd_${uid}_${Date.now()}`, source.trim());
        if (!cancelled) {
          setSvgHtml(svg);
          setRenderError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setRenderError(err instanceof Error ? err.message : 'Mermaid 语法解析失败');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [source, drafting, theme, uid]);

  const handleOpenInSplit = () => {
    const id = `mmd_${Date.now()}`;
    useAppStore.setState((s) => ({
      artifacts: {
        ...s.artifacts,
        [id]: {
          id,
          conversationId: s.activeConvId ?? 'scratch',
          title: 'Mermaid 图表.mmd',
          kind: 'markdown',
          updatedAt: new Date().toISOString(),
          content: `\`\`\`mermaid\n${source.trim()}\n\`\`\``,
        },
      },
    }));
    openArtifact(id);
  };

  return (
    <div className={`mermaid-card${showSource || renderError ? ' show-source' : ''}`}>
      <div className="mermaid-header">
        <span className={`mono${drafting ? ' shimmer' : ''}`}>
          {drafting ? '正在绘制 Mermaid 架构图…' : 'Mermaid · 图表预览'}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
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
  const [copied, setCopied] = useState(false);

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
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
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
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore
    }
  };

  return (
    <div className="code-card">
      <div className="code-header">
        <span className="mono">{language || 'text'}</span>
        {streaming ? (
          <span className="shimmer" style={{ fontSize: 11.5 }}>
            正在输出代码…
          </span>
        ) : (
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
        )}
      </div>
      <HighlightedCode code={code} language={language} streaming={streaming} />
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

function MdPre({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

function MdCode({ className, children }: { className?: string; children?: ReactNode }) {
  const { streaming, hasUnclosedFence, hasUnclosedMermaid, hasUnclosedMath } =
    useContext(StreamBlockContext);
  const match = /language-([\w-]+)/.exec(className || '');
  const rawText = String(children ?? '').replace(/\n$/, '');
  const isBlock = Boolean(match) || rawText.includes('\n');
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
  return (
    <a
      href={targetHref}
      className="md-link"
      title={targetHref ? `外部链接：${targetHref}` : undefined}
      onClick={(e) => {
        e.preventDefault();
        if (!targetHref) return;
        const label = extractPlainText(children).trim();
        useAppStore.getState().requestOpenExternalLink(targetHref, label);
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
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={STATIC_MD_COMPONENTS}>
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
      return {
        blocks: [],
        hasUnclosedFence: false,
        hasUnclosedMermaid: false,
        hasUnclosedMath: false,
      };
    }

    let safeText = sourceText;
    let unclosedFence = false;
    let unclosedMermaid = false;
    let unclosedMath = false;

    if (activeStreaming) {
      const fenceMatches = sourceText.match(/```/g);
      unclosedFence = Boolean(fenceMatches && fenceMatches.length % 2 === 1);
      if (unclosedFence) {
        const lastFenceIdx = sourceText.lastIndexOf('```');
        const tailHeader = sourceText.slice(lastFenceIdx + 3, lastFenceIdx + 20).trim().toLowerCase();
        unclosedMermaid = tailHeader.startsWith('mermaid');
        unclosedMath = tailHeader.startsWith('math');
        safeText = `${sourceText}\n\`\`\``;
      } else {
        const mathClosed = closeUnclosedStreamingMath(sourceText);
        safeText = mathClosed.text;
        unclosedMath = mathClosed.hasUnclosedMath;
      }
    }

    const withMathSentinels = preprocessMathMarkdown(safeText);

    return {
      blocks: splitTopLevelMarkdownBlocks(withMathSentinels),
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
