export interface AimPoint {
  x: number;
  y: number;
}

export interface AimRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface SafeCorridorOptions {
  /** Extra vertical forgiveness above/below the target panel edges (px). */
  bufferY?: number;
  /** Horizontal slack behind origin.x to absorb micro-jitter (px). */
  graceX?: number;
  /** Vertical slack around origin.y to absorb 1px pointer quantization (px). */
  graceY?: number;
  /** Invisible hover bridge extending left from targetRect.left (px). */
  bridgeX?: number;
}

/**
 * Duration (ms) a pointer must dwell on another row without progressing toward
 * the side panel before switching the active submenu target.
 */
export const SUBMENU_AIM_DWELL_MS = 180;

/**
 * Minimum rightward progress (px) before advancing the safe corridor apex
 * closer to the side panel so mid-flight direction changes escape immediately.
 */
export const SUBMENU_AIM_ADVANCE_PX = 16;

/**
 * Maximum idle duration (ms) a corridor anchor remains valid without rightward
 * movement, ensuring stale origins never block later deliberate hovers.
 */
export const SUBMENU_AIM_IDLE_EXPIRE_MS = 450;

/**
 * Resolves the resting bounding box of the right-side companion panel.
 * Clamps `left` against `popoverRect.right + gap` so the panel's leftward
 * entrance transform (`glideRightIn`) does not shrink the safe corridor.
 */
export function resolveSidePanelRect(
  sideRect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'> | null,
  popoverRect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'> | null,
  gap = 6,
  fallbackWidth = 224,
  fallbackHeight = 248
): AimRect | null {
  if (sideRect && sideRect.width > 0 && sideRect.height > 0) {
    const restingLeft =
      popoverRect && popoverRect.width > 0
        ? Math.max(sideRect.left, popoverRect.right + gap)
        : sideRect.left;
    return {
      left: restingLeft,
      right: Math.max(sideRect.right, restingLeft + sideRect.width),
      top: sideRect.top,
      bottom: sideRect.bottom,
    };
  }
  if (popoverRect && popoverRect.width > 0 && popoverRect.height > 0) {
    const left = popoverRect.right + gap;
    return {
      left,
      right: left + fallbackWidth,
      top: popoverRect.bottom - fallbackHeight,
      bottom: popoverRect.bottom,
    };
  }
  return null;
}

/**
 * Returns true when `point` lies inside the safe triangle/trapezoid corridor
 * fanning from `origin` to the right-side `targetRect`.
 *
 * Geometry guarantees:
 * - Any straight trajectory from `origin` to any point on the left edge of
 *   `targetRect` (expanded vertically by `bufferY`) stays strictly inside.
 * - Pure vertical movement (`point.x <= origin.x` with `|dy| > graceY`) or
 *   leftward retreat (`point.x < origin.x - graceX`) escapes immediately.
 */
export function isPointInSafeCorridor(
  point: AimPoint,
  origin: AimPoint,
  targetRect: AimRect,
  options: SafeCorridorOptions = {}
): boolean {
  const {
    bufferY = 10,
    graceX = 4,
    graceY = 6,
    bridgeX = 8,
  } = options;

  const targetTop = targetRect.top - bufferY;
  const targetBottom = targetRect.bottom + bufferY;

  // Already inside the target panel or its hover bridge
  if (
    point.x >= targetRect.left - bridgeX &&
    point.x <= targetRect.right &&
    point.y >= targetTop &&
    point.y <= targetBottom
  ) {
    return true;
  }

  // Only applies when origin is to the left of the target panel
  const spanX = targetRect.left - origin.x;
  if (spanX <= 0) {
    return false;
  }

  // Moving left away from the target panel exits immediately
  if (point.x < origin.x - graceX) {
    return false;
  }

  // Past the panel's right edge
  if (point.x > targetRect.right) {
    return false;
  }

  // Clamp progress t in [0, 1] so moving vertically at x <= origin.x only gets ±graceY
  const t = Math.max(0, Math.min(1, (point.x - origin.x) / spanX));
  const minY = (origin.y - graceY) + t * (targetTop - (origin.y - graceY));
  const maxY = (origin.y + graceY) + t * (targetBottom - (origin.y + graceY));

  return point.y >= minY && point.y <= maxY;
}
