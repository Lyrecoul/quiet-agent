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
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { ChevronDown, ChevronUp, Columns2, CornerDownLeft, Eye } from 'lucide-react';
import type { OutputMode } from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { useTransientFlag } from '../hooks/useTransientFlag';
import { CopyIconMorph } from './CopyIconMorph';
import { HighlightedCode } from './HighlightedCode';
import { writeTextToClipboard } from '../utils/clipboard';
import {
  closeUnclosedStreamingMath,
  DISPLAY_MATH_LANG,
  INLINE_MATH_PREFIX,
  INLINE_MATH_SUFFIX,
  preprocessMathMarkdown,
} from '../utils/mathMarkdown';
import { formatMathForCopy } from '../utils/mathSelection';
import {
  extractMarkdownFootnotes,
  INLINE_FOOTNOTE_PREFIX,
  INLINE_FOOTNOTE_SUFFIX,
  type FootnoteItem,
} from '../utils/footnotesMarkdown';
import { parseLocalFileHref } from '../utils/localLinks';

type MermaidApi = (typeof import('mermaid'))['default'];
let mermaidModulePromise: Promise<MermaidApi> | null = null;
let mermaidRenderQueue: Promise<void> = Promise.resolve();
let lastMermaidIsDark: boolean | null = null;

function loadMermaid(): Promise<MermaidApi> {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import('mermaid').then((m) => m.default);
  }
  return mermaidModulePromise;
}

function resolveMermaidFontFamily(): string {
  try {
    const val = getComputedStyle(document.documentElement).getPropertyValue('--font-sans').trim();
    if (val) return val;
  } catch {
    // ignore
  }
  return 'Inter, -apple-system, BlinkMacSystemFont, sans-serif';
}

function ensureMermaidInit(mermaidApi: MermaidApi, isDark: boolean) {
  if (lastMermaidIsDark === isDark) return;
  lastMermaidIsDark = isDark;
  mermaidApi.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme: isDark ? 'dark' : 'neutral',
    fontFamily: resolveMermaidFontFamily(),
  });
}

function normalizeMermaidSvgForImg(rawSvg: string): string {
  const trimmed = rawSvg.trim();
  if (/<svg\b[^>]*\bxmlns\s*=/i.test(trimmed)) return trimmed;
  return trimmed.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
}

function enqueueMermaidRender(
  id: string,
  source: string,
  isDark: boolean
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const run = async () => {
      try {
        const mermaidApi = await loadMermaid();
        ensureMermaidInit(mermaidApi, isDark);
        const { svg } = await mermaidApi.render(id, source);
        resolve(normalizeMermaidSvgForImg(svg));
      } catch (err) {
        reject(err);
      }
    };
    mermaidRenderQueue = mermaidRenderQueue.then(run, run);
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
  if (isValidElement<{ children?: ReactNode }>(node)) {
    if (node.type === MdCode || node.type === 'code') {
      return node;
    }
    if (node.props.children !== undefined) {
      return cloneElement(node, undefined, wrapStreamingLeaves(node.props.children, keyPrefix));
    }
  }
  return node;
}

const TOP_LEVEL_OL_RE = /^[ \t]{0,3}\d+[.)][ \t]+/;
const TOP_LEVEL_UL_RE = /^[ \t]{0,3}[-*+][ \t]+/;
const INDENTED_LIST_CONT_RE = /^(?: {2,}|\t)\S/;
const FENCE_MARKER_RE = /^([ \t]{0,3})(`{3,}|~{3,})/;

function getTopLevelListKind(line: string): 'ol' | 'ul' | null {
  if (TOP_LEVEL_OL_RE.test(line)) return 'ol';
  if (TOP_LEVEL_UL_RE.test(line)) return 'ul';
  return null;
}

function isIndentedListContinuation(line: string): boolean {
  return INDENTED_LIST_CONT_RE.test(line);
}

function isClosingFenceMarker(line: string, fenceChar: string, fenceLen: number): boolean {
  let idx = 0;
  while (idx < line.length && (line[idx] === ' ' || line[idx] === '\t')) idx++;
  let count = 0;
  while (idx < line.length && line[idx] === fenceChar) {
    count++;
    idx++;
  }
  if (count < fenceLen) return false;
  while (idx < line.length) {
    if (line[idx] !== ' ' && line[idx] !== '\t') return false;
    idx++;
  }
  return true;
}

/** Splits Markdown into top-level logical blocks while preserving fenced blocks and loose lists intact. */
function splitTopLevelMarkdownBlocks(md: string): string[] {
  const lines = md.split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  let currentListKind: 'ol' | 'ul' | null = null;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceIsIndentedInList = false;

  const flush = () => {
    const joined = current.join('\n').trim();
    if (joined) blocks.push(joined);
    current = [];
    currentListKind = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (inFence) {
      current.push(line);
      if (isClosingFenceMarker(line, fenceChar, fenceLen)) {
        inFence = false;
        const wasIndented = fenceIsIndentedInList;
        fenceIsIndentedInList = false;
        if (!wasIndented) {
          flush();
        }
      }
      continue;
    }

    const fenceMatch = FENCE_MARKER_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[2]!;
      const indentedInList = currentListKind !== null && isIndentedListContinuation(line);
      if (!indentedInList && current.length > 0) {
        flush();
      }
      inFence = true;
      fenceChar = marker[0]!;
      fenceLen = marker.length;
      fenceIsIndentedInList = indentedInList;
      current.push(line);
      continue;
    }

    if (trimmed === '') {
      if (currentListKind !== null) {
        let nextNonBlank: string | null = null;
        for (let j = i + 1; j < lines.length; j++) {
          if (lines[j]!.trim() !== '') {
            nextNonBlank = lines[j]!;
            break;
          }
        }
        if (
          nextNonBlank !== null &&
          (isIndentedListContinuation(nextNonBlank) ||
            getTopLevelListKind(nextNonBlank) === currentListKind)
        ) {
          current.push('');
          continue;
        }
      }
      flush();
    } else if (/^#{1,6}\s/.test(trimmed)) {
      if (current.length > 0) flush();
      current.push(line);
      flush();
    } else {
      if (currentListKind === null) {
        const kind = getTopLevelListKind(line);
        if (kind !== null) {
          currentListKind = kind;
        }
      }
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

const MermaidCard = memo(function MermaidCard({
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
  const [svgBlobUrl, setSvgBlobUrl] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [copied, triggerCopied] = useTransientFlag(1600);

  useEffect(() => {
    if (!svgHtml) {
      setSvgBlobUrl(null);
      return;
    }
    const blob = new Blob([svgHtml], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    setSvgBlobUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [svgHtml]);

  const handleCopy = async () => {
    try {
      await writeTextToClipboard(source.trim());
      triggerCopied();
    } catch {
      useAppStore.getState().showToast('复制失败，请检查剪贴板权限');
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
    void enqueueMermaidRender(`mmd_${uid}_${hashStableId(cacheKey)}`, trimmed, isDark)
      .then((svg) => {
        setCachedMermaidSvg(cacheKey, svg);
        if (!cancelled) {
          setSvgHtml(svg);
          setRenderError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setSvgHtml(null);
          setRenderError(err instanceof Error ? err.message : 'Mermaid 语法解析失败');
        }
      });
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
            ephemeral: true,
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
              className={`btn-ghost${copied ? ' is-copied' : ''}`}
              title={copied ? '已复制' : '复制 Mermaid 源码'}
              style={{
                height: 22,
                fontSize: 11.5,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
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
        ) : svgBlobUrl ? (
          <div
            className="mermaid-svg-wrap"
            style={{ display: 'flex', justifyContent: 'center', overflowX: 'auto' }}
          >
            <img
              src={svgBlobUrl}
              alt="Mermaid diagram"
              style={{ maxWidth: '100%', height: 'auto', display: 'block' }}
              draggable={false}
            />
          </div>
        ) : (
          <span className="shimmer" style={{ fontSize: 12 }}>
            正在显影图表…
          </span>
        )}
      </div>

      <pre className="mermaid-source">{source}</pre>
    </div>
  );
});

const MathInline = memo(function MathInline({ tex }: { tex: string }) {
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
});

const MathBlock = memo(function MathBlock({ tex, drafting }: { tex: string; drafting?: boolean }) {
  const [copied, triggerCopied] = useTransientFlag(1600);
  const [throttledTex, setThrottledTex] = useState(tex);

  useEffect(() => {
    if (!drafting) {
      setThrottledTex(tex);
      return;
    }
    const timer = window.setTimeout(() => setThrottledTex(tex), 150);
    return () => window.clearTimeout(timer);
  }, [tex, drafting]);

  const effectiveTex = drafting ? throttledTex : tex;

  const rendered = useMemo(() => {
    const clean = effectiveTex.trim();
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
  }, [effectiveTex, drafting]);

  const handleCopy = async () => {
    try {
      await writeTextToClipboard(formatMathForCopy(tex, 'block'));
      triggerCopied();
    } catch {
      useAppStore.getState().showToast('复制失败，请检查剪贴板权限');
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
});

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
      await writeTextToClipboard(code);
      triggerCopied();
    } catch {
      useAppStore.getState().showToast('复制失败，请检查剪贴板权限');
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
          ephemeral: true,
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
              className={`btn-ghost${copied ? ' is-copied' : ''}`}
              title={copied ? '已复制' : '复制代码'}
              style={{
                height: 22,
                fontSize: 11.5,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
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

function MdOl({ children, start }: { children?: ReactNode; start?: number }) {
  const { showInlineCursor } = useContext(StreamBlockContext);
  if (!showInlineCursor) return <ol start={start}>{children}</ol>;
  const items = Children.toArray(children);
  return (
    <ol start={start}>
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

function toSafeDomKey(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, (c) => `_${c.charCodeAt(0).toString(16)}`);
}

function findScrollContainer(el: HTMLElement | null): HTMLElement | null {
  if (!el) return null;
  const known = el.closest<HTMLElement>('.stage-scroll, .artifact-body, .settings-body');
  if (known) return known;
  let cur = el.parentElement;
  while (cur) {
    const oy = window.getComputedStyle(cur).overflowY;
    if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && cur.scrollHeight > cur.clientHeight + 1) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

function scrollElementIntoReadingZone(el: HTMLElement): void {
  const container = findScrollContainer(el);
  if (!container) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
  const elRect = el.getBoundingClientRect();
  const cRect = container.getBoundingClientRect();
  const relativeTop = elRect.top - cRect.top + container.scrollTop;
  const targetTop = relativeTop - container.clientHeight * 0.38 + elRect.height * 0.5;
  const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
  container.scrollTo({
    top: Math.max(0, Math.min(maxScroll, targetTop)),
    behavior: 'smooth',
  });
}

interface FootnoteCtxValue {
  scopeId: string;
  byId: Record<string, FootnoteItem>;
  registerRef: (id: string, refEl: HTMLButtonElement | null) => void;
  unregisterRef: (id: string, refEl: HTMLButtonElement | null) => void;
  onJumpToFootnote: (id: string, refEl: HTMLButtonElement | null) => void;
}

const FootnoteContext = createContext<FootnoteCtxValue>({
  scopeId: '',
  byId: {},
  registerRef: () => {},
  unregisterRef: () => {},
  onJumpToFootnote: () => {},
});

function FootnoteRef({ id }: { id: string }) {
  const { scopeId, byId, registerRef, unregisterRef, onJumpToFootnote } =
    useContext(FootnoteContext);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const item = byId[id];

  useEffect(() => {
    const el = btnRef.current;
    registerRef(id, el);
    return () => {
      unregisterRef(id, el);
    };
  }, [id, registerRef, unregisterRef]);

  return (
    <sup className="md-fn-ref" data-pangu-ignore="">
      <button
        ref={btnRef}
        type="button"
        data-fn-scope={scopeId}
        data-fn-ref={id}
        className={item ? 'md-fn-btn' : 'md-fn-btn is-pending'}
        title={item ? `[${item.index}] ${item.plainPreview}` : `引用 [${id}]`}
        aria-label={item ? `查看注释 ${item.index}` : `引用 ${id}`}
        onClick={() => {
          if (item) {
            onJumpToFootnote(id, btnRef.current);
          }
        }}
      >
        {item ? item.index : id}
      </button>
    </sup>
  );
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
    if (rawText.startsWith(INLINE_FOOTNOTE_PREFIX) && rawText.endsWith(INLINE_FOOTNOTE_SUFFIX)) {
      const fnId = rawText.slice(INLINE_FOOTNOTE_PREFIX.length, -INLINE_FOOTNOTE_SUFFIX.length);
      return <FootnoteRef id={fnId} />;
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

function MdImage({ src, alt }: { src?: string; alt?: string }) {
  const raw = (src ?? '').trim();
  if (!raw) return null;
  if (/^(?:data:image\/|blob:)/i.test(raw)) {
    return (
      <img
        src={raw}
        alt={alt ?? ''}
        style={{ maxWidth: '100%', height: 'auto', borderRadius: 'var(--radius-sm)' }}
        loading="lazy"
      />
    );
  }
  const label = alt?.trim() || raw;
  let hostLabel = '';
  try {
    hostLabel = new URL(raw).hostname;
  } catch {
    hostLabel = raw.slice(0, 48);
  }
  return (
    <button
      type="button"
      className="md-link md-link-local"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '3px 9px',
        fontSize: 12.5,
        border: '1px solid var(--border-subtle)',
        borderRadius: 'var(--radius-sm)',
        background: 'var(--bg-surface)',
        color: 'var(--text-secondary)',
        cursor: 'pointer',
      }}
      title={`已阻止自动加载外部图片以防止信息泄露，点击在系统浏览器查看：${raw}`}
      onClick={() => {
        if (/^https?:/i.test(raw)) {
          useAppStore.getState().requestOpenExternalLink(raw, label);
        }
      }}
    >
      <Eye size={13} strokeWidth={1.6} />
      <span>{alt?.trim() ? `外部图片：${alt.trim()}` : '外部图片'}</span>
      {hostLabel && (
        <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
          {hostLabel}
        </span>
      )}
    </button>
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
  img: MdImage,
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
  let activeListKind: 'ol' | 'ul' | null = null;
  let pos = fromOffset;
  const len = text.length;

  const peekNextNonBlankLine = (afterPos: number): string | null => {
    let p = afterPos;
    while (p < len) {
      const nextNl = text.indexOf('\n', p);
      const nextEnd = nextNl === -1 ? len : nextNl;
      const nextLine = text.slice(p, nextEnd);
      if (nextLine.trim() !== '') return nextLine;
      if (nextNl === -1) break;
      p = nextNl + 1;
    }
    return null;
  };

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
        const nextLine = peekNextNonBlankLine(nl + 1);
        const continuesList =
          nextLine !== null &&
          (isIndentedListContinuation(nextLine) ||
            (activeListKind === 'ol' && getTopLevelListKind(nextLine) === 'ol'));
        if (!continuesList) {
          activeListKind = null;
          boundaries.push(nl + 1);
        }
      } else if (trimmed !== '' && !inDollarBlock && !inBracketBlock) {
        if (activeListKind === null) {
          const kind = getTopLevelListKind(line);
          if (kind !== null) activeListKind = kind;
        }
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
  const scopeId = useId().replace(/:/g, '');
  const wasStreamingRef = useRef(streaming);
  const [playWaterfall, setPlayWaterfall] = useState(animateWaterfall);
  const prefixCacheRef = useRef<{ stableEnd: number; prefix: string; blocks: string[] }>({
    stableEnd: 0,
    prefix: '',
    blocks: [],
  });
  const lastJumpOriginByIdRef = useRef<
    Map<string, { refEl: HTMLButtonElement; container: HTMLElement | null; scrollTop: number | null }>
  >(new Map());
  const fallbackRefByIdRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const activeHighlightElRef = useRef<HTMLElement | null>(null);
  const activeHighlightTimerRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      if (activeHighlightTimerRef.current !== 0) {
        window.clearTimeout(activeHighlightTimerRef.current);
        activeHighlightTimerRef.current = 0;
      }
      activeHighlightElRef.current?.classList.remove('is-fn-target');
      activeHighlightElRef.current = null;
    };
  }, []);

  const flashFootnoteTarget = (el: HTMLElement | null) => {
    if (!el) return;
    if (activeHighlightTimerRef.current !== 0) {
      window.clearTimeout(activeHighlightTimerRef.current);
    }
    if (activeHighlightElRef.current && activeHighlightElRef.current !== el) {
      activeHighlightElRef.current.classList.remove('is-fn-target');
    }
    el.classList.remove('is-fn-target');
    void el.offsetWidth;
    el.classList.add('is-fn-target');
    activeHighlightElRef.current = el;
    activeHighlightTimerRef.current = window.setTimeout(() => {
      activeHighlightTimerRef.current = 0;
      el.classList.remove('is-fn-target');
      if (activeHighlightElRef.current === el) {
        activeHighlightElRef.current = null;
      }
    }, 1400);
  };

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

  const { blocks, footnotes, hasUnclosedFence, hasUnclosedMermaid, hasUnclosedMath } = useMemo(() => {
    const rawSourceText = mode === 'stream' ? displayedText : content;
    if (!rawSourceText) {
      prefixCacheRef.current = { stableEnd: 0, prefix: '', blocks: [] };
      return {
        blocks: [],
        footnotes: { items: [] as FootnoteItem[], byId: {} as Record<string, FootnoteItem> },
        hasUnclosedFence: false,
        hasUnclosedMermaid: false,
        hasUnclosedMath: false,
      };
    }

    const extracted = extractMarkdownFootnotes(rawSourceText);
    const sourceText = extracted.body;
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
      footnotes: { items: extracted.items, byId: extracted.byId },
      hasUnclosedFence: unclosedFence,
      hasUnclosedMermaid: unclosedMermaid,
      hasUnclosedMath: unclosedMath,
    };
  }, [displayedText, content, mode, activeStreaming]);

  const registerRef = useMemo(
    () => (id: string, refEl: HTMLButtonElement | null) => {
      if (!refEl) return;
      const prev = fallbackRefByIdRef.current.get(id);
      if (!prev || !prev.isConnected) {
        fallbackRefByIdRef.current.set(id, refEl);
      }
    },
    []
  );

  const unregisterRef = useMemo(
    () => (id: string, refEl: HTMLButtonElement | null) => {
      if (refEl && fallbackRefByIdRef.current.get(id) === refEl) {
        fallbackRefByIdRef.current.delete(id);
      }
    },
    []
  );

  const onJumpToFootnote = useMemo(
    () => (id: string, refEl: HTMLButtonElement | null) => {
      if (refEl) {
        const container = findScrollContainer(refEl);
        lastJumpOriginByIdRef.current.set(id, {
          refEl,
          container,
          scrollTop: container ? container.scrollTop : null,
        });
      }
      const target = document.getElementById(`fn-${scopeId}-${toSafeDomKey(id)}`);
      if (target) {
        scrollElementIntoReadingZone(target);
        flashFootnoteTarget(target);
      }
    },
    [scopeId]
  );

  const onJumpBackToRef = (id: string) => {
    const origin = lastJumpOriginByIdRef.current.get(id);
    let refEl: HTMLButtonElement | null =
      origin?.refEl && origin.refEl.isConnected ? origin.refEl : null;

    if (!refEl) {
      const fallback = fallbackRefByIdRef.current.get(id);
      if (fallback && fallback.isConnected) {
        refEl = fallback;
      }
    }

    if (!refEl && typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      refEl = document.querySelector<HTMLButtonElement>(
        `button.md-fn-btn[data-fn-scope="${scopeId}"][data-fn-ref="${CSS.escape(id)}"]`
      );
    }

    if (origin && origin.container?.isConnected && origin.scrollTop !== null) {
      origin.container.scrollTo({ top: origin.scrollTop, behavior: 'smooth' });
      flashFootnoteTarget(refEl);
    } else if (refEl) {
      scrollElementIntoReadingZone(refEl);
      flashFootnoteTarget(refEl);
    }
  };

  const footnoteCtx = useMemo<FootnoteCtxValue>(
    () => ({
      scopeId,
      byId: footnotes.byId,
      registerRef,
      unregisterRef,
      onJumpToFootnote,
    }),
    [scopeId, footnotes.byId, registerRef, unregisterRef, onJumpToFootnote]
  );

  const preprocessedFootnotes = useMemo(
    () =>
      footnotes.items.map((item) => ({
        ...item,
        processedContent: preprocessMathMarkdown(item.content),
      })),
    [footnotes.items]
  );

  const footnotesSection =
    preprocessedFootnotes.length > 0 ? (
      <section className="md-footnotes" aria-label="注释">
        <div className="md-footnotes-title">注释</div>
        <ol className="md-fn-list">
          {preprocessedFootnotes.map((item) => (
            <li
              key={item.id}
              id={`fn-${scopeId}-${toSafeDomKey(item.id)}`}
              className="md-fn-item"
            >
              <button
                type="button"
                className="md-fn-num"
                title="返回正文引用处"
                aria-label={`返回引用 ${item.index}`}
                onClick={() => onJumpBackToRef(item.id)}
              >
                {item.index}
              </button>
              <div className="md-fn-body">
                <SingleMarkdownBlock content={item.processedContent} />
              </div>
              <button
                type="button"
                className="md-fn-back"
                title="返回正文引用处"
                aria-label={`返回引用 ${item.index}`}
                onClick={() => onJumpBackToRef(item.id)}
              >
                <CornerDownLeft size={11.5} strokeWidth={1.7} />
              </button>
            </li>
          ))}
        </ol>
      </section>
    ) : null;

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
      <FootnoteContext.Provider value={footnoteCtx}>
        {blocks.map((block, idx) => (
          <WaterfallBlock key={idx} delayMs={idx * 115}>
            <SingleMarkdownBlock content={block} />
          </WaterfallBlock>
        ))}
        {footnotesSection && (
          <WaterfallBlock delayMs={blocks.length * 115}>{footnotesSection}</WaterfallBlock>
        )}
      </FootnoteContext.Provider>
    );
  }

  return (
    <FootnoteContext.Provider value={footnoteCtx}>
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
      {footnotesSection}
    </FootnoteContext.Provider>
  );
});
