import { memo, useMemo, useState } from 'react';
import {
  BarChart3,
  ChevronDown,
  ChevronRight,
  Columns2,
  ExternalLink,
  FileDiff,
  FilePenLine,
  FilePlus2,
  Layers,
  SlidersHorizontal,
} from 'lucide-react';
import type { ArtifactDoc } from '@quiet-agent/core';
import type { InteractiveSurfaceState, TurnFileChangeItem } from '../data/seedData';
import { useAppStore } from '../store/useAppStore';

interface TurnOutputsOverviewProps {
  fileChanges?: TurnFileChangeItem[];
  interactiveSurfaces?: InteractiveSurfaceState[];
  artifacts?: Record<string, ArtifactDoc>;
  onOpenArtifact: (artifactId: string, options?: { viewMode?: 'preview' | 'source' | 'diff' }) => void;
}

function splitPathParts(rawPath: string): { dir: string; base: string } {
  const clean = rawPath.replace(/\\/g, '/');
  const idx = clean.lastIndexOf('/');
  if (idx <= 0) return { dir: '', base: clean };
  return { dir: clean.slice(0, idx + 1), base: clean.slice(idx + 1) };
}

export const UnifiedDiffView = memo(function UnifiedDiffView({ diff }: { diff: string }) {
  const lines = useMemo(() => diff.split('\n'), [diff]);
  return (
    <div className="diff-view mono">
      {lines.map((line, idx) => {
        const cls = line.startsWith('@@')
          ? 'diff-line hunk'
          : line.startsWith('+++') || line.startsWith('---')
            ? 'diff-line header'
            : line.startsWith('+')
              ? 'diff-line add'
              : line.startsWith('-')
                ? 'diff-line del'
                : 'diff-line ctx';
        return (
          <div key={idx} className={cls}>
            {line || ' '}
          </div>
        );
      })}
    </div>
  );
});

/**
 * Displays a concise overview of file changes (+N/-M, diff preview) and interactive artifacts
 * produced in a conversation turn.
 */
export const TurnOutputsOverview = memo(function TurnOutputsOverview({
  fileChanges = [],
  interactiveSurfaces = [],
  artifacts: artifactsProp,
  onOpenArtifact,
}: TurnOutputsOverviewProps) {
  const storeArtifacts = useAppStore((s) => (artifactsProp ? undefined : s.artifacts));
  const artifacts = artifactsProp ?? storeArtifacts ?? {};
  const openLocalFilePreview = useAppStore((s) => s.openLocalFilePreview);
  const openLocalFileWithSystem = useAppStore((s) => s.openLocalFileWithSystem);
  const canOpenWithSystem = Boolean(window.quietAgent?.openLocalFile);

  const totalItems = fileChanges.length + interactiveSurfaces.length;
  const [collapsed, setCollapsed] = useState(() => totalItems > 5);
  const [expandedDiffs, setExpandedDiffs] = useState<Record<string, boolean>>({});

  if (totalItems === 0) return null;

  const totalAdded = fileChanges.reduce((sum, f) => sum + f.addedLines, 0);
  const totalRemoved = fileChanges.reduce((sum, f) => sum + f.removedLines, 0);

  const summaryParts: string[] = [];
  if (fileChanges.length > 0) summaryParts.push(`${fileChanges.length} 个文件`);
  const chartCount = interactiveSurfaces.filter((s) => s.kind === 'chart').length;
  const widgetCount = interactiveSurfaces.filter((s) => s.kind === 'widget').length;
  if (chartCount > 0) summaryParts.push(`${chartCount} 个图表`);
  if (widgetCount > 0) summaryParts.push(`${widgetCount} 个微件`);

  const HeaderIcon = fileChanges.length > 0 ? FileDiff : Layers;
  const heading = fileChanges.length > 0 ? '更改与产出概览' : '产出概览';

  return (
    <div className={`outputs-overview-card${collapsed ? ' is-collapsed' : ''}`}>
      <button
        type="button"
        className="outputs-overview-head"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((prev) => !prev)}
      >
        <div className="outputs-overview-head-left">
          <HeaderIcon size={13.5} strokeWidth={1.7} className="outputs-overview-ico" />
          <span className="outputs-overview-title">{heading}</span>
          <span className="outputs-overview-sub">· {summaryParts.join(' · ')}</span>
        </div>
        <div className="outputs-overview-head-right">
          {fileChanges.length > 0 && (totalAdded > 0 || totalRemoved > 0) && (
            <span className="outputs-diff-totals mono">
              <span className="diff-stat-add">+{totalAdded}</span>
              <span className="diff-stat-del">-{totalRemoved}</span>
            </span>
          )}
          <ChevronDown size={13} strokeWidth={1.6} className="outputs-overview-chevron" />
        </div>
      </button>

      <div className="outputs-overview-body-shell" aria-hidden={collapsed}>
        <div className="outputs-overview-body-inner">
          <div className="outputs-overview-list">
            {fileChanges.map((fc) => {
              const { dir, base } = splitPathParts(fc.path);
              const artifact = fc.artifactId ? artifacts[fc.artifactId] : undefined;
              const diffText = fc.diffPreview || artifact?.diff;
              const isDiffOpen = Boolean(expandedDiffs[fc.path]);
              const canOpenArtifact = Boolean(fc.artifactId && artifact);
              const StatusIcon = fc.changeType === 'created' ? FilePlus2 : FilePenLine;

              return (
                <div key={fc.path} className={`output-file-block${isDiffOpen ? ' is-diff-open' : ''}`}>
                  <div className="output-row">
                    <span className={`output-badge ${fc.changeType}`}>
                      <StatusIcon size={11} strokeWidth={1.8} />
                      <span>{fc.changeType === 'created' ? '新增' : '修改'}</span>
                    </span>

                    {canOpenArtifact ? (
                      <button
                        type="button"
                        className="output-file-link mono"
                        title={`在右侧分屏中打开 ${fc.path}`}
                        onClick={() => onOpenArtifact(fc.artifactId!)}
                      >
                        {dir && <span className="output-file-dir truncate">{dir}</span>}
                        <span className="output-file-base truncate">{base}</span>
                      </button>
                    ) : window.quietAgent?.readLocalFilePreview || canOpenWithSystem ? (
                      <button
                        type="button"
                        className="output-file-link mono"
                        title={`点击预览或使用系统方式打开 ${fc.path}`}
                        onClick={() => void openLocalFilePreview(fc.path)}
                      >
                        {dir && <span className="output-file-dir truncate">{dir}</span>}
                        <span className="output-file-base truncate">{base}</span>
                      </button>
                    ) : (
                      <span className="output-file-link static mono" title={fc.path}>
                        {dir && <span className="output-file-dir truncate">{dir}</span>}
                        <span className="output-file-base truncate">{base}</span>
                      </span>
                    )}

                    <div className="output-row-actions">
                      {fc.editCount > 1 && (
                        <span className="output-edit-count mono" title={`本轮共编辑 ${fc.editCount} 次`}>
                          ×{fc.editCount}
                        </span>
                      )}
                      {(fc.addedLines > 0 || fc.removedLines > 0) && (
                        <span className="output-line-stats mono">
                          <span className="diff-stat-add">+{fc.addedLines}</span>
                          <span className="diff-stat-del">-{fc.removedLines}</span>
                        </span>
                      )}
                      {diffText && (
                        <button
                          type="button"
                          className={`output-diff-btn${isDiffOpen ? ' active' : ''}`}
                          title={isDiffOpen ? '收起内联差异' : '展开内联差异'}
                          onClick={() =>
                            setExpandedDiffs((prev) => ({
                              ...prev,
                              [fc.path]: !prev[fc.path],
                            }))
                          }
                        >
                          <ChevronRight
                            size={11}
                            strokeWidth={1.8}
                            className={`output-diff-chev${isDiffOpen ? ' open' : ''}`}
                          />
                          <span>差异</span>
                        </button>
                      )}
                      {diffText && canOpenArtifact && (
                        <button
                          type="button"
                          className="output-split-btn"
                          title="在右侧分屏中对比差异"
                          onClick={() => onOpenArtifact(fc.artifactId!, { viewMode: 'diff' })}
                        >
                          <Columns2 size={11.5} strokeWidth={1.7} />
                        </button>
                      )}
                      {canOpenWithSystem && (
                        <button
                          type="button"
                          className="output-split-btn"
                          title="使用系统默认方式打开"
                          aria-label={`使用系统默认方式打开 ${base}`}
                          onClick={() => void openLocalFileWithSystem(fc.path)}
                        >
                          <ExternalLink size={11.5} strokeWidth={1.7} />
                        </button>
                      )}
                    </div>
                  </div>

                  {diffText && (
                    <div className={`output-diff-shell${isDiffOpen ? ' open' : ''}`} aria-hidden={!isDiffOpen}>
                      <div className="output-diff-inner">
                        <div className="output-inline-diff-wrap">
                          <UnifiedDiffView diff={diffText} />
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}

            {interactiveSurfaces.map((surface) => {
              const title =
                surface.kind === 'chart'
                  ? surface.chartSpec?.title || '交互图表'
                  : surface.widgetSpec?.title || '交互微件';
              const artifact = artifacts[surface.id];
              const KindIcon = surface.kind === 'chart' ? BarChart3 : SlidersHorizontal;
              const badgeLabel = surface.kind === 'chart' ? '图表' : '微件';

              return (
                <div key={surface.id} className="output-row">
                  <span className={`output-badge ${surface.kind}`}>
                    <KindIcon size={11} strokeWidth={1.8} />
                    <span>{badgeLabel}</span>
                  </span>
                  {artifact ? (
                    <button
                      type="button"
                      className="output-file-link"
                      title={`在右侧分屏中展开「${title}」`}
                      onClick={() => onOpenArtifact(surface.id)}
                    >
                      <span className="output-file-base truncate">{title}</span>
                    </button>
                  ) : (
                    <span className="output-file-link static">
                      <span className="output-file-base truncate">{title}</span>
                    </span>
                  )}
                  {artifact && (
                    <div className="output-row-actions">
                      <button
                        type="button"
                        className="output-split-btn"
                        title="在右侧分屏中查看"
                        onClick={() => onOpenArtifact(surface.id)}
                      >
                        <Columns2 size={11.5} strokeWidth={1.7} />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
});
