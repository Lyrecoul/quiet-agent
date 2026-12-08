import type { CSSProperties } from 'react';
import type { CanvasBackgroundSettings } from '@quiet-agent/core';

interface PaperBackgroundLayerProps {
  imageUrl: string | null;
  config: CanvasBackgroundSettings;
  /** Preview variant adjusts reading veil geometry for compact containers (e.g. Settings preview card). */
  variant?: 'canvas' | 'preview' | 'thumb';
}

export function PaperBackgroundLayer({
  imageUrl,
  config,
  variant = 'canvas',
}: PaperBackgroundLayerProps) {
  if (!imageUrl || (!config.enabled && variant !== 'thumb')) {
    return null;
  }

  const effectiveBlur = variant === 'thumb' ? Math.min(config.blurPx, 6) * 0.45 : config.blurPx;
  const effectiveOpacity = variant === 'thumb' ? Math.min(0.88, Math.max(0.45, config.opacity * 2.1)) : config.opacity;
  const edgeOverscan = effectiveBlur > 0 ? 1 + Math.min(0.16, effectiveBlur * 0.0065) : 1;

  const layerStyle = {
    '--paper-bg-opacity': String(effectiveOpacity),
    '--paper-bg-blur': `${effectiveBlur.toFixed(1)}px`,
    '--paper-bg-scale': edgeOverscan.toFixed(4),
  } as CSSProperties;

  const showReadingVeil = variant !== 'thumb' && config.readabilityScrim;

  return (
    <div
      className={`paper-bg-layer paper-bg-${variant}`}
      style={layerStyle}
      aria-hidden="true"
    >
      <div className="paper-bg-stage" data-filter={config.filterMode}>
        <img
          className="paper-bg-image"
          src={imageUrl}
          alt=""
          draggable={false}
          decoding="async"
        />
        {config.filterMode !== 'none' && <div className="paper-bg-tint" />}
        {config.filterMode === 'duotone' && <div className="paper-bg-duotone-hi" />}
      </div>
      {showReadingVeil && <div className="paper-bg-reading-veil" />}
    </div>
  );
}
