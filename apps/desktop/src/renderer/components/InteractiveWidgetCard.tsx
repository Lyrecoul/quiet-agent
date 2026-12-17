import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Code2, Columns2, RotateCcw, SlidersHorizontal } from 'lucide-react';
import { MAX_WIDGET_HEIGHT, MIN_WIDGET_HEIGHT, type WidgetSpec } from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { useTransientFlag } from '../hooks/useTransientFlag';
import { CopyIconMorph } from './CopyIconMorph';
import { HighlightedCode } from './HighlightedCode';

const THEME_VAR_KEYS = [
  '--bg-canvas',
  '--bg-surface',
  '--bg-surface-hover',
  '--bg-elevated',
  '--bg-code',
  '--text-primary',
  '--text-secondary',
  '--text-muted',
  '--border-subtle',
  '--border-default',
  '--border-strong',
  '--accent',
  '--accent-hover',
  '--accent-fg',
  '--accent-soft',
  '--status-success',
  '--status-warning',
  '--status-danger',
  '--chart-1',
  '--chart-2',
  '--chart-3',
  '--chart-4',
  '--chart-5',
  '--chart-6',
  '--chart-grid',
  '--chart-axis',
  '--font-sans',
  '--font-serif',
  '--font-mono',
  '--font-prose',
  '--radius-xs',
  '--radius-sm',
  '--radius-md',
] as const;

function readThemeVars(): Record<string, string> {
  const styles = getComputedStyle(document.documentElement);
  const vars: Record<string, string> = {};
  for (const key of THEME_VAR_KEYS) {
    const val = styles.getPropertyValue(key).trim();
    if (val) {
      vars[key] = val;
      vars[`--qa-${key.slice(2)}`] = val;
    }
  }
  return vars;
}

function buildThemeCssText(vars: Record<string, string>, isDark: boolean): string {
  const decls = Object.entries(vars)
    .map(([k, v]) => `${k}: ${v};`)
    .join('\n  ');
  return `:root {\n  color-scheme: ${isDark ? 'dark' : 'light'};\n  ${decls}\n}`;
}

function wrapWidgetDocument(
  rawHtml: string,
  vars: Record<string, string>,
  isDark: boolean,
  widgetToken: string
): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;" />`;
  const themeStyle = `<style id="qa-theme-vars">
${buildThemeCssText(vars, isDark)}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: transparent;
  color: var(--text-primary);
  font-family: var(--font-sans);
  font-size: 13.5px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}
body {
  padding: 16px;
}
button, input, select, textarea {
  font-family: inherit;
  color: var(--text-primary);
}
button {
  cursor: pointer;
  border-radius: var(--radius-sm, 8px);
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
  padding: 6px 12px;
  font-size: 12.5px;
  transition: background 120ms ease, border-color 120ms ease;
}
button:hover {
  background: var(--bg-surface-hover);
  border-color: var(--border-strong);
}
button.primary, button[data-primary="true"] {
  background: var(--accent);
  color: var(--accent-fg);
  border-color: transparent;
}
input[type="range"] {
  accent-color: var(--accent);
}
input[type="text"], input[type="number"], textarea, select {
  background: var(--bg-canvas);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-sm, 8px);
  padding: 5px 9px;
  font-size: 12.5px;
}
</style>`;

  const bridgeScript = `<script>
(function() {
  var TOKEN = ${JSON.stringify(widgetToken)};
  function postHeight() {
    try {
      var body = document.body;
      var doc = document.documentElement;
      if (!body || !doc) return;
      var h = Math.max(body.scrollHeight, body.offsetHeight, doc.scrollHeight);
      window.parent.postMessage({ type: 'qa-widget-resize', token: TOKEN, height: Math.ceil(h) }, '*');
    } catch (e) {}
  }
  window.addEventListener('message', function(ev) {
    var d = ev && ev.data;
    if (!d || d.type !== 'qa-widget-theme' || typeof d.vars !== 'object') return;
    var root = document.documentElement;
    if (d.colorScheme) root.style.colorScheme = d.colorScheme;
    Object.keys(d.vars).forEach(function(k) {
      root.style.setProperty(k, d.vars[k]);
    });
  });
  window.addEventListener('load', function() {
    postHeight();
    if (typeof ResizeObserver !== 'undefined' && document.body) {
      new ResizeObserver(postHeight).observe(document.body);
    }
    if (typeof MutationObserver !== 'undefined' && document.body) {
      new MutationObserver(postHeight).observe(document.body, { childList: true, subtree: true, attributes: true });
    }
    setTimeout(postHeight, 60);
    setTimeout(postHeight, 240);
  });
})();
</script>`;

  const trimmed = rawHtml.trim();
  const headInjection = `${cspMeta}\n${themeStyle}`;

  if (/<html[\s>]/i.test(trimmed)) {
    let out = trimmed;
    if (/<head[\s>]/i.test(out)) {
      out = out.replace(/<head([^>]*)>/i, `<head$1>\n${headInjection}`);
    } else {
      out = out.replace(/<html([^>]*)>/i, `<html$1>\n<head>${headInjection}</head>`);
    }
    if (/<\/body>/i.test(out)) {
      out = out.replace(/<\/body>/i, `${bridgeScript}\n</body>`);
    } else {
      out += `\n${bridgeScript}`;
    }
    return out;
  }

  return `<!doctype html>
<html>
<head>
<meta charset="UTF-8" />
${headInjection}
</head>
<body>
${trimmed}
${bridgeScript}
</body>
</html>`;
}

export const InteractiveWidgetCard = memo(function InteractiveWidgetCard({
  spec,
  artifactId,
  inSplitPane = false,
}: {
  spec: WidgetSpec;
  artifactId?: string;
  inSplitPane?: boolean;
}) {
  const theme = useAppStore((s) => s.settings.theme);
  const proseFont = useAppStore((s) => s.settings.proseFont);
  const openArtifact = useAppStore((s) => s.openArtifact);
  const showToast = useAppStore((s) => s.showToast);

  const widgetToken = useId();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [frameHeight, setFrameHeight] = useState(spec.height);
  const [showSource, setShowSource] = useState(false);
  const [resetEpoch, setResetEpoch] = useState(0);
  const [copiedHtml, triggerCopiedHtml] = useTransientFlag(1600);

  // Capture initial theme on mount/reset so theme switching updates live via postMessage
  // without reloading srcDoc and losing the widget's interactive state.
  const initialSrcDoc = useMemo(() => {
    const vars = readThemeVars();
    const isDark = theme === 'ink';
    return wrapWidgetDocument(spec.html, vars, isDark, widgetToken);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spec.html, resetEpoch, widgetToken]);

  useEffect(() => {
    setFrameHeight(spec.height);
  }, [spec.height, spec.html]);

  const pushLiveTheme = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(
      {
        type: 'qa-widget-theme',
        colorScheme: theme === 'ink' ? 'dark' : 'light',
        vars: readThemeVars(),
      },
      '*'
    );
  }, [theme, proseFont]);

  useEffect(() => {
    pushLiveTheme();
  }, [pushLiveTheme]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data as { type?: unknown; token?: unknown; height?: unknown } | null;
      if (!data || data.type !== 'qa-widget-resize' || data.token !== widgetToken) return;
      const nextH = Number(data.height);
      if (Number.isFinite(nextH)) {
        const maxH = inSplitPane ? 860 : MAX_WIDGET_HEIGHT;
        setFrameHeight(Math.max(MIN_WIDGET_HEIGHT, Math.min(maxH, Math.ceil(nextH))));
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [widgetToken, inSplitPane]);

  const handleCopyHtml = async () => {
    try {
      await navigator.clipboard.writeText(spec.html);
      triggerCopiedHtml();
    } catch {
      showToast('复制 HTML 失败');
    }
  };

  const handleExpandSplit = () => {
    if (!artifactId) return;
    const state = useAppStore.getState();
    if (!state.artifacts[artifactId]) {
      const convId = state.activeConvId ?? 'scratch';
      useAppStore.setState((s) => ({
        artifacts: {
          ...s.artifacts,
          [artifactId]: {
            id: artifactId,
            conversationId: convId,
            title: spec.title,
            kind: 'widget',
            language: 'html',
            content: JSON.stringify(spec),
            updatedAt: new Date().toISOString(),
          },
        },
      }));
    }
    openArtifact(artifactId);
  };

  return (
    <div className={`interactive-card${inSplitPane ? ' in-split' : ''}`}>
      <div className="interactive-header">
        <div className="interactive-header-left">
          <SlidersHorizontal
            size={13.5}
            strokeWidth={1.6}
            style={{ color: 'var(--accent)', flexShrink: 0 }}
          />
          <div className="interactive-title-group">
            <span className="interactive-title">{spec.title}</span>
          </div>
        </div>

        <div className="interactive-actions">
          <button
            type="button"
            className="interactive-tool-btn"
            title="重置微件状态"
            onClick={() => {
              setFrameHeight(spec.height);
              setResetEpoch((n) => n + 1);
            }}
          >
            <RotateCcw size={12} strokeWidth={1.6} />
            <span>重置</span>
          </button>

          <button
            type="button"
            className={`interactive-tool-btn${showSource ? ' active' : ''}`}
            title={showSource ? '返回交互视图' : '查看 HTML 源码'}
            onClick={() => setShowSource((v) => !v)}
          >
            <Code2 size={12} strokeWidth={1.6} />
            <span>{showSource ? '预览' : '源码'}</span>
          </button>

          <button
            type="button"
            className={`interactive-tool-btn${copiedHtml ? ' is-copied' : ''}`}
            title={copiedHtml ? '已复制 HTML' : '复制 HTML 源码'}
            onClick={() => void handleCopyHtml()}
          >
            <CopyIconMorph copied={copiedHtml} size={12} />
            <span>{copiedHtml ? '已复制' : '复制'}</span>
          </button>

          {!inSplitPane && artifactId && (
            <button
              type="button"
              className="interactive-tool-btn"
              title="在右侧分屏中展开"
              onClick={handleExpandSplit}
            >
              <Columns2 size={12} strokeWidth={1.6} />
              <span>分屏</span>
            </button>
          )}
        </div>
      </div>

      {spec.description && !showSource && (
        <div className="widget-desc-bar">{spec.description}</div>
      )}

      <div className="interactive-stage">
        <AnimatePresence mode="wait" initial={false}>
          {showSource ? (
            <motion.div
              key="widget-src"
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
              className="widget-source-pre"
            >
              <HighlightedCode code={spec.html} language="html" />
            </motion.div>
          ) : (
            <motion.div
              key="widget-live"
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
              className="widget-iframe-wrap"
            >
              <iframe
                key={resetEpoch}
                ref={iframeRef}
                title={spec.title}
                sandbox="allow-scripts"
                srcDoc={initialSrcDoc}
                className="widget-iframe"
                style={{ height: frameHeight }}
                onLoad={pushLiveTheme}
              />
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
});
