import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { BarChart3, Columns2, Download, Table2 } from 'lucide-react';
import type { ChartScatterPoint, ChartSpec, ChartType } from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { useTransientFlag } from '../hooks/useTransientFlag';
import { CopyIconMorph } from './CopyIconMorph';
import { GlisseSegmented } from './GlisseSegmented';
import { writeTextToClipboard } from '../utils/clipboard';

const CHART_EASE = [0.16, 1, 0.3, 1] as const;

const CHART_COLORS = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
  'var(--chart-6)',
];

function getSeriesColor(idx: number): string {
  return CHART_COLORS[idx % CHART_COLORS.length]!;
}

function formatNumberCompact(val: number): string {
  if (!Number.isFinite(val)) return '';
  const abs = Math.abs(val);
  if (abs >= 1_000_000) return `${(val / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (abs >= 10_000) return `${(val / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  if (Number.isInteger(val)) return String(val);
  if (abs < 1) return Number(val.toPrecision(3)).toString();
  return Number(val.toFixed(2)).toString();
}

function formatValueWithUnit(val: number, unit?: string): string {
  const numStr = Number.isInteger(val) ? val.toLocaleString() : Number(val.toFixed(2)).toLocaleString();
  return unit ? `${numStr} ${unit}` : numStr;
}

function computeNiceTicks(rawMin: number, rawMax: number, targetCount = 5): {
  min: number;
  max: number;
  ticks: number[];
} {
  let lo = Number.isFinite(rawMin) ? rawMin : 0;
  let hi = Number.isFinite(rawMax) ? rawMax : 1;
  if (lo > 0) lo = 0;
  if (hi < 0) hi = 0;
  if (lo === hi) {
    if (lo === 0) hi = 10;
    else {
      lo = lo < 0 ? lo * 1.2 : 0;
      hi = hi > 0 ? hi * 1.2 : 0;
    }
  }
  const span = hi - lo;
  const roughStep = span / Math.max(2, targetCount - 1);
  const pow10 = Math.pow(10, Math.floor(Math.log10(roughStep)));
  const norm = roughStep / pow10;
  const niceNorm = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  const step = niceNorm * pow10;
  const min = Math.floor(lo / step) * step;
  const max = Math.ceil(hi / step) * step;
  const ticks: number[] = [];
  for (let v = min; v <= max + step * 0.001; v += step) {
    ticks.push(Number(v.toFixed(10)));
  }
  return { min, max, ticks };
}

function buildSmoothPath(pts: Array<{ x: number; y: number }>, smooth: boolean): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0]!.x.toFixed(2)} ${pts[0]!.y.toFixed(2)}`;
  if (!smooth || pts.length === 2) {
    return pts
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(2)} ${p.y.toFixed(2)}`)
      .join(' ');
  }
  // Catmull-Rom to Bezier with monotonic clamping to avoid overshoot
  let d = `M ${pts[0]!.x.toFixed(2)} ${pts[0]!.y.toFixed(2)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)]!;
    const p1 = pts[i]!;
    const p2 = pts[i + 1]!;
    const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
    const dx = p2.x - p1.x;
    const c1x = p1.x + dx / 3;
    const c2x = p2.x - dx / 3;
    const slope1 = (p2.y - p0.y) / Math.max(1, p2.x - p0.x);
    const slope2 = (p3.y - p1.y) / Math.max(1, p3.x - p1.x);
    const minY = Math.min(p1.y, p2.y);
    const maxY = Math.max(p1.y, p2.y);
    const c1y = Math.max(minY, Math.min(maxY, p1.y + (slope1 * dx) / 3));
    const c2y = Math.max(minY, Math.min(maxY, p2.y - (slope2 * dx) / 3));
    d += ` C ${c1x.toFixed(2)} ${c1y.toFixed(2)}, ${c2x.toFixed(2)} ${c2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  return d;
}

function buildCsv(spec: ChartSpec): string {
  const esc = (cell: string) =>
    /[",\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
  if (spec.chartType === 'scatter') {
    const header = ['系列', '标签', 'X', 'Y', '大小'].map(esc).join(',');
    const rows: string[] = [header];
    for (const s of spec.series) {
      for (const pt of s.points ?? []) {
        rows.push(
          [
            s.name,
            pt.label ?? '',
            String(pt.x),
            String(pt.y),
            pt.size !== undefined ? String(pt.size) : '',
          ]
            .map(esc)
            .join(',')
        );
      }
    }
    return rows.join('\n');
  }
  const header = ['类别', ...spec.series.map((s) => s.name)].map(esc).join(',');
  const rows = spec.categories.map((cat, idx) =>
    [
      cat,
      ...spec.series.map((s) => {
        const v = s.values?.[idx];
        return v === null || v === undefined ? '' : String(v);
      }),
    ]
      .map(esc)
      .join(',')
  );
  return [header, ...rows].join('\n');
}

interface TooltipState {
  x: number;
  y: number;
  title: string;
  rows: Array<{ color: string; name: string; value: string }>;
}

export const InteractiveChartCard = memo(function InteractiveChartCard({
  spec,
  artifactId,
  inSplitPane = false,
}: {
  spec: ChartSpec;
  artifactId?: string;
  inSplitPane?: boolean;
}) {
  const openArtifact = useAppStore((s) => s.openArtifact);
  const showToast = useAppStore((s) => s.showToast);
  const reduced = useReducedMotion();
  const clipUid = useId().replace(/:/g, '');
  const stageRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const isInitialTypePaintRef = useRef(true);

  const [containerWidth, setContainerWidth] = useState(inSplitPane ? 520 : 600);
  const [activeType, setActiveType] = useState<ChartType>(spec.chartType);
  const [hiddenSeries, setHiddenSeries] = useState<Record<number, boolean>>({});
  const [showTable, setShowTable] = useState(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [hoverScatter, setHoverScatter] = useState<{ sIdx: number; pIdx: number } | null>(null);
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);
  const [copiedCsv, triggerCopiedCsv] = useTransientFlag(1600);

  useEffect(() => {
    setActiveType(spec.chartType);
    setHiddenSeries({});
    setHoverIdx(null);
    setHoverScatter(null);
    setTooltip(null);
  }, [spec]);

  // Trigger stagger delays only on initial mount / chart-type switch so legend toggles & hovers stay snappy
  useEffect(() => {
    isInitialTypePaintRef.current = true;
    const timer = window.setTimeout(() => {
      isInitialTypePaintRef.current = false;
    }, 320);
    return () => window.clearTimeout(timer);
  }, [spec, activeType]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    let rafId = 0;
    let pendingWidth: number | null = null;
    const flushSync = () => {
      rafId = 0;
      const w = Math.floor(pendingWidth ?? el.getBoundingClientRect().width);
      pendingWidth = null;
      if (w > 120) setContainerWidth(w);
    };
    const scheduleSync = (nextWidth?: number) => {
      if (document.body.classList.contains('is-resizing')) return;
      if (typeof nextWidth === 'number') {
        pendingWidth = nextWidth;
      }
      if (rafId) return;
      rafId = requestAnimationFrame(flushSync);
    };
    const onSplitResizeEnd = () => scheduleSync();
    flushSync();
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      scheduleSync(entry ? entry.contentRect.width : undefined);
    });
    ro.observe(el);
    window.addEventListener('qa-split-resize-end', onSplitResizeEnd);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
      window.removeEventListener('qa-split-resize-end', onSplitResizeEnd);
    };
  }, [showTable]);

  const isCartesian =
    activeType === 'line' || activeType === 'area' || activeType === 'bar';

  const visibleSeriesEntries = useMemo(
    () =>
      spec.series
        .map((s, idx) => ({ series: s, idx, color: getSeriesColor(idx) }))
        .filter((entry) => !hiddenSeries[entry.idx]),
    [spec.series, hiddenSeries]
  );

  const toggleSeries = (idx: number) => {
    setHiddenSeries((prev) => {
      const next = { ...prev, [idx]: !prev[idx] };
      const remaining = spec.series.filter((_, i) => !next[i]).length;
      if (remaining === 0) return prev;
      return next;
    });
  };

  const handleCopyCsv = async () => {
    try {
      await writeTextToClipboard(buildCsv(spec));
      triggerCopiedCsv();
    } catch {
      showToast('复制 CSV 失败');
    }
  };

  const handleExportSvg = () => {
    const svgEl = svgRef.current;
    if (!svgEl) return;
    const clone = svgEl.cloneNode(true) as SVGSVGElement;
    clone.querySelectorAll('[style]').forEach((node) => {
      const style = node.getAttribute('style') ?? '';
      if (style.includes('stroke-dasharray: 1px') || style.includes('pathLength')) {
        node.removeAttribute('style');
      }
    });
    const styles = getComputedStyle(document.documentElement);
    const varMap: Record<string, string> = {};
    for (const key of [
      '--bg-canvas',
      '--bg-surface',
      '--text-primary',
      '--text-secondary',
      '--text-muted',
      '--border-default',
      '--chart-1',
      '--chart-2',
      '--chart-3',
      '--chart-4',
      '--chart-5',
      '--chart-6',
      '--chart-grid',
      '--chart-axis',
      '--font-sans',
      '--font-mono',
    ]) {
      varMap[key] = styles.getPropertyValue(key).trim();
    }
    let serialized = new XMLSerializer().serializeToString(clone);
    serialized = serialized.replace(/var\((--[a-z0-9-]+)\)/gi, (full, name: string) => varMap[name] || full);
    const bg = varMap['--bg-canvas'] || '#ffffff';
    const wrapped = `<?xml version="1.0" encoding="UTF-8"?>\n${serialized.replace(
      '<svg ',
      `<svg style="background:${bg}" `
    )}`;
    const blob = new Blob([wrapped], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${spec.title.replace(/[\\/:*?"<>|]/g, '_') || 'chart'}.svg`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 15_000);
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
            kind: 'chart',
            content: JSON.stringify(spec),
            updatedAt: new Date().toISOString(),
          },
        },
      }));
    }
    openArtifact(artifactId);
  };

  const chartW = Math.max(280, containerWidth - 28);
  const chartH = activeType === 'pie' || activeType === 'donut' || activeType === 'radar'
    ? Math.min(340, Math.max(250, Math.round(chartW * 0.54)))
    : spec.horizontal && activeType === 'bar'
      ? Math.max(240, Math.min(440, spec.categories.length * 36 + 64))
      : Math.min(330, Math.max(240, Math.round(chartW * 0.48)));

  const placeTooltip = (localX: number, localY: number, title: string, rows: TooltipState['rows']) => {
    const flipLeft = localX > chartW * 0.6;
    const rawX = flipLeft ? localX - 200 : localX + 14;
    const clampedX = Math.max(8, Math.min(chartW - 216, rawX));
    const clampedY = Math.max(8, Math.min(chartH - 72, localY - 12));
    setTooltip({ x: clampedX, y: clampedY, title, rows });
  };

  const renderCartesian = () => {
    const isHorizontalBar = activeType === 'bar' && spec.horizontal;
    const isStacked = Boolean(spec.stacked) && (activeType === 'bar' || activeType === 'area');
    const pad = {
      top: 18,
      right: 18,
      bottom: spec.xAxisLabel ? 46 : 34,
      left: isHorizontalBar ? 92 : spec.yAxisLabel ? 58 : 48,
    };
    const plotW = Math.max(80, chartW - pad.left - pad.right);
    const plotH = Math.max(80, chartH - pad.top - pad.bottom);
    const catCount = Math.max(1, spec.categories.length);

    let minVal = 0;
    let maxVal = 0;
    if (isStacked) {
      for (let i = 0; i < catCount; i++) {
        let posSum = 0;
        let negSum = 0;
        for (const { series } of visibleSeriesEntries) {
          const v = series.values?.[i];
          if (v === null || v === undefined) continue;
          if (v >= 0) posSum += v;
          else negSum += v;
        }
        maxVal = Math.max(maxVal, posSum);
        minVal = Math.min(minVal, negSum);
      }
    } else {
      for (const { series } of visibleSeriesEntries) {
        for (const v of series.values ?? []) {
          if (v === null || v === undefined) continue;
          maxVal = Math.max(maxVal, v);
          minVal = Math.min(minVal, v);
        }
      }
    }
    const { min: axisMin, max: axisMax, ticks } = computeNiceTicks(minVal, maxVal, 5);
    const span = Math.max(1e-9, axisMax - axisMin);

    if (isHorizontalBar) {
      const valToX = (v: number) => pad.left + ((v - axisMin) / span) * plotW;
      const zeroX = valToX(0);
      const bandH = plotH / catCount;
      const groupCount = Math.max(1, visibleSeriesEntries.length);

      return (
        <svg
          ref={svgRef}
          className="chart-svg"
          viewBox={`0 0 ${chartW} ${chartH}`}
          style={{ height: chartH }}
          onPointerLeave={() => {
            setHoverIdx(null);
            setTooltip(null);
          }}
        >
          {ticks.map((t) => {
            const x = valToX(t);
            return (
              <g key={t}>
                <line
                  x1={x}
                  y1={pad.top}
                  x2={x}
                  y2={pad.top + plotH}
                  stroke={t === 0 ? 'var(--border-default)' : 'var(--chart-grid)'}
                  strokeDasharray={t === 0 ? undefined : '3 3'}
                />
                <text x={x} y={pad.top + plotH + 16} textAnchor="middle" className="chart-axis-text">
                  {formatNumberCompact(t)}
                </text>
              </g>
            );
          })}

          {spec.categories.map((cat, cIdx) => {
            const bandY = pad.top + cIdx * bandH;
            const isHovered = hoverIdx === cIdx;
            const innerH = Math.max(6, bandH * 0.68);
            const innerTop = bandY + (bandH - innerH) / 2;

            let stackPos = 0;
            let stackNeg = 0;

            return (
              <g
                key={`${cat}-${cIdx}`}
                onPointerMove={(e) => {
                  const rect = e.currentTarget.ownerSVGElement?.getBoundingClientRect();
                  const lx = rect ? e.clientX - rect.left : pad.left + plotW / 2;
                  const ly = rect ? e.clientY - rect.top : bandY;
                  setHoverIdx(cIdx);
                  placeTooltip(
                    lx,
                    ly,
                    cat,
                    visibleSeriesEntries.map(({ series, color }) => {
                      const v = series.values?.[cIdx];
                      return {
                        color,
                        name: series.name,
                        value: v === null || v === undefined ? '—' : formatValueWithUnit(v, spec.unit),
                      };
                    })
                  );
                }}
              >
                <rect
                  x={pad.left}
                  y={bandY}
                  width={plotW}
                  height={bandH}
                  fill={isHovered ? 'var(--accent-soft)' : 'transparent'}
                  rx={4}
                />
                <text
                  x={pad.left - 8}
                  y={bandY + bandH / 2 + 4}
                  textAnchor="end"
                  className="chart-axis-text"
                >
                  {cat.length > 12 ? `${cat.slice(0, 11)}…` : cat}
                </text>

                {visibleSeriesEntries.map(({ series, idx, color }, sPos) => {
                  const v = series.values?.[cIdx];
                  if (v === null || v === undefined) return null;

                  let xStart: number;
                  let xEnd: number;
                  let barY: number;
                  let barH: number;

                  if (isStacked) {
                    const base = v >= 0 ? stackPos : stackNeg;
                    const next = base + v;
                    if (v >= 0) stackPos = next;
                    else stackNeg = next;
                    xStart = valToX(Math.min(base, next));
                    xEnd = valToX(Math.max(base, next));
                    barY = innerTop;
                    barH = innerH;
                  } else {
                    const singleH = Math.max(3, (innerH - (groupCount - 1) * 2) / groupCount);
                    barY = innerTop + sPos * (singleH + 2);
                    barH = singleH;
                    xStart = Math.min(zeroX, valToX(v));
                    xEnd = Math.max(zeroX, valToX(v));
                  }

                  return (
                    <g key={idx}>
                      <motion.rect
                        initial={
                          reduced
                            ? false
                            : { x: zeroX, y: barY, width: 0, height: barH, opacity: 0 }
                        }
                        animate={{
                          x: xStart,
                          y: barY,
                          width: Math.max(2, xEnd - xStart),
                          height: barH,
                          opacity: hoverIdx === null || isHovered ? 0.92 : 0.45,
                        }}
                        transition={{
                          x: {
                            duration: reduced ? 0 : 0.42,
                            ease: CHART_EASE,
                            delay: !reduced && isInitialTypePaintRef.current ? Math.min(cIdx * 0.028, 0.24) : 0,
                          },
                          width: {
                            duration: reduced ? 0 : 0.42,
                            ease: CHART_EASE,
                            delay: !reduced && isInitialTypePaintRef.current ? Math.min(cIdx * 0.028, 0.24) : 0,
                          },
                          y: { duration: reduced ? 0 : 0.32, ease: CHART_EASE },
                          height: { duration: reduced ? 0 : 0.32, ease: CHART_EASE },
                          opacity: { duration: reduced ? 0 : 0.15, ease: 'easeOut' },
                        }}
                        rx={3}
                        fill={color}
                      />
                      {spec.showValues && !isStacked && (
                        <motion.text
                          initial={reduced ? false : { opacity: 0 }}
                          animate={{ x: xEnd + 5, y: barY + barH / 2 + 3.5, opacity: 1 }}
                          transition={{
                            duration: reduced ? 0 : 0.26,
                            delay: !reduced && isInitialTypePaintRef.current ? Math.min(0.14 + cIdx * 0.024, 0.3) : 0,
                            ease: CHART_EASE,
                          }}
                          className="chart-value-label"
                        >
                          {formatNumberCompact(v)}
                        </motion.text>
                      )}
                    </g>
                  );
                })}
              </g>
            );
          })}
        </svg>
      );
    }

    const valToY = (v: number) => pad.top + plotH - ((v - axisMin) / span) * plotH;
    const zeroY = valToY(0);
    const bandW = plotW / catCount;
    const xForCat = (cIdx: number) =>
      activeType === 'bar' || catCount === 1
        ? pad.left + (cIdx + 0.5) * bandW
        : pad.left + (cIdx / (catCount - 1)) * plotW;

    const labelStep = Math.max(1, Math.ceil(catCount / Math.max(3, Math.floor(plotW / 68))));

    const stackedBaselines = visibleSeriesEntries.map(() => new Array<number>(catCount).fill(0));
    if (isStacked) {
      for (let i = 0; i < catCount; i++) {
        let posAcc = 0;
        let negAcc = 0;
        visibleSeriesEntries.forEach(({ series }, sPos) => {
          const v = series.values?.[i] ?? 0;
          if (v >= 0) {
            stackedBaselines[sPos]![i] = posAcc;
            posAcc += v;
          } else {
            stackedBaselines[sPos]![i] = negAcc;
            negAcc += v;
          }
        });
      }
    }

    return (
      <svg
        ref={svgRef}
        className="chart-svg"
        viewBox={`0 0 ${chartW} ${chartH}`}
        style={{ height: chartH }}
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const lx = e.clientX - rect.left;
          const ly = e.clientY - rect.top;
          if (lx < pad.left || lx > pad.left + plotW || ly < pad.top || ly > pad.top + plotH) {
            setHoverIdx(null);
            setTooltip(null);
            return;
          }
          let nearest = 0;
          if (activeType === 'bar' || catCount === 1) {
            nearest = Math.max(0, Math.min(catCount - 1, Math.floor((lx - pad.left) / bandW)));
          } else {
            nearest = Math.max(
              0,
              Math.min(catCount - 1, Math.round(((lx - pad.left) / plotW) * (catCount - 1)))
            );
          }
          setHoverIdx(nearest);
          placeTooltip(
            lx,
            ly,
            spec.categories[nearest] ?? `#${nearest + 1}`,
            visibleSeriesEntries.map(({ series, color }) => {
              const v = series.values?.[nearest];
              return {
                color,
                name: series.name,
                value: v === null || v === undefined ? '—' : formatValueWithUnit(v, spec.unit),
              };
            })
          );
        }}
        onPointerLeave={() => {
          setHoverIdx(null);
          setTooltip(null);
        }}
      >
        <defs>
          {visibleSeriesEntries.map(({ idx, color }) => (
            <linearGradient
              key={idx}
              id={`qa_area_${clipUid}_${idx}`}
              x1="0"
              y1="0"
              x2="0"
              y2="1"
            >
              <stop offset="0%" stopColor={color} stopOpacity={0.28} />
              <stop offset="100%" stopColor={color} stopOpacity={0.02} />
            </linearGradient>
          ))}
        </defs>

        {/* Horizontal gridlines & Y ticks */}
        {ticks.map((t) => {
          const y = valToY(t);
          return (
            <g key={t}>
              <line
                x1={pad.left}
                y1={y}
                x2={pad.left + plotW}
                y2={y}
                stroke={t === 0 ? 'var(--border-default)' : 'var(--chart-grid)'}
                strokeDasharray={t === 0 ? undefined : '3 3'}
              />
              <text x={pad.left - 8} y={y + 3.5} textAnchor="end" className="chart-axis-text">
                {formatNumberCompact(t)}
              </text>
            </g>
          );
        })}

        {/* Axis labels */}
        {spec.yAxisLabel && (
          <text
            x={14}
            y={pad.top + plotH / 2}
            textAnchor="middle"
            transform={`rotate(-90 14 ${pad.top + plotH / 2})`}
            className="chart-axis-label"
          >
            {spec.yAxisLabel}
          </text>
        )}
        {spec.xAxisLabel && (
          <text
            x={pad.left + plotW / 2}
            y={chartH - 6}
            textAnchor="middle"
            className="chart-axis-label"
          >
            {spec.xAxisLabel}
          </text>
        )}

        {/* Hover column highlight */}
        <AnimatePresence>
          {hoverIdx !== null && (
            activeType === 'bar' ? (
              <motion.rect
                key="hover-bar-col"
                initial={reduced ? false : { opacity: 0, x: pad.left + hoverIdx * bandW }}
                animate={{ opacity: 1, x: pad.left + hoverIdx * bandW }}
                exit={{ opacity: 0 }}
                transition={{
                  x: { duration: reduced ? 0 : 0.12, ease: CHART_EASE },
                  opacity: { duration: reduced ? 0 : 0.12 },
                }}
                y={pad.top}
                width={bandW}
                height={plotH}
                fill="var(--accent-soft)"
                rx={4}
              />
            ) : (
              <motion.line
                key="hover-crosshair"
                initial={
                  reduced ? false : { opacity: 0, x1: xForCat(hoverIdx), x2: xForCat(hoverIdx) }
                }
                animate={{ opacity: 1, x1: xForCat(hoverIdx), x2: xForCat(hoverIdx) }}
                exit={{ opacity: 0 }}
                transition={{
                  x1: { duration: reduced ? 0 : 0.12, ease: CHART_EASE },
                  x2: { duration: reduced ? 0 : 0.12, ease: CHART_EASE },
                  opacity: { duration: reduced ? 0 : 0.12 },
                }}
                y1={pad.top}
                y2={pad.top + plotH}
                stroke="var(--border-strong)"
                strokeDasharray="3 3"
              />
            )
          )}
        </AnimatePresence>

        {/* X ticks */}
        {spec.categories.map((cat, cIdx) => {
          if (cIdx % labelStep !== 0 && cIdx !== catCount - 1) return null;
          const x = xForCat(cIdx);
          return (
            <text
              key={`${cat}-${cIdx}`}
              x={x}
              y={pad.top + plotH + 17}
              textAnchor="middle"
              className="chart-axis-text"
            >
              {cat.length > 10 ? `${cat.slice(0, 9)}…` : cat}
            </text>
          );
        })}

        {/* Series geometries */}
        {activeType === 'bar'
          ? spec.categories.map((_, cIdx) => {
              const groupW = Math.min(54, bandW * 0.72);
              const groupLeft = pad.left + cIdx * bandW + (bandW - groupW) / 2;
              const n = Math.max(1, visibleSeriesEntries.length);
              return visibleSeriesEntries.map(({ series, idx, color }, sPos) => {
                const v = series.values?.[cIdx];
                if (v === null || v === undefined) return null;
                let barX: number;
                let barW: number;
                let yTop: number;
                let barH: number;
                if (isStacked) {
                  const base = stackedBaselines[sPos]?.[cIdx] ?? 0;
                  const topVal = base + v;
                  const yA = valToY(base);
                  const yB = valToY(topVal);
                  yTop = Math.min(yA, yB);
                  barH = Math.max(2, Math.abs(yA - yB));
                  barX = groupLeft;
                  barW = groupW;
                } else {
                  const gap = n > 1 ? 2 : 0;
                  barW = Math.max(3, (groupW - gap * (n - 1)) / n);
                  barX = groupLeft + sPos * (barW + gap);
                  const yVal = valToY(v);
                  yTop = Math.min(yVal, zeroY);
                  barH = Math.max(2, Math.abs(yVal - zeroY));
                }
                const dimmed = hoverIdx !== null && hoverIdx !== cIdx;
                const barDelay =
                  !reduced && isInitialTypePaintRef.current ? Math.min(cIdx * 0.024, 0.24) : 0;
                return (
                  <g key={`${cIdx}-${idx}`}>
                    <motion.rect
                      initial={
                        reduced
                          ? false
                          : { x: barX, y: zeroY, width: barW, height: 0, opacity: 0 }
                      }
                      animate={{
                        x: barX,
                        y: yTop,
                        width: barW,
                        height: barH,
                        opacity: dimmed ? 0.45 : 0.92,
                      }}
                      transition={{
                        y: { duration: reduced ? 0 : 0.42, ease: CHART_EASE, delay: barDelay },
                        height: { duration: reduced ? 0 : 0.42, ease: CHART_EASE, delay: barDelay },
                        x: { duration: reduced ? 0 : 0.32, ease: CHART_EASE },
                        width: { duration: reduced ? 0 : 0.32, ease: CHART_EASE },
                        opacity: { duration: reduced ? 0 : 0.15, ease: 'easeOut' },
                      }}
                      rx={3}
                      fill={color}
                    />
                    {spec.showValues && !isStacked && (
                      <motion.text
                        initial={reduced ? false : { opacity: 0 }}
                        animate={{
                          x: barX + barW / 2,
                          y: v >= 0 ? yTop - 4 : yTop + barH + 11,
                          opacity: 1,
                        }}
                        transition={{
                          duration: reduced ? 0 : 0.26,
                          delay: !reduced && isInitialTypePaintRef.current ? Math.min(0.14 + cIdx * 0.02, 0.28) : 0,
                          ease: CHART_EASE,
                        }}
                        textAnchor="middle"
                        className="chart-value-label"
                      >
                        {formatNumberCompact(v)}
                      </motion.text>
                    )}
                  </g>
                );
              });
            })
          : visibleSeriesEntries.map(({ series, idx, color }, sPos) => {
              // Build contiguous point segments split on null gaps
              const segments: Array<Array<{ x: number; y: number; val: number; cIdx: number }>> = [];
              let currentSeg: Array<{ x: number; y: number; val: number; cIdx: number }> = [];
              for (let cIdx = 0; cIdx < catCount; cIdx++) {
                const v = series.values?.[cIdx];
                if (v === null || v === undefined) {
                  if (currentSeg.length > 0) {
                    segments.push(currentSeg);
                    currentSeg = [];
                  }
                  continue;
                }
                const base = isStacked ? (stackedBaselines[sPos]?.[cIdx] ?? 0) : 0;
                currentSeg.push({
                  x: xForCat(cIdx),
                  y: valToY(base + v),
                  val: v,
                  cIdx,
                });
              }
              if (currentSeg.length > 0) segments.push(currentSeg);

              const smoothLine = spec.smooth !== false;

              return (
                <g key={idx}>
                  {segments.map((seg, segIdx) => {
                    const linePath = buildSmoothPath(seg, smoothLine);
                    const first = seg[0]!;
                    const last = seg[seg.length - 1]!;
                    const baseFirstY = isStacked
                      ? valToY(stackedBaselines[sPos]?.[first.cIdx] ?? 0)
                      : zeroY;
                    const baseLastY = isStacked
                      ? valToY(stackedBaselines[sPos]?.[last.cIdx] ?? 0)
                      : zeroY;
                    const areaPath =
                      activeType === 'area' && seg.length > 1
                        ? `${linePath} L ${last.x.toFixed(2)} ${baseLastY.toFixed(2)} L ${first.x.toFixed(2)} ${baseFirstY.toFixed(2)} Z`
                        : null;

                    return (
                      <g key={segIdx}>
                        {areaPath && (
                          <motion.path
                            d={areaPath}
                            fill={`url(#qa_area_${clipUid}_${idx})`}
                            initial={reduced ? false : { opacity: 0 }}
                            animate={{ opacity: 1 }}
                            transition={{
                              duration: reduced ? 0 : 0.42,
                              delay: reduced ? 0 : 0.08,
                              ease: CHART_EASE,
                            }}
                          />
                        )}
                        {seg.length > 1 && (
                          <motion.path
                            d={linePath}
                            fill="none"
                            stroke={color}
                            strokeWidth={2}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            initial={reduced ? false : { pathLength: 0, opacity: 0.15 }}
                            animate={{ pathLength: 1, opacity: 1 }}
                            transition={{
                              pathLength: { duration: reduced ? 0 : 0.56, ease: CHART_EASE },
                              opacity: { duration: reduced ? 0 : 0.22 },
                            }}
                          />
                        )}
                        {seg.map((pt, ptPos) => {
                          const isHovered = hoverIdx === pt.cIdx;
                          const targetR = isHovered ? 4.8 : seg.length <= 16 ? 2.8 : 0;
                          return (
                            <g key={pt.cIdx}>
                              <motion.circle
                                initial={
                                  reduced ? false : { cx: pt.x, cy: pt.y, r: 0, opacity: 0 }
                                }
                                animate={{ cx: pt.x, cy: pt.y, r: targetR, opacity: 1 }}
                                transition={{
                                  r: { duration: reduced ? 0 : 0.14, ease: 'easeOut' },
                                  cx: { duration: 0 },
                                  cy: { duration: 0 },
                                  opacity: {
                                    duration: reduced ? 0 : 0.2,
                                    delay:
                                      !reduced && isInitialTypePaintRef.current
                                        ? Math.min(0.12 + ptPos * 0.018, 0.32)
                                        : 0,
                                  },
                                }}
                                fill={isHovered ? 'var(--bg-canvas)' : color}
                                stroke={color}
                                strokeWidth={isHovered ? 2.2 : 1.2}
                              />
                              {spec.showValues && (
                                <motion.text
                                  initial={reduced ? false : { opacity: 0 }}
                                  animate={{ x: pt.x, y: pt.y - 7, opacity: 1 }}
                                  transition={{
                                    duration: reduced ? 0 : 0.24,
                                    delay:
                                      !reduced && isInitialTypePaintRef.current
                                        ? Math.min(0.18 + ptPos * 0.018, 0.36)
                                        : 0,
                                    ease: CHART_EASE,
                                  }}
                                  textAnchor="middle"
                                  className="chart-value-label"
                                >
                                  {formatNumberCompact(pt.val)}
                                </motion.text>
                              )}
                            </g>
                          );
                        })}
                      </g>
                    );
                  })}
                </g>
              );
            })}
      </svg>
    );
  };

  const renderPieOrDonut = () => {
    const primarySeries = spec.series[0];
    const values = primarySeries?.values ?? [];
    const slices = spec.categories
      .map((cat, idx) => ({
        cat,
        idx,
        val: Math.max(0, values[idx] ?? 0),
        color: getSeriesColor(idx),
      }))
      .filter((s) => !hiddenSeries[s.idx] && s.val > 0);

    const total = slices.reduce((sum, s) => sum + s.val, 0);
    const cx = chartW / 2;
    const cy = chartH / 2;
    const outerR = Math.max(54, Math.min(chartW, chartH) * 0.39);
    const innerR = activeType === 'donut' ? outerR * 0.56 : 0;

    let angle = -Math.PI / 2;
    const arcs = slices.map((s) => {
      const frac = total > 0 ? s.val / total : 0;
      const sweep = frac * Math.PI * 2;
      const start = angle;
      const end = angle + sweep;
      angle = end;
      return { ...s, frac, start, end };
    });

    const describeArc = (rIn: number, rOut: number, start: number, end: number) => {
      if (end - start >= Math.PI * 1.999) {
        // Full circle special case
        return rIn > 0
          ? `M ${cx} ${cy - rOut} A ${rOut} ${rOut} 0 1 1 ${cx - 0.01} ${cy - rOut} Z M ${cx} ${cy - rIn} A ${rIn} ${rIn} 0 1 0 ${cx - 0.01} ${cy - rIn} Z`
          : `M ${cx} ${cy - rOut} A ${rOut} ${rOut} 0 1 1 ${cx - 0.01} ${cy - rOut} Z`;
      }
      const x1 = cx + rOut * Math.cos(start);
      const y1 = cy + rOut * Math.sin(start);
      const x2 = cx + rOut * Math.cos(end);
      const y2 = cy + rOut * Math.sin(end);
      const large = end - start > Math.PI ? 1 : 0;
      if (rIn <= 0) {
        return `M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${rOut} ${rOut} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`;
      }
      const ix1 = cx + rIn * Math.cos(end);
      const iy1 = cy + rIn * Math.sin(end);
      const ix2 = cx + rIn * Math.cos(start);
      const iy2 = cy + rIn * Math.sin(start);
      return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${rOut} ${rOut} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} L ${ix1.toFixed(2)} ${iy1.toFixed(2)} A ${rIn} ${rIn} 0 ${large} 0 ${ix2.toFixed(2)} ${iy2.toFixed(2)} Z`;
    };

    const hoveredSlice = hoverIdx !== null ? arcs.find((a) => a.idx === hoverIdx) : null;

    return (
      <svg
        ref={svgRef}
        className="chart-svg"
        viewBox={`0 0 ${chartW} ${chartH}`}
        style={{ height: chartH }}
        onPointerLeave={() => {
          setHoverIdx(null);
          setTooltip(null);
        }}
      >
        <motion.g
          initial={reduced ? false : { opacity: 0, scale: 0.92, rotate: -14 }}
          animate={{ opacity: 1, scale: 1, rotate: 0 }}
          transition={{ duration: reduced ? 0 : 0.46, ease: CHART_EASE }}
          style={{ transformOrigin: `${cx}px ${cy}px` }}
        >
          {arcs.map((a) => {
            const isHovered = hoverIdx === a.idx;
            const midAngle = (a.start + a.end) / 2;
            return (
              <motion.path
                key={a.idx}
                d={describeArc(innerR, outerR, a.start, a.end)}
                fill={a.color}
                fillRule="evenodd"
                stroke="var(--bg-canvas)"
                strokeWidth={2}
                animate={{
                  x: isHovered ? Math.cos(midAngle) * 5.5 : 0,
                  y: isHovered ? Math.sin(midAngle) * 5.5 : 0,
                  opacity: hoverIdx === null || isHovered ? 0.94 : 0.45,
                }}
                transition={{ duration: reduced ? 0 : 0.2, ease: CHART_EASE }}
                onPointerMove={(e) => {
                  const rect = e.currentTarget.ownerSVGElement?.getBoundingClientRect();
                  const lx = rect ? e.clientX - rect.left : cx;
                  const ly = rect ? e.clientY - rect.top : cy;
                  setHoverIdx(a.idx);
                  placeTooltip(lx, ly, a.cat, [
                    {
                      color: a.color,
                      name: `${(a.frac * 100).toFixed(1)}%`,
                      value: formatValueWithUnit(a.val, spec.unit),
                    },
                  ]);
                }}
              />
            );
          })}
        </motion.g>

        {activeType === 'donut' && (
          <g pointerEvents="none">
            <text
              x={cx}
              y={cy - 4}
              textAnchor="middle"
              style={{ fontSize: 11, fill: 'var(--text-muted)', fontFamily: 'var(--font-sans)' }}
            >
              {hoveredSlice ? hoveredSlice.cat : '总计'}
            </text>
            <text
              x={cx}
              y={cy + 16}
              textAnchor="middle"
              style={{
                fontSize: 15,
                fontWeight: 600,
                fill: 'var(--text-primary)',
                fontFamily: 'var(--font-mono)',
              }}
            >
              {formatNumberCompact(hoveredSlice ? hoveredSlice.val : total)}
              {spec.unit ? ` ${spec.unit}` : ''}
            </text>
          </g>
        )}
      </svg>
    );
  };

  const renderScatter = () => {
    const pad = {
      top: 18,
      right: 20,
      bottom: spec.xAxisLabel ? 46 : 34,
      left: spec.yAxisLabel ? 58 : 48,
    };
    const plotW = Math.max(80, chartW - pad.left - pad.right);
    const plotH = Math.max(80, chartH - pad.top - pad.bottom);

    let xMin = Infinity;
    let xMax = -Infinity;
    let yMin = Infinity;
    let yMax = -Infinity;
    for (const { series } of visibleSeriesEntries) {
      for (const pt of series.points ?? []) {
        xMin = Math.min(xMin, pt.x);
        xMax = Math.max(xMax, pt.x);
        yMin = Math.min(yMin, pt.y);
        yMax = Math.max(yMax, pt.y);
      }
    }
    if (!Number.isFinite(xMin)) {
      xMin = 0;
      xMax = 10;
      yMin = 0;
      yMax = 10;
    }
    const xTicks = computeNiceTicks(xMin, xMax, 5);
    const yTicks = computeNiceTicks(yMin, yMax, 5);
    const xSpan = Math.max(1e-9, xTicks.max - xTicks.min);
    const ySpan = Math.max(1e-9, yTicks.max - yTicks.min);
    const toX = (x: number) => pad.left + ((x - xTicks.min) / xSpan) * plotW;
    const toY = (y: number) => pad.top + plotH - ((y - yTicks.min) / ySpan) * plotH;

    return (
      <svg
        ref={svgRef}
        className="chart-svg"
        viewBox={`0 0 ${chartW} ${chartH}`}
        style={{ height: chartH }}
        onPointerLeave={() => {
          setHoverScatter(null);
          setTooltip(null);
        }}
      >
        {yTicks.ticks.map((t) => {
          const y = toY(t);
          return (
            <g key={`y-${t}`}>
              <line
                x1={pad.left}
                y1={y}
                x2={pad.left + plotW}
                y2={y}
                stroke={t === 0 ? 'var(--border-default)' : 'var(--chart-grid)'}
                strokeDasharray={t === 0 ? undefined : '3 3'}
              />
              <text x={pad.left - 8} y={y + 3.5} textAnchor="end" className="chart-axis-text">
                {formatNumberCompact(t)}
              </text>
            </g>
          );
        })}
        {xTicks.ticks.map((t) => {
          const x = toX(t);
          return (
            <g key={`x-${t}`}>
              <line
                x1={x}
                y1={pad.top}
                x2={x}
                y2={pad.top + plotH}
                stroke={t === 0 ? 'var(--border-default)' : 'var(--chart-grid)'}
                strokeDasharray={t === 0 ? undefined : '3 3'}
              />
              <text x={x} y={pad.top + plotH + 17} textAnchor="middle" className="chart-axis-text">
                {formatNumberCompact(t)}
              </text>
            </g>
          );
        })}

        {spec.yAxisLabel && (
          <text
            x={14}
            y={pad.top + plotH / 2}
            textAnchor="middle"
            transform={`rotate(-90 14 ${pad.top + plotH / 2})`}
            className="chart-axis-label"
          >
            {spec.yAxisLabel}
          </text>
        )}
        {spec.xAxisLabel && (
          <text
            x={pad.left + plotW / 2}
            y={chartH - 6}
            textAnchor="middle"
            className="chart-axis-label"
          >
            {spec.xAxisLabel}
          </text>
        )}

        {visibleSeriesEntries.map(({ series, idx, color }) =>
          (series.points ?? []).map((pt: ChartScatterPoint, pIdx: number) => {
            const cx = toX(pt.x);
            const cy = toY(pt.y);
            const r = pt.size ? Math.max(4, Math.min(18, Math.sqrt(pt.size) * 2.2)) : 5;
            const isHovered = hoverScatter?.sIdx === idx && hoverScatter?.pIdx === pIdx;
            const ptDelay =
              !reduced && isInitialTypePaintRef.current ? Math.min(pIdx * 0.016, 0.24) : 0;
            return (
              <motion.circle
                key={`${idx}-${pIdx}`}
                initial={reduced ? false : { cx, cy, r: 0, fillOpacity: 0 }}
                animate={{
                  cx,
                  cy,
                  r: isHovered ? r + 2.2 : r,
                  fillOpacity: isHovered ? 0.95 : 0.72,
                }}
                transition={{
                  r: { duration: reduced ? 0 : 0.14, ease: 'easeOut', delay: ptDelay },
                  fillOpacity: { duration: reduced ? 0 : 0.14, ease: 'easeOut' },
                  cx: { duration: reduced ? 0 : 0.32, ease: CHART_EASE },
                  cy: { duration: reduced ? 0 : 0.32, ease: CHART_EASE },
                }}
                fill={color}
                stroke={isHovered ? 'var(--bg-canvas)' : color}
                strokeWidth={isHovered ? 2 : 1.2}
                onPointerMove={(e) => {
                  const rect = e.currentTarget.ownerSVGElement?.getBoundingClientRect();
                  const lx = rect ? e.clientX - rect.left : cx;
                  const ly = rect ? e.clientY - rect.top : cy;
                  setHoverScatter({ sIdx: idx, pIdx });
                  placeTooltip(lx, ly, pt.label ?? series.name, [
                    { color, name: spec.xAxisLabel || 'X', value: formatNumberCompact(pt.x) },
                    {
                      color,
                      name: spec.yAxisLabel || 'Y',
                      value: formatValueWithUnit(pt.y, spec.unit),
                    },
                  ]);
                }}
              />
            );
          })
        )}
      </svg>
    );
  };

  const renderRadar = () => {
    const dimCount = Math.max(3, spec.categories.length);
    const cx = chartW / 2;
    const cy = chartH / 2 + 4;
    const radius = Math.max(58, Math.min(chartW, chartH) * 0.34);

    let maxVal = 0;
    for (const { series } of visibleSeriesEntries) {
      for (const v of series.values ?? []) {
        if (v !== null && v !== undefined) maxVal = Math.max(maxVal, v);
      }
    }
    const { max: axisMax } = computeNiceTicks(0, Math.max(1, maxVal), 5);
    const levels = 4;

    const pointAt = (dimIdx: number, r: number) => {
      const angle = -Math.PI / 2 + (dimIdx / dimCount) * Math.PI * 2;
      return {
        x: cx + r * Math.cos(angle),
        y: cy + r * Math.sin(angle),
      };
    };

    return (
      <svg
        ref={svgRef}
        className="chart-svg"
        viewBox={`0 0 ${chartW} ${chartH}`}
        style={{ height: chartH }}
        onPointerLeave={() => {
          setHoverIdx(null);
          setTooltip(null);
        }}
      >
        {/* Concentric rings */}
        {Array.from({ length: levels }, (_, l) => {
          const r = (radius * (l + 1)) / levels;
          const pts = Array.from({ length: dimCount }, (__, d) => pointAt(d, r));
          const dStr = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(2)} ${p.y.toFixed(2)}`).join(' ') + ' Z';
          return (
            <path
              key={l}
              d={dStr}
              fill="none"
              stroke="var(--chart-grid)"
              strokeDasharray={l === levels - 1 ? undefined : '2 2'}
            />
          );
        })}

        {/* Spokes & labels */}
        {spec.categories.map((cat, dIdx) => {
          const edge = pointAt(dIdx, radius);
          const lbl = pointAt(dIdx, radius + 16);
          const anchor =
            Math.abs(lbl.x - cx) < 10 ? 'middle' : lbl.x > cx ? 'start' : 'end';
          return (
            <g key={dIdx}>
              <line x1={cx} y1={cy} x2={edge.x} y2={edge.y} stroke="var(--chart-grid)" />
              <text
                x={lbl.x}
                y={lbl.y + 3.5}
                textAnchor={anchor}
                className="chart-axis-text"
                style={{
                  fontWeight: hoverIdx === dIdx ? 600 : 400,
                  fill: hoverIdx === dIdx ? 'var(--text-primary)' : 'var(--chart-axis)',
                }}
              >
                {cat}
              </text>
            </g>
          );
        })}

        {/* Series polygons */}
        {visibleSeriesEntries.map(({ series, idx, color }) => {
          const pts = spec.categories.map((_, dIdx) => {
            const v = Math.max(0, series.values?.[dIdx] ?? 0);
            const r = axisMax > 0 ? (v / axisMax) * radius : 0;
            return pointAt(dIdx, r);
          });
          const dStr =
            pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(2)} ${p.y.toFixed(2)}`).join(' ') + ' Z';
          return (
            <motion.g
              key={idx}
              initial={reduced ? false : { opacity: 0, scale: 0.16 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ duration: reduced ? 0 : 0.44, ease: CHART_EASE }}
              style={{ transformOrigin: `${cx}px ${cy}px` }}
            >
              <path d={dStr} fill={color} fillOpacity={0.18} stroke={color} strokeWidth={2} />
              {pts.map((pt, dIdx) => (
                <motion.circle
                  key={dIdx}
                  animate={{
                    cx: pt.x,
                    cy: pt.y,
                    r: hoverIdx === dIdx ? 5 : 3.2,
                  }}
                  transition={{
                    r: { duration: reduced ? 0 : 0.14, ease: 'easeOut' },
                    cx: { duration: 0 },
                    cy: { duration: 0 },
                  }}
                  fill={hoverIdx === dIdx ? 'var(--bg-canvas)' : color}
                  stroke={color}
                  strokeWidth={hoverIdx === dIdx ? 2 : 1}
                  onPointerMove={(e) => {
                    const rect = e.currentTarget.ownerSVGElement?.getBoundingClientRect();
                    const lx = rect ? e.clientX - rect.left : pt.x;
                    const ly = rect ? e.clientY - rect.top : pt.y;
                    setHoverIdx(dIdx);
                    placeTooltip(
                      lx,
                      ly,
                      spec.categories[dIdx] ?? `#${dIdx + 1}`,
                      visibleSeriesEntries.map((entry) => {
                        const val = entry.series.values?.[dIdx];
                        return {
                          color: entry.color,
                          name: entry.series.name,
                          value:
                            val === null || val === undefined
                              ? '—'
                              : formatValueWithUnit(val, spec.unit),
                        };
                      })
                    );
                  }}
                />
              ))}
            </motion.g>
          );
        })}
      </svg>
    );
  };

  return (
    <motion.div
      initial={reduced ? false : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: reduced ? 0 : 0.28, ease: CHART_EASE }}
      className={`interactive-card${inSplitPane ? ' in-split' : ''}`}
    >
      <div className="interactive-header">
        <div className="interactive-header-left">
          <BarChart3 size={13.5} strokeWidth={1.6} style={{ color: 'var(--accent)', flexShrink: 0 }} />
          <div className="interactive-title-group">
            <span className="interactive-title">{spec.title}</span>
            {spec.subtitle && <span className="interactive-subtitle">{spec.subtitle}</span>}
          </div>
        </div>

        <div className="interactive-actions">
          <AnimatePresence initial={false}>
            {isCartesian && !showTable && (
              <motion.div
                key="type-switch"
                layout
                initial={{ opacity: 0, scale: 0.94, width: 0 }}
                animate={{ opacity: 1, scale: 1, width: 'auto' }}
                exit={{ opacity: 0, scale: 0.94, width: 0 }}
                transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                className="interactive-collapsible-tool"
              >
                <div className="interactive-type-seg" role="group" aria-label="切换图表类型">
                  <GlisseSegmented<'line' | 'area' | 'bar'>
                    value={activeType as 'line' | 'area' | 'bar'}
                    onChange={(t) => setActiveType(t)}
                    options={[
                      { value: 'line', label: '折线' },
                      { value: 'area', label: '面积' },
                      { value: 'bar', label: '柱状' },
                    ]}
                  />
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          <motion.button
            layout
            type="button"
            className={`interactive-tool-btn${showTable ? ' active' : ''}`}
            title={showTable ? '返回图表' : '查看数据表'}
            onClick={() => setShowTable((v) => !v)}
          >
            <Table2 size={12} strokeWidth={1.6} />
            <span>{showTable ? '图表' : '数据表'}</span>
          </motion.button>

          <motion.button
            layout
            type="button"
            className={`interactive-tool-btn${copiedCsv ? ' is-copied' : ''}`}
            title={copiedCsv ? '已复制 CSV' : '复制 CSV 数据'}
            onClick={() => void handleCopyCsv()}
          >
            <CopyIconMorph copied={copiedCsv} size={12} />
            <span>{copiedCsv ? '已复制' : 'CSV'}</span>
          </motion.button>

          <AnimatePresence initial={false}>
            {!showTable && (
              <motion.button
                key="export-svg"
                layout
                initial={{ opacity: 0, scale: 0.92, width: 0 }}
                animate={{ opacity: 1, scale: 1, width: 'auto' }}
                exit={{ opacity: 0, scale: 0.92, width: 0 }}
                transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                type="button"
                className="interactive-tool-btn interactive-collapsible-btn"
                title="导出 SVG"
                onClick={handleExportSvg}
              >
                <Download size={12} strokeWidth={1.6} />
                <span>SVG</span>
              </motion.button>
            )}
          </AnimatePresence>

          {!inSplitPane && artifactId && (
            <motion.button
              layout
              type="button"
              className="interactive-tool-btn"
              title="在右侧分屏中展开"
              onClick={handleExpandSplit}
            >
              <Columns2 size={12} strokeWidth={1.6} />
              <span>分屏</span>
            </motion.button>
          )}
        </div>
      </div>

      <div className="interactive-stage">
        <AnimatePresence mode="wait" initial={false}>
          {showTable ? (
            <motion.div
              key="table-view"
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
              className="chart-table-wrap"
            >
            <table className="editorial-table">
              <thead>
                {activeType === 'scatter' ? (
                  <tr>
                    <th>系列</th>
                    <th>标签</th>
                    <th>{spec.xAxisLabel || 'X'}</th>
                    <th>{spec.yAxisLabel || 'Y'}</th>
                  </tr>
                ) : (
                  <tr>
                    <th>类别</th>
                    {spec.series.map((s, idx) => (
                      <th key={idx}>{s.name}</th>
                    ))}
                  </tr>
                )}
              </thead>
              <tbody>
                {activeType === 'scatter'
                  ? spec.series.flatMap((s, sIdx) =>
                      (s.points ?? []).map((pt, pIdx) => (
                        <tr key={`${sIdx}-${pIdx}`}>
                          <td>
                            <strong>{s.name}</strong>
                          </td>
                          <td>{pt.label ?? '—'}</td>
                          <td className="mono">{formatNumberCompact(pt.x)}</td>
                          <td className="mono">{formatValueWithUnit(pt.y, spec.unit)}</td>
                        </tr>
                      ))
                    )
                  : spec.categories.map((cat, cIdx) => (
                      <tr key={`${cat}-${cIdx}`}>
                        <td>
                          <strong>{cat}</strong>
                        </td>
                        {spec.series.map((s, sIdx) => {
                          const v = s.values?.[cIdx];
                          return (
                            <td key={sIdx} className="mono">
                              {v === null || v === undefined ? '—' : formatValueWithUnit(v, spec.unit)}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
              </tbody>
            </table>
            </motion.div>
          ) : (
            <motion.div
              key="chart-view"
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
            >
              <div className="chart-canvas-wrap" ref={stageRef}>
              <AnimatePresence mode="wait" initial={false}>
                <motion.div
                  key={activeType}
                  initial={reduced ? false : { opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={reduced ? undefined : { opacity: 0, y: -3 }}
                  transition={{ duration: reduced ? 0 : 0.16, ease: CHART_EASE }}
                >
                  {isCartesian
                    ? renderCartesian()
                    : activeType === 'pie' || activeType === 'donut'
                      ? renderPieOrDonut()
                      : activeType === 'scatter'
                        ? renderScatter()
                        : renderRadar()}
                </motion.div>
              </AnimatePresence>

              <AnimatePresence>
                {tooltip && (
                  <motion.div
                    key="chart-tooltip"
                    initial={reduced ? false : { opacity: 0, scale: 0.96, y: 3 }}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    exit={reduced ? undefined : { opacity: 0, scale: 0.96, y: 2 }}
                    transition={{ duration: reduced ? 0 : 0.14, ease: CHART_EASE }}
                    className="chart-tooltip"
                    style={{ left: tooltip.x, top: tooltip.y + 14 }}
                  >
                    <div className="chart-tooltip-title">{tooltip.title}</div>
                    {tooltip.rows.map((row, idx) => (
                      <div key={idx} className="chart-tooltip-row">
                        <span className="chart-tooltip-name">
                          <span
                            className="chart-legend-dot"
                            style={{ background: row.color }}
                          />
                          <span className="truncate">{row.name}</span>
                        </span>
                        <span className="chart-tooltip-val">{row.value}</span>
                      </div>
                    ))}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            {(spec.series.length > 1 || activeType === 'pie' || activeType === 'donut') && (
              <div className="chart-legend" aria-label="图例筛选">
                {activeType === 'pie' || activeType === 'donut'
                  ? spec.categories.map((cat, idx) => (
                      <button
                        key={`${cat}-${idx}`}
                        type="button"
                        className={`chart-legend-pill${hiddenSeries[idx] ? ' is-hidden' : ''}`}
                        onClick={() => {
                          setHiddenSeries((prev) => {
                            const next = { ...prev, [idx]: !prev[idx] };
                            const primaryVals = spec.series[0]?.values ?? [];
                            const remaining = spec.categories.filter(
                              (_, i) => !next[i] && Number(primaryVals[i] ?? 0) > 0
                            ).length;
                            return remaining === 0 ? prev : next;
                          });
                        }}
                      >
                        <span
                          className="chart-legend-dot"
                          style={{ background: getSeriesColor(idx) }}
                        />
                        <span>{cat}</span>
                      </button>
                    ))
                  : spec.series.map((s, idx) => (
                      <button
                        key={`${s.name}-${idx}`}
                        type="button"
                        className={`chart-legend-pill${hiddenSeries[idx] ? ' is-hidden' : ''}`}
                        onClick={() => toggleSeries(idx)}
                      >
                        <span
                          className="chart-legend-dot"
                          style={{ background: getSeriesColor(idx) }}
                        />
                        <span>{s.name}</span>
                      </button>
                    ))}
              </div>
            )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </motion.div>
  );
});
