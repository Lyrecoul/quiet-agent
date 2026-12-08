import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CANVAS_BACKGROUND_SETTINGS,
  normalizeCanvasBackgroundSettings,
} from './domain.js';

describe('normalizeCanvasBackgroundSettings', () => {
  it('returns safe defaults when input is missing', () => {
    expect(normalizeCanvasBackgroundSettings(undefined)).toEqual(
      DEFAULT_CANVAS_BACKGROUND_SETTINGS
    );
    expect(normalizeCanvasBackgroundSettings(null)).toEqual(
      DEFAULT_CANVAS_BACKGROUND_SETTINGS
    );
  });

  it('clamps opacity and blurPx within readability-safe bounds', () => {
    const high = normalizeCanvasBackgroundSettings({
      enabled: true,
      imageFileName: 'canvas-bg-1.png',
      opacity: 0.98,
      blurPx: 80,
    });
    expect(high.opacity).toBe(0.6);
    expect(high.blurPx).toBe(24);
    expect(high.enabled).toBe(true);

    const low = normalizeCanvasBackgroundSettings({
      enabled: true,
      imageFileName: 'canvas-bg-1.png',
      opacity: -0.2,
      blurPx: -5,
    });
    expect(low.opacity).toBe(0.05);
    expect(low.blurPx).toBe(0);
  });

  it('rejects unsafe path traversal filenames and disables background when filename is invalid', () => {
    const traversal = normalizeCanvasBackgroundSettings({
      enabled: true,
      imageFileName: '../secrets.enc.json',
      imageLabel: 'bad.png',
    });
    expect(traversal.imageFileName).toBeNull();
    expect(traversal.imageLabel).toBeNull();
    expect(traversal.enabled).toBe(false);

    const slash = normalizeCanvasBackgroundSettings({
      enabled: true,
      imageFileName: 'sub/photo.jpg',
    });
    expect(slash.imageFileName).toBeNull();
    expect(slash.enabled).toBe(false);
  });

  it('falls back to default filterMode for unknown filter values and preserves valid ones', () => {
    const fallback = normalizeCanvasBackgroundSettings({
      filterMode: 'rainbow' as never,
    });
    expect(fallback.filterMode).toBe('harmony');

    const duotone = normalizeCanvasBackgroundSettings({
      enabled: true,
      imageFileName: 'canvas-bg-2.webp',
      imageLabel: 'mountains.webp',
      filterMode: 'duotone',
      readabilityScrim: false,
    });
    expect(duotone.filterMode).toBe('duotone');
    expect(duotone.imageLabel).toBe('mountains.webp');
    expect(duotone.readabilityScrim).toBe(false);
  });
});
