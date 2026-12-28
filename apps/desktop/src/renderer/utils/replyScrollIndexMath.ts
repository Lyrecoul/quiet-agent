export const TRACK_PAD = 6;
export const THUMB_MIN_H = 26;
export const PRIMARY_MIN_GAP_PX = 12;
export const SECONDARY_MIN_GAP_PX = 13;
export const TURN_SWITCH_HYSTERESIS_PX = 24;

export type MarkerKind = 'heading' | 'subheading' | 'point' | 'footnote';

export interface TurnVerticalBounds {
  id: string;
  turnTop: number;
  turnBottom: number;
  replyTop: number;
  replyBottom: number;
}

export interface ThumbGeometry {
  thumbY: number;
  thumbH: number;
  rawTop: number;
  rawBottom: number;
  visStart: number;
  visEnd: number;
}

export interface RawOutlineItem {
  id: string;
  label: string;
  level: number;
  kind: MarkerKind;
  offsetInReply: number;
}

export function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * Projects a document offset inside a reply (`[0, replyHeight]`) linearly onto
 * the rail track (`[trackPad, trackH - trackPad]`).
 */
export function offsetToTrackY(
  offsetInReply: number,
  replyHeight: number,
  trackH: number,
  trackPad = TRACK_PAD
): number {
  const safeReplyH = Math.max(1, replyHeight);
  const usable = Math.max(1, trackH - trackPad * 2);
  const norm = clamp(offsetInReply / safeReplyH, 0, 1);
  return trackPad + norm * usable;
}

/**
 * Computes thumb bounds directly from the visible content intersection
 * `[viewTop, viewBottom] ∩ [replyTop, replyBottom]`, with no artificial max-height cap.
 * Only enforces `minThumbH` for grabability on ultra-long replies.
 */
export function computeVisibleThumbGeometry(params: {
  scrollTop: number;
  clientHeight: number;
  replyTop: number;
  replyBottom: number;
  visibleTopOffset: number;
  visibleBottomOffset: number;
  trackH: number;
  trackPad?: number;
  minThumbH?: number;
}): ThumbGeometry {
  const {
    scrollTop,
    clientHeight,
    replyTop,
    replyBottom,
    visibleTopOffset,
    visibleBottomOffset,
    trackH,
    trackPad = TRACK_PAD,
    minThumbH = THUMB_MIN_H,
  } = params;

  const replyHeight = Math.max(1, replyBottom - replyTop);
  const viewTop = scrollTop + visibleTopOffset;
  const viewBottom = Math.max(viewTop + 1, scrollTop + clientHeight - visibleBottomOffset);
  const visStart = clamp(viewTop - replyTop, 0, replyHeight);
  const visEnd = clamp(viewBottom - replyTop, 0, replyHeight);

  const rawTop = offsetToTrackY(visStart, replyHeight, trackH, trackPad);
  const rawBottom = offsetToTrackY(visEnd, replyHeight, trackH, trackPad);
  const rawH = Math.max(0, rawBottom - rawTop);
  const usable = Math.max(1, trackH - trackPad * 2);
  const effectiveMinH = Math.min(minThumbH, usable);

  if (rawH >= effectiveMinH) {
    return {
      thumbY: rawTop,
      thumbH: rawH,
      rawTop,
      rawBottom,
      visStart,
      visEnd,
    };
  }

  const thumbH = effectiveMinH;
  const maxThumbY = Math.max(trackPad, trackH - trackPad - thumbH);
  const thumbY = clamp((rawTop + rawBottom) * 0.5 - thumbH * 0.5, trackPad, maxThumbY);
  return {
    thumbY,
    thumbH,
    rawTop,
    rawBottom,
    visStart,
    visEnd,
  };
}

/**
 * Only show the reply scroll index when the reply genuinely overflows the
 * readable viewport, preventing short replies from snapping 0%→100% on tiny scrolls.
 */
export function shouldShowReplyIndex(
  replyHeight: number,
  visibleH: number,
  markerCount: number
): boolean {
  const overflowPx = replyHeight - visibleH;
  if (overflowPx >= Math.max(140, visibleH * 0.25)) {
    return true;
  }
  return markerCount >= 2 && overflowPx >= Math.max(96, visibleH * 0.16);
}

/**
 * Selects the active turn based on visible vertical overlap with `[viewTop, viewBottom]`,
 * applying hysteresis so slight scrolling doesn't jitter or skip short turns.
 */
export function selectActiveTurnId(
  turns: readonly TurnVerticalBounds[],
  viewTop: number,
  viewBottom: number,
  currentActiveId: string | null,
  hysteresisPx = TURN_SWITCH_HYSTERESIS_PX
): string | null {
  if (turns.length === 0) return null;

  // Primary pass: reply body overlap
  let bestId: string | null = null;
  let bestOverlap = 0;
  let curOverlap = 0;
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    const overlap = Math.max(0, Math.min(t.replyBottom, viewBottom) - Math.max(t.replyTop, viewTop));
    if (t.id === currentActiveId) {
      curOverlap = overlap;
    }
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      bestId = t.id;
    }
  }
  if (bestOverlap > 0 && bestId !== null) {
    if (
      currentActiveId !== null &&
      curOverlap > 0 &&
      bestId !== currentActiveId &&
      bestOverlap <= curOverlap + hysteresisPx
    ) {
      return currentActiveId;
    }
    return bestId;
  }

  // Fallback pass: whole turn overlap
  bestId = null;
  bestOverlap = 0;
  curOverlap = 0;
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    const overlap = Math.max(0, Math.min(t.turnBottom, viewBottom) - Math.max(t.turnTop, viewTop));
    if (t.id === currentActiveId) {
      curOverlap = overlap;
    }
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      bestId = t.id;
    }
  }
  if (bestOverlap > 0 && bestId !== null) {
    if (
      currentActiveId !== null &&
      curOverlap > 0 &&
      bestId !== currentActiveId &&
      bestOverlap <= curOverlap + hysteresisPx
    ) {
      return currentActiveId;
    }
    return bestId;
  }

  // Final fallback: turn interval closest to viewport center
  const viewMid = (viewTop + viewBottom) * 0.5;
  let closestId = turns[0]!.id;
  let closestDist = Infinity;
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    const dist =
      viewMid < t.turnTop
        ? t.turnTop - viewMid
        : viewMid > t.turnBottom
          ? viewMid - t.turnBottom
          : 0;
    if (dist < closestDist) {
      closestDist = dist;
      closestId = t.id;
    }
  }
  return closestId;
}

/**
 * Assigns a two-tier hierarchy (`0` primary, `1` secondary) relative to the
 * heading levels actually present in the reply. Handles skipped levels (e.g. H2 → H4)
 * and a single H1 title followed by multiple H2/H3 sections.
 */
export function assignOutlineTiers<T extends RawOutlineItem>(
  rawMarkers: readonly T[]
): Array<T & { tier: 0 | 1 }> {
  const levelCounts = new Map<number, number>();
  for (let i = 0; i < rawMarkers.length; i++) {
    const m = rawMarkers[i]!;
    if (m.kind === 'footnote') continue;
    levelCounts.set(m.level, (levelCounts.get(m.level) ?? 0) + 1);
  }
  const distinctLevels = Array.from(levelCounts.keys()).sort((a, b) => a - b);

  const primaryLevels = new Set<number>();
  const secondaryLevels = new Set<number>();

  if (
    distinctLevels.length >= 2 &&
    distinctLevels[0] === 1 &&
    (levelCounts.get(1) ?? 0) === 1 &&
    (levelCounts.get(distinctLevels[1]!) ?? 0) >= 2
  ) {
    primaryLevels.add(1);
    primaryLevels.add(distinctLevels[1]!);
    if (distinctLevels.length >= 3) {
      secondaryLevels.add(distinctLevels[2]!);
    }
  } else if (distinctLevels.length >= 1) {
    primaryLevels.add(distinctLevels[0]!);
    if (distinctLevels.length >= 2) {
      secondaryLevels.add(distinctLevels[1]!);
    }
  }

  const out: Array<T & { tier: 0 | 1 }> = [];
  for (let i = 0; i < rawMarkers.length; i++) {
    const m = rawMarkers[i]!;
    if (m.kind === 'footnote') {
      out.push({ ...m, tier: 1 });
    } else if (primaryLevels.has(m.level)) {
      out.push({ ...m, tier: 0 });
    } else if (secondaryLevels.has(m.level)) {
      out.push({ ...m, tier: 1 });
    }
  }
  return out;
}

/**
 * Separates sorted vertical positions by at least `minGap` within `[minY, maxY]`
 * using Pool-Adjacent-Violators isotonic regression, leaving non-colliding
 * positions untouched and spreading colliding clusters with minimum displacement.
 */
export function separateWithMinGap(
  ys: readonly number[],
  minGap: number,
  minY: number,
  maxY: number
): number[] {
  const n = ys.length;
  if (n === 0) return [];
  if (n === 1) return [clamp(ys[0]!, minY, maxY)];

  const span = Math.max(0, maxY - minY);
  const gap = Math.min(minGap, span / (n - 1));

  // Isotonic regression (PAVA) on z[i] = ys[i] - i * gap
  const blocks: Array<{ start: number; end: number; sum: number; count: number }> = [];
  for (let i = 0; i < n; i++) {
    const z = ys[i]! - i * gap;
    blocks.push({ start: i, end: i, sum: z, count: 1 });
    while (blocks.length >= 2) {
      const top = blocks[blocks.length - 1]!;
      const prev = blocks[blocks.length - 2]!;
      if (prev.sum / prev.count > top.sum / top.count) {
        prev.end = top.end;
        prev.sum += top.sum;
        prev.count += top.count;
        blocks.pop();
      } else {
        break;
      }
    }
  }

  const out = new Array<number>(n);
  for (let b = 0; b < blocks.length; b++) {
    const blk = blocks[b]!;
    const avg = blk.sum / blk.count;
    for (let i = blk.start; i <= blk.end; i++) {
      out[i] = avg + i * gap;
    }
  }

  // Clamp and enforce bounds + gap via forward/backward sweeps
  for (let i = 0; i < n; i++) {
    out[i] = clamp(out[i]!, minY, maxY);
  }
  if (out[0]! < minY) out[0] = minY;
  for (let i = 1; i < n; i++) {
    if (out[i]! < out[i - 1]! + gap) {
      out[i] = out[i - 1]! + gap;
    }
  }
  if (out[n - 1]! > maxY) {
    out[n - 1] = maxY;
    for (let i = n - 2; i >= 0; i--) {
      if (out[i]! > out[i + 1]! - gap) {
        out[i] = out[i + 1]! - gap;
      }
    }
  }
  for (let i = 0; i < n; i++) {
    out[i] = clamp(out[i]!, minY, maxY);
  }

  return out;
}

/**
 * Lays out outline markers proportionally along the track without dropping
 * primary headings (except extreme overflow beyond rail physical capacity).
 */
export function layoutOutlineMarkers<T extends RawOutlineItem>(
  rawMarkers: readonly T[],
  replyHeight: number,
  trackH: number,
  trackPad = TRACK_PAD
): Array<T & { tier: 0 | 1; trueY: number; y: number; orderLabel: string }> {
  const usable = Math.max(1, trackH - trackPad * 2);
  const minY = trackPad;
  const maxY = Math.max(minY, trackH - trackPad);

  const tiered = assignOutlineTiers(rawMarkers).map((m) => ({
    ...m,
    trueY: offsetToTrackY(m.offsetInReply, replyHeight, trackH, trackPad),
  }));

  const primaries = tiered.filter((m) => m.tier === 0);
  const secondaries = tiered.filter((m) => m.tier === 1);

  // Pass 1: preserve ALL primary headings whenever physically feasible
  const maxPrimaries = Math.max(2, Math.floor(usable / PRIMARY_MIN_GAP_PX) + 1);
  let keptPrimaries = primaries;
  if (primaries.length > maxPrimaries) {
    keptPrimaries = [];
    for (let i = 0; i < maxPrimaries; i++) {
      const idx = Math.round((i * (primaries.length - 1)) / (maxPrimaries - 1));
      keptPrimaries.push(primaries[idx]!);
    }
  }

  const separatedYs = separateWithMinGap(
    keptPrimaries.map((m) => m.trueY),
    PRIMARY_MIN_GAP_PX,
    minY,
    maxY
  );

  type PlacedItem = T & { tier: 0 | 1; trueY: number; y: number };
  const placed: PlacedItem[] = keptPrimaries.map((m, i) => ({
    ...m,
    y: separatedYs[i]!,
  }));

  // Pass 2: place secondary & footnote markers only where generous room exists
  for (let i = 0; i < secondaries.length; i++) {
    const cand = secondaries[i]!;
    const y = clamp(cand.trueY, minY, maxY);
    const tooClose = placed.some((p) => Math.abs(y - p.y) < SECONDARY_MIN_GAP_PX);
    if (!tooClose) {
      placed.push({ ...cand, y });
    }
  }

  placed.sort((a, b) => a.offsetInReply - b.offsetInReply || a.y - b.y);

  // Assign sequential outline numbers (1, 2, 2.1, 注)
  let majorCount = 0;
  let minorCount = 0;
  return placed.map((m) => {
    if (m.kind === 'footnote') {
      return { ...m, orderLabel: '注' };
    }
    if (m.tier === 0) {
      majorCount += 1;
      minorCount = 0;
      return { ...m, orderLabel: String(majorCount) };
    }
    minorCount += 1;
    return {
      ...m,
      orderLabel: majorCount > 0 ? `${majorCount}.${minorCount}` : String(minorCount),
    };
  });
}

/**
 * Computes target `scrollTop` during thumb dragging or track clicking.
 * - `'thumb'`: relative pointer delta from `dragStartScrollTop` with zero jump on grab;
 *   scales travel up when `rawFullThumbH < minThumbH` so the thumb still reaches `maxScrollTop`.
 * - `'track'`: centers the viewport around the clicked proportional reply offset.
 */
export function computeDragScrollTop(params: {
  mode: 'thumb' | 'track';
  localY: number;
  dragStartPointerY: number;
  dragStartScrollTop: number;
  replyTop: number;
  replyHeight: number;
  visibleTopOffset: number;
  visibleH: number;
  minScrollTop: number;
  maxScrollTop: number;
  trackH: number;
  trackPad?: number;
  minThumbH?: number;
}): number {
  const {
    mode,
    localY,
    dragStartPointerY,
    dragStartScrollTop,
    replyTop,
    replyHeight,
    visibleTopOffset,
    visibleH,
    minScrollTop,
    maxScrollTop,
    trackH,
    trackPad = TRACK_PAD,
    minThumbH = THUMB_MIN_H,
  } = params;

  const safeReplyH = Math.max(1, replyHeight);
  const usableTrackH = Math.max(1, trackH - trackPad * 2);

  if (mode === 'thumb') {
    const rawFullThumbH = (Math.min(visibleH, safeReplyH) / safeReplyH) * usableTrackH;
    const effectiveMinH = Math.min(minThumbH, usableTrackH);
    let docPerPx: number;
    if (rawFullThumbH < effectiveMinH) {
      const scrollableDoc = Math.max(1, maxScrollTop - minScrollTop);
      const effectiveTravel = Math.max(1, usableTrackH - effectiveMinH);
      docPerPx = Math.max(safeReplyH / usableTrackH, scrollableDoc / effectiveTravel);
    } else {
      docPerPx = safeReplyH / usableTrackH;
    }
    const rawScrollTop = dragStartScrollTop + (localY - dragStartPointerY) * docPerPx;
    const lo = Math.min(dragStartScrollTop, minScrollTop);
    const hi = Math.max(dragStartScrollTop, maxScrollTop);
    return clamp(rawScrollTop, lo, hi);
  }

  // 'track' mode: center viewport on the proportional document offset under pointer
  const norm = clamp((localY - trackPad) / usableTrackH, 0, 1);
  const centerDocY = replyTop + norm * safeReplyH;
  const targetScrollTop = centerDocY - visibleH * 0.5 - visibleTopOffset;
  return clamp(targetScrollTop, minScrollTop, maxScrollTop);
}
