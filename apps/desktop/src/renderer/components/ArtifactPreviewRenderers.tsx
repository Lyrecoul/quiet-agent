import { memo, useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Monitor,
  Minus,
  Plus,
  RotateCcw,
  Smartphone,
  Square,
} from 'lucide-react';
import type { ArtifactDoc, WidgetSpec } from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { buildSandboxedHtmlDocument } from '../utils/sandboxHtml';

export type ArtifactPreviewKind =
  | 'html'
  | 'svg'
  | 'image'
  | 'mermaid'
  | 'markdown'
  | 'csv'
  | 'json';

function extractExt(raw?: string): string {
  if (!raw) return '';
  const cleaned = raw.replace(/\s*·\s*L\d+(?:-L\d+)?$/i, '').trim();
  const base = cleaned.split(/[\\/]/).pop() ?? cleaned;
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot + 1).toLowerCase() : '';
}

function looksLikeSvgContent(content: string): boolean {
  return /^(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(content.trim());
}

function canParseJson(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

export function detectArtifactPreviewKind(doc: ArtifactDoc): ArtifactPreviewKind | null {
  if (doc.kind === 'chart' || doc.kind === 'widget' || doc.kind === 'diff') {
    return null;
  }

  const trimmed = doc.content.trim();
  if (doc.kind === 'image' || /^data:image\//i.test(trimmed)) {
    return 'image';
  }

  const ext = extractExt(doc.filePath) || extractExt(doc.title);
  const lang = (doc.language ?? '').toLowerCase();

  if (
    ext === 'svg' ||
    lang === 'svg' ||
    ((lang === 'xml' || lang === 'html' || !lang) && looksLikeSvgContent(trimmed))
  ) {
    return 'svg';
  }

  if (
    doc.kind === 'html' ||
    ext === 'html' ||
    ext === 'htm' ||
    (lang === 'html' && ext !== 'vue' && ext !== 'svelte')
  ) {
    return 'html';
  }

  if (doc.kind === 'mermaid' || ext === 'mmd' || ext === 'mermaid' || lang === 'mermaid') {
    return 'mermaid';
  }

  if (
    doc.kind === 'markdown' ||
    ext === 'md' ||
    ext === 'markdown' ||
    ext === 'mdx' ||
    lang === 'markdown'
  ) {
    return 'markdown';
  }

  if (ext === 'csv' || ext === 'tsv' || lang === 'csv' || lang === 'tsv') {
    return 'csv';
  }

  if ((ext === 'json' || lang === 'json') && canParseJson(trimmed)) {
    return 'json';
  }

  return null;
}

export function isArtifactTsv(doc: ArtifactDoc): boolean {
  const ext = extractExt(doc.filePath) || extractExt(doc.title);
  const lang = (doc.language ?? '').toLowerCase();
  return ext === 'tsv' || lang === 'tsv';
}

/* =========================================================================
   HTML Live Preview (Strict Sandboxed Iframe — NO allow-same-origin)
   ========================================================================= */
type HtmlViewport = 'full' | 'desktop' | 'mobile';

function readPreviewThemeColors(): { text: string; bg: string; isDark: boolean } {
  try {
    const styles = getComputedStyle(document.documentElement);
    const bg = styles.getPropertyValue('--bg-canvas').trim() || '#ffffff';
    const text = styles.getPropertyValue('--text-primary').trim() || '#18181b';
    const isDark = document.documentElement.getAttribute('data-theme') === 'ink';
    return { text, bg, isDark };
  } catch {
    return { text: '#18181b', bg: '#ffffff', isDark: false };
  }
}

function wrapHtmlFragment(raw: string, colors: { text: string; bg: string; isDark: boolean }): string {
  const headStyles = `
:root { color-scheme: ${colors.isDark ? 'dark' : 'light'}; }
*, *::before, *::after { box-sizing: border-box; }
body {
  margin: 0;
  padding: 20px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  line-height: 1.55;
  color: ${colors.text};
  background: ${colors.bg};
}`;
  return buildSandboxedHtmlDocument(raw, { headStyles, lang: 'zh-CN' });
}

export const HtmlLivePreview = memo(function HtmlLivePreview({
  content,
  title,
}: {
  content: string;
  title: string;
}) {
  const theme = useAppStore((s) => s.settings.theme);
  const [viewport, setViewport] = useState<HtmlViewport>('full');
  const [reloadKey, setReloadKey] = useState(0);

  const srcDoc = useMemo(() => {
    const colors = readPreviewThemeColors();
    return wrapHtmlFragment(content, { ...colors, isDark: theme === 'ink' });
  }, [content, theme]);

  return (
    <div className="artifact-preview-shell artifact-html-shell">
      <div className="artifact-preview-bar">
        <div className="artifact-preview-seg" role="group" aria-label="预览视口宽度">
          <button
            type="button"
            className={`artifact-vp-btn${viewport === 'full' ? ' active' : ''}`}
            title="自适应容器宽度"
            onClick={() => setViewport('full')}
          >
            <Square size={11.5} strokeWidth={1.7} />
            <span>自适应</span>
          </button>
          <button
            type="button"
            className={`artifact-vp-btn${viewport === 'desktop' ? ' active' : ''}`}
            title="桌面视口 (1024px)"
            onClick={() => setViewport('desktop')}
          >
            <Monitor size={12} strokeWidth={1.7} />
            <span>桌面</span>
          </button>
          <button
            type="button"
            className={`artifact-vp-btn${viewport === 'mobile' ? ' active' : ''}`}
            title="移动视口 (390px)"
            onClick={() => setViewport('mobile')}
          >
            <Smartphone size={12} strokeWidth={1.7} />
            <span>移动</span>
          </button>
        </div>

        <button
          type="button"
          className="artifact-preview-tool-btn"
          title="重新加载预览"
          onClick={() => setReloadKey((k) => k + 1)}
        >
          <RotateCcw size={12} strokeWidth={1.7} />
          <span>刷新</span>
        </button>
      </div>

      <div className={`artifact-html-wrap vp-${viewport}`}>
        <iframe
          key={reloadKey}
          title={title}
          sandbox="allow-scripts"
          srcDoc={srcDoc}
          className="artifact-html-iframe"
        />
      </div>
    </div>
  );
});

/* =========================================================================
   SVG & Raster Image Inspector (XSS-Safe Blob URL in <img>)
   ========================================================================= */
type VisualBackdrop = 'checker' | 'light' | 'dark';

function normalizeSvgMarkup(raw: string): string {
  const trimmed = raw.trim();
  const hasXmlNs = /<svg\b[^>]*\bxmlns\s*=/i.test(trimmed);
  if (hasXmlNs) return trimmed;
  return trimmed.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
}

export const VisualAssetPreview = memo(function VisualAssetPreview({
  mode,
  content,
  title,
}: {
  mode: 'svg' | 'image';
  content: string;
  title: string;
}) {
  const [backdrop, setBackdrop] = useState<VisualBackdrop>('checker');
  const [zoomPct, setZoomPct] = useState<number | null>(null); // null = fit to container
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [svgBlobUrl, setSvgBlobUrl] = useState<string | null>(null);

  useEffect(() => {
    setLoadError(false);
    setDims(null);
    if (mode !== 'svg') {
      setSvgBlobUrl(null);
      return;
    }
    const normalized = normalizeSvgMarkup(content);
    const blob = new Blob([normalized], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    setSvgBlobUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [mode, content]);

  const src = mode === 'svg' ? svgBlobUrl : content;
  const activeZoom = zoomPct ?? 100;

  const stepZoom = (delta: number) => {
    setZoomPct((cur) => {
      const base = cur ?? 100;
      return Math.max(25, Math.min(400, base + delta));
    });
  };

  return (
    <div className="artifact-preview-shell artifact-visual-shell">
      <div className="artifact-preview-bar">
        <div className="artifact-preview-seg" role="group" aria-label="背景底色">
          <button
            type="button"
            className={`artifact-vp-btn${backdrop === 'checker' ? ' active' : ''}`}
            onClick={() => setBackdrop('checker')}
          >
            棋盘格
          </button>
          <button
            type="button"
            className={`artifact-vp-btn${backdrop === 'light' ? ' active' : ''}`}
            onClick={() => setBackdrop('light')}
          >
            浅色
          </button>
          <button
            type="button"
            className={`artifact-vp-btn${backdrop === 'dark' ? ' active' : ''}`}
            onClick={() => setBackdrop('dark')}
          >
            深色
          </button>
        </div>

        <div className="artifact-visual-tools">
          {dims && dims.w > 0 && dims.h > 0 && (
            <span className="artifact-visual-dims mono">
              {dims.w} × {dims.h} px
            </span>
          )}
          <div className="artifact-zoom-group">
            <button
              type="button"
              className="artifact-preview-icon-btn"
              title="缩小"
              aria-label="缩小"
              onClick={() => stepZoom(-25)}
            >
              <Minus size={12} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className={`artifact-vp-btn mono${zoomPct === null ? ' active' : ''}`}
              title={zoomPct === null ? '当前为适应窗口宽度' : '点击恢复适应窗口宽度'}
              onClick={() => setZoomPct(null)}
            >
              {zoomPct === null ? '适应' : `${activeZoom}%`}
            </button>
            <button
              type="button"
              className="artifact-preview-icon-btn"
              title="放大"
              aria-label="放大"
              onClick={() => stepZoom(25)}
            >
              <Plus size={12} strokeWidth={1.8} />
            </button>
          </div>
        </div>
      </div>

      <div className={`artifact-visual-stage bg-${backdrop}`}>
        {loadError ? (
          <div className="artifact-preview-error">
            {mode === 'svg'
              ? 'SVG 解析或渲染失败，请切换至「源码」检查标签语法。'
              : '图片加载失败或格式不受支持。'}
          </div>
        ) : src ? (
          <img
            src={src}
            alt={title}
            draggable={false}
            className={`artifact-visual-img${zoomPct === null ? ' is-fit' : ''}`}
            style={
              zoomPct !== null && dims && dims.w > 0
                ? { width: Math.round((dims.w * zoomPct) / 100), height: 'auto' }
                : zoomPct !== null
                  ? { width: `${zoomPct}%`, height: 'auto' }
                  : undefined
            }
            onLoad={(e) => {
              const img = e.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setDims({ w: img.naturalWidth, h: img.naturalHeight });
              }
            }}
            onError={() => setLoadError(true)}
          />
        ) : null}
      </div>
    </div>
  );
});

/* =========================================================================
   RFC-4180 CSV / TSV Table Preview
   ========================================================================= */
const MAX_CSV_BODY_ROWS = 500;

function parseDelimitedText(
  text: string,
  delimiter: string,
  maxRows = MAX_CSV_BODY_ROWS + 1
): { rows: string[][]; totalRows: number; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let totalRows = 0;
  let truncated = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (truncated) {
      if (ch === '\n') totalRows += 1;
      continue;
    }
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.some((cell) => cell.length > 0)) {
        totalRows += 1;
        if (rows.length < maxRows) rows.push(row);
        else truncated = true;
      }
      row = [];
    } else if (ch === '\n') {
      row.push(field);
      field = '';
      if (row.some((cell) => cell.length > 0)) {
        totalRows += 1;
        if (rows.length < maxRows) rows.push(row);
        else truncated = true;
      }
      row = [];
    } else {
      field += ch;
    }
  }

  if (!truncated) {
    row.push(field);
    if (row.some((cell) => cell.length > 0)) {
      totalRows += 1;
      if (rows.length < maxRows) rows.push(row);
      else truncated = true;
    }
  }
  return { rows, totalRows, truncated };
}

export const CsvTablePreview = memo(function CsvTablePreview({
  content,
  isTsv,
}: {
  content: string;
  isTsv: boolean;
}) {
  const parsed = useMemo(
    () => parseDelimitedText(content, isTsv ? '\t' : ',', MAX_CSV_BODY_ROWS + 1),
    [content, isTsv]
  );

  if (parsed.rows.length === 0) {
    return <div className="artifact-preview-error">表格内容为空</div>;
  }

  const header = parsed.rows[0]!;
  const visibleRows = parsed.rows.slice(1, MAX_CSV_BODY_ROWS + 1);
  const colCount = Math.max(header.length, ...visibleRows.map((r) => r.length));
  const totalBodyRows = Math.max(0, parsed.totalRows - 1);
  const truncated = parsed.truncated || totalBodyRows > MAX_CSV_BODY_ROWS;

  return (
    <div className="artifact-csv-wrap">
      <div className="artifact-preview-bar">
        <span className="artifact-preview-meta mono">
          {totalBodyRows} 行 × {colCount} 列{isTsv ? ' · TSV' : ' · CSV'}
        </span>
        {truncated && (
          <span className="artifact-preview-meta">
            仅展示前 {MAX_CSV_BODY_ROWS} 行
          </span>
        )}
      </div>

      <div className="editorial-table-wrap artifact-csv-table-wrap">
        <table className="editorial-table">
          <thead>
            <tr>
              <th className="artifact-csv-idx mono">#</th>
              {Array.from({ length: colCount }, (_, cIdx) => (
                <th key={cIdx}>{header[cIdx] ?? ''}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row, rIdx) => (
              <tr key={rIdx}>
                <td className="artifact-csv-idx mono">{rIdx + 1}</td>
                {Array.from({ length: colCount }, (_, cIdx) => (
                  <td key={cIdx}>{row[cIdx] ?? ''}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
});

/* =========================================================================
   Collapsible JSON Tree Preview (Colored with --syn-* Tokens)
   ========================================================================= */
const JSON_TREE_PAGE_SIZE = 100;
const JSON_TREE_MAX_EXPAND_ALL_NODES = 500;

function JsonTreeNode({
  name,
  value,
  depth,
  expandSignal,
  expandBudget,
}: {
  name?: string;
  value: unknown;
  depth: number;
  expandSignal: { mode: 'default' | 'all' | 'none'; tick: number };
  expandBudget?: { remaining: number };
}) {
  const isArray = Array.isArray(value);
  const isObject = value !== null && typeof value === 'object';
  const [expanded, setExpanded] = useState(() => depth < 2);
  const [visibleLimit, setVisibleLimit] = useState(JSON_TREE_PAGE_SIZE);

  useEffect(() => {
    if (expandSignal.mode === 'all') {
      if (!expandBudget || expandBudget.remaining > 0) {
        if (expandBudget) expandBudget.remaining -= 1;
        setExpanded(true);
      }
    } else if (expandSignal.mode === 'none') {
      setExpanded(depth === 0);
      setVisibleLimit(JSON_TREE_PAGE_SIZE);
    }
  }, [expandSignal.mode, expandSignal.tick, depth, expandBudget]);

  if (!isObject) {
    let valNode: React.ReactNode;
    if (typeof value === 'string') {
      valNode = <span className="syn-string">{JSON.stringify(value)}</span>;
    } else if (typeof value === 'number') {
      valNode = <span className="syn-number">{String(value)}</span>;
    } else if (typeof value === 'boolean') {
      valNode = <span className="syn-keyword">{String(value)}</span>;
    } else {
      valNode = <span className="syn-comment">null</span>;
    }

    return (
      <div className="json-tree-row">
        <span className="json-tree-spacer" aria-hidden="true" />
        {name !== undefined && (
          <>
            <span className="syn-attr">{JSON.stringify(name)}</span>
            <span className="syn-punct">: </span>
          </>
        )}
        {valNode}
      </div>
    );
  }

  const entries = isArray
    ? value.map((item, idx) => [String(idx), item] as const)
    : Object.entries(value as Record<string, unknown>);
  const openBracket = isArray ? '[' : '{';
  const closeBracket = isArray ? ']' : '}';
  const countLabel = isArray ? `${entries.length} 项` : `${entries.length} 键`;

  return (
    <div className="json-tree-branch">
      <div className="json-tree-row">
        <button
          type="button"
          className="json-tree-toggle"
          aria-expanded={expanded}
          disabled={entries.length === 0}
          onClick={() => setExpanded((v) => !v)}
        >
          {entries.length > 0 ? (
            expanded ? (
              <ChevronDown size={12} strokeWidth={1.7} />
            ) : (
              <ChevronRight size={12} strokeWidth={1.7} />
            )
          ) : null}
        </button>
        {name !== undefined && (
          <>
            <span className="syn-attr">{JSON.stringify(name)}</span>
            <span className="syn-punct">: </span>
          </>
        )}
        <span className="syn-punct">{openBracket}</span>
        {!expanded && entries.length > 0 && (
          <button
            type="button"
            className="json-tree-summary mono"
            onClick={() => setExpanded(true)}
          >
            {countLabel}
          </button>
        )}
        {(entries.length === 0 || !expanded) && (
          <span className="syn-punct">{closeBracket}</span>
        )}
      </div>

      {expanded && entries.length > 0 && (
        <>
          <div className="json-tree-children">
            {entries.slice(0, visibleLimit).map(([k, v]) => (
              <JsonTreeNode
                key={k}
                name={isArray ? undefined : k}
                value={v}
                depth={depth + 1}
                expandSignal={expandSignal}
                expandBudget={expandBudget}
              />
            ))}
            {entries.length > visibleLimit && (
              <div className="json-tree-row">
                <button
                  type="button"
                  className="json-tree-summary mono"
                  onClick={() => setVisibleLimit((n) => n + JSON_TREE_PAGE_SIZE)}
                >
                  显示更多（还有 {entries.length - visibleLimit} 项）
                </button>
              </div>
            )}
          </div>
          <div className="json-tree-row">
            <span className="json-tree-spacer" aria-hidden="true" />
            <span className="syn-punct">{closeBracket}</span>
          </div>
        </>
      )}
    </div>
  );
}

export const JsonTreePreview = memo(function JsonTreePreview({ content }: { content: string }) {
  const [expandSignal, setExpandSignal] = useState<{
    mode: 'default' | 'all' | 'none';
    tick: number;
  }>({ mode: 'default', tick: 0 });

  const parsed = useMemo(() => {
    try {
      return { ok: true as const, value: JSON.parse(content.trim()) as unknown };
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : 'JSON 解析失败',
      };
    }
  }, [content]);

  if (!parsed.ok) {
    return (
      <div className="artifact-preview-error">
        JSON 解析失败：{parsed.error}
      </div>
    );
  }

  const rootSummary = Array.isArray(parsed.value)
    ? `数组 · ${parsed.value.length} 项`
    : parsed.value !== null && typeof parsed.value === 'object'
      ? `对象 · ${Object.keys(parsed.value as Record<string, unknown>).length} 键`
      : '基础值';

  const expandBudget = useMemo(
    () => ({ remaining: JSON_TREE_MAX_EXPAND_ALL_NODES }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [expandSignal.tick]
  );

  return (
    <div className="artifact-json-wrap">
      <div className="artifact-preview-bar">
        <span className="artifact-preview-meta mono">{rootSummary}</span>
        <div className="artifact-visual-tools">
          <button
            type="button"
            className="artifact-preview-tool-btn"
            onClick={() => setExpandSignal((s) => ({ mode: 'all', tick: s.tick + 1 }))}
          >
            全部展开
          </button>
          <button
            type="button"
            className="artifact-preview-tool-btn"
            onClick={() => setExpandSignal((s) => ({ mode: 'none', tick: s.tick + 1 }))}
          >
            全部收起
          </button>
        </div>
      </div>

      <div className="artifact-json-tree mono">
        <JsonTreeNode
          value={parsed.value}
          depth={0}
          expandSignal={expandSignal}
          expandBudget={expandBudget}
        />
      </div>
    </div>
  );
});

/* =========================================================================
   Artifact Download Helper (Supports Raster Data URLs, SVG, HTML, Code, etc.)
   ========================================================================= */
function sanitizeFileName(raw: string): string {
  return raw.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'artifact';
}

export function downloadArtifactDoc(doc: ArtifactDoc): void {
  const baseTitle = sanitizeFileName(doc.title);

  const trimmedContent = doc.content.trim();
  const dataImgMatch = /^data:(image\/[a-zA-Z0-9.+-]+);base64,/i.exec(trimmedContent);
  if (dataImgMatch) {
    const mimeSub = dataImgMatch[1]!.toLowerCase().split('/')[1] ?? 'png';
    const mimeExtMap: Record<string, string> = {
      png: '.png',
      jpeg: '.jpg',
      jpg: '.jpg',
      webp: '.webp',
      gif: '.gif',
      avif: '.avif',
      bmp: '.bmp',
      'svg+xml': '.svg',
      'x-icon': '.ico',
    };
    const inferredExt = mimeExtMap[mimeSub] ?? '.png';
    const hasExt = /\.[a-zA-Z0-9]{1,10}$/.test(baseTitle);
    const link = document.createElement('a');
    link.href = trimmedContent;
    link.download = hasExt ? baseTitle : `${baseTitle}${inferredExt}`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    return;
  }

  let data = doc.content;
  let mime = 'text/plain;charset=utf-8';
  let ext = '';

  if (doc.kind === 'widget') {
    try {
      const parsed = JSON.parse(doc.content) as Partial<WidgetSpec>;
      if (typeof parsed.html === 'string') {
        data = parsed.html;
      }
    } catch {
      // fallback
    }
    mime = 'text/html;charset=utf-8';
    ext = '.html';
  } else if (doc.kind === 'chart') {
    try {
      data = JSON.stringify(JSON.parse(doc.content), null, 2);
    } catch {
      // fallback
    }
    mime = 'application/json;charset=utf-8';
    ext = '.json';
  } else {
    const previewKind = detectArtifactPreviewKind(doc);
    if (previewKind === 'html') {
      mime = 'text/html;charset=utf-8';
      ext = '.html';
    } else if (previewKind === 'svg') {
      mime = 'image/svg+xml;charset=utf-8';
      ext = '.svg';
    } else if (previewKind === 'markdown') {
      mime = 'text/markdown;charset=utf-8';
      ext = '.md';
    } else if (previewKind === 'json') {
      mime = 'application/json;charset=utf-8';
      ext = '.json';
    } else if (previewKind === 'csv') {
      const tsv = isArtifactTsv(doc);
      mime = tsv ? 'text/tab-separated-values;charset=utf-8' : 'text/csv;charset=utf-8';
      ext = tsv ? '.tsv' : '.csv';
    } else if (previewKind === 'mermaid') {
      ext = '.mmd';
    } else if (doc.language && doc.language !== 'text') {
      ext = `.${doc.language}`;
    } else {
      ext = '.txt';
    }
  }

  const hasExt = /\.[a-zA-Z0-9]{1,10}$/.test(baseTitle);
  const fileName = hasExt ? baseTitle : `${baseTitle}${ext}`;

  const blob = new Blob([data], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 15_000);
}
