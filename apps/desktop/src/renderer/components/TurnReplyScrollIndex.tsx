import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';
import type { ChatTurn } from '../data/seedData';
import {
  THUMB_MIN_H,
  TRACK_PAD,
  clamp,
  computeDragScrollTop,
  computeVisibleThumbGeometry,
  layoutOutlineMarkers,
  selectActiveTurnId,
  shouldShowReplyIndex,
  type MarkerKind,
  type TurnVerticalBounds,
} from '../utils/replyScrollIndexMath';

interface TurnReplyScrollIndexProps {
  turns: readonly ChatTurn[];
  scrollContainerRef: RefObject<HTMLDivElement | null>;
}

interface RgbColor {
  r: number;
  g: number;
  b: number;
}

interface ThemePalette {
  accent: RgbColor;
  muted: RgbColor;
  secondary: RgbColor;
}

interface HeadingMarker {
  id: string;
  label: string;
  level: number;
  tier: 0 | 1;
  orderLabel: string;
  kind: MarkerKind;
  el: HTMLElement;
  offsetInReply: number;
  scrollTarget: number;
  y: number;
}

interface RenderedMarker {
  id: string;
  label: string;
  level: number;
  tier: 0 | 1;
  kind: MarkerKind;
  y: number;
  targetY: number;
  alpha: number;
  targetAlpha: number;
  hover: number;
}

interface TrackSnapshot {
  visible: boolean;
  trackW: number;
  trackH: number;
  rootLeft: number;
  rootTop: number;
  rootBottom: number;
  minScrollTop: number;
  maxScrollTop: number;
  scrollSpan: number;
  replyTop: number;
  replyBottom: number;
  replyHeight: number;
  visibleTopOffset: number;
  visibleBottomOffset: number;
  visibleH: number;
  jumpTopOffset: number;
  targetThumbY: number;
  targetThumbH: number;
  markers: HeadingMarker[];
  activeTurnId: string | null;
}

interface HoveredCardState {
  id: string;
  label: string;
  orderLabel: string;
  isPrimary: boolean;
  y: number;
  enterDir: 1 | -1;
}

const HOTZONE_WIDTH = 28;
const CANVAS_WIDTH = 24;
const CENTER_X = 9.5;
const THUMB_W_REST = 4;
const THUMB_W_HOVER = 7.5;
const MARKER_HIT_RADIUS = 13;
const IDLE_HIDE_DELAY_MS = 2600;
const CLICK_MAX_MS = 300;
const CLICK_MAX_MOVE_PX = 5;

const CONTENT_START_SELECTOR =
  '.agent-prose, .trace-group, .approval-stack, .question-stack, .interactive-card';

const LEADING_NUMBER_RE =
  /^(?:[一二三四五六七八九十]+、|（[一二三四五六七八九十]+）|\([一二三四五六七八九十]+\)|\d+[.、）)]|第[一二三四五六七八九十\d]+[章节部分步点])/;

function lerp(cur: number, target: number, alpha: number): number {
  return cur + (target - cur) * alpha;
}

function mixRgb(a: RgbColor, b: RgbColor, t: number): RgbColor {
  return {
    r: Math.round(a.r + (b.r - a.r) * t),
    g: Math.round(a.g + (b.g - a.g) * t),
    b: Math.round(a.b + (b.b - a.b) * t),
  };
}

function rgba(c: RgbColor, alpha: number): string {
  return `rgba(${c.r}, ${c.g}, ${c.b}, ${clamp(alpha, 0, 1).toFixed(3)})`;
}

function parseColorValue(raw: string, fallback: RgbColor): RgbColor {
  const s = raw.trim();
  if (!s) return fallback;
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (hex.length === 3) {
      const r = parseInt(hex[0]! + hex[0]!, 16);
      const g = parseInt(hex[1]! + hex[1]!, 16);
      const b = parseInt(hex[2]! + hex[2]!, 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        return { r, g, b };
      }
    } else if (hex.length >= 6) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        return { r, g, b };
      }
    }
  }
  const m = s.match(/rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)/i);
  if (m) {
    return {
      r: Math.round(Number(m[1])),
      g: Math.round(Number(m[2])),
      b: Math.round(Number(m[3])),
    };
  }
  return fallback;
}

function readThemePalette(): ThemePalette {
  const cs = window.getComputedStyle(document.documentElement);
  return {
    accent: parseColorValue(cs.getPropertyValue('--accent'), { r: 37, g: 88, b: 110 }),
    muted: parseColorValue(cs.getPropertyValue('--text-muted'), { r: 134, g: 142, b: 150 }),
    secondary: parseColorValue(cs.getPropertyValue('--text-secondary'), { r: 83, g: 91, b: 98 }),
  };
}

function readTopbarHeight(): number {
  const raw = window.getComputedStyle(document.documentElement).getPropertyValue('--topbar-height');
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 44;
}

function measureStickyHeaderBottom(turnEl: HTMLElement | null): number | null {
  if (!turnEl || !document.body.classList.contains('sticky-prompt-mode')) {
    return null;
  }
  const stickyUserRow = turnEl.querySelector<HTMLElement>('.user-row');
  if (!stickyUserRow) {
    return null;
  }
  const topbarH = readTopbarHeight();
  const stickyTopCss = parseFloat(window.getComputedStyle(stickyUserRow).top);
  const stickyTop = Number.isFinite(stickyTopCss) ? stickyTopCss : topbarH + 4;
  const stickyHeight = stickyUserRow.getBoundingClientRect().height;
  return stickyTop + stickyHeight;
}

function computeVisibleTopOffset(turnEl: HTMLElement | null): number {
  const stickyBottom = measureStickyHeaderBottom(turnEl);
  if (stickyBottom !== null) {
    return Math.ceil(stickyBottom + 4);
  }
  return readTopbarHeight() + 14;
}

function computeJumpTopOffset(turnEl: HTMLElement): number {
  const stickyBottom = measureStickyHeaderBottom(turnEl);
  if (stickyBottom !== null) {
    // Clear sticky prompt top + full rendered height + 16px breathing margin
    return Math.ceil(stickyBottom + 16);
  }
  // No sticky-bubble compensation when sticky-prompt mode is off
  return readTopbarHeight() + 28;
}

function getComposerDockEl(): HTMLElement | null {
  return document.getElementById('composerIsland') ?? document.getElementById('composerDock');
}

function computeVisibleBottomOffset(scRect: DOMRect): number {
  const dockEl = getComposerDockEl();
  if (dockEl && !dockEl.closest('.centered-empty')) {
    const dockRect = dockEl.getBoundingClientRect();
    if (dockRect.height > 0 && dockRect.top < scRect.bottom) {
      return Math.ceil(Math.max(88, scRect.bottom - dockRect.top + 16));
    }
  }
  return 120;
}

function computeScrollBottomOffset(scRect: DOMRect): number {
  const dockEl = getComposerDockEl();
  if (dockEl && !dockEl.closest('.centered-empty')) {
    const dockRect = dockEl.getBoundingClientRect();
    if (dockRect.height > 0 && dockRect.top < scRect.bottom) {
      // Clear composer island + dock padding + progressive blur haze + .msg-actions
      // so dragging the left scroll index to the bottom leaves the last line unobstructed
      return Math.ceil(Math.max(120, scRect.bottom - dockRect.top + 64));
    }
  }
  return 184;
}

function measureTurnReplySpan(
  turnEl: HTMLElement,
  scContentOriginY: number
): { turnTop: number; turnBottom: number; replyTop: number; replyBottom: number } {
  const turnRect = turnEl.getBoundingClientRect();
  const turnTop = turnRect.top - scContentOriginY;
  const turnBottom = turnRect.bottom - scContentOriginY;

  const contentBlocks = turnEl.querySelectorAll<HTMLElement>(CONTENT_START_SELECTOR);
  let replyTop = turnTop;
  if (contentBlocks.length > 0) {
    replyTop = contentBlocks[0]!.getBoundingClientRect().top - scContentOriginY;
  } else {
    const userRow = turnEl.querySelector<HTMLElement>('.user-row');
    if (userRow) {
      replyTop = userRow.getBoundingClientRect().bottom - scContentOriginY + 10;
    }
  }

  const msgActions = turnEl.querySelector<HTMLElement>('.msg-actions');
  let replyBottom = replyTop;
  if (msgActions) {
    replyBottom = msgActions.getBoundingClientRect().top - scContentOriginY - 4;
  } else if (contentBlocks.length > 0) {
    let maxB = replyTop;
    for (const blk of contentBlocks) {
      const b = blk.getBoundingClientRect().bottom - scContentOriginY;
      if (b > maxB) maxB = b;
    }
    replyBottom = maxB;
  } else {
    replyBottom = turnBottom;
  }

  return {
    turnTop,
    turnBottom,
    replyTop,
    replyBottom: Math.max(replyTop, replyBottom),
  };
}

// Recreated on every Vite HMR module evaluation so the imperative scroll-index
// effect cleanly re-subscribes with fresh closures instead of retaining stale code.
const EFFECT_EPOCH = {};

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rr = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

function cleanHeadingLabel(el: HTMLElement): string {
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function detectStandaloneBoldSubheading(p: HTMLElement): string | null {
  if (p.closest('blockquote, li, .md-fn-body, td, th, .code-card')) return null;
  if (p.children.length !== 1) return null;
  const child = p.children[0]!;
  if (child.tagName !== 'STRONG' && child.tagName !== 'B') return null;

  const rawText = cleanHeadingLabel(p);
  if (rawText.length < 2 || rawText.length > 48) return null;

  const fullCompact = (p.textContent ?? '').replace(/\s+/g, '');
  const boldCompact = (child.textContent ?? '').replace(/\s+/g, '');
  if (!fullCompact || boldCompact.length / fullCompact.length < 0.9) return null;

  const stripped = rawText.replace(/[:：]\s*$/, '').trim();
  if (stripped.length < 2) return null;

  const endsWithSentencePunct = /[。.!！]$/.test(stripped);
  if (endsWithSentencePunct && !(stripped.length <= 24 && LEADING_NUMBER_RE.test(stripped))) {
    return null;
  }

  return stripped;
}

function findFirstMeaningfulChild(el: Element): Node | null {
  for (let i = 0; i < el.childNodes.length; i++) {
    const node = el.childNodes[i]!;
    if (node.nodeType === Node.TEXT_NODE) {
      if ((node.nodeValue ?? '').trim().length > 0) return node;
      continue;
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      return node;
    }
  }
  return null;
}

function detectLeadingBoldPoint(el: HTMLElement): string | null {
  if (el.closest('blockquote, .md-fn-body, td, th, .code-card')) return null;
  let first = findFirstMeaningfulChild(el);
  if (
    first &&
    first.nodeType === Node.ELEMENT_NODE &&
    (first as Element).tagName === 'P'
  ) {
    first = findFirstMeaningfulChild(first as Element);
  }
  if (!first || first.nodeType !== Node.ELEMENT_NODE) return null;
  const tag = (first as Element).tagName;
  if (tag !== 'STRONG' && tag !== 'B') return null;

  const label = ((first as Element).textContent ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[:：。.]+$/, '')
    .trim();
  if (label.length < 2 || label.length > 36) return null;
  return label;
}

/**
 * Single-turn AI reply scroll-position & heading index inspired by roriri.one:
 * - Left-edge slim HiDPI canvas thumb pill + proportional heading/subheading dots
 *   (symmetric with right-side ConversationQuickNav).
 * - Signature `destination-out` circular halo cutout where dots overlap the thumb pill.
 * - Extracts H1–H6, standalone bold subheadings, fallback bold lead-ins (when headings are sparse),
 *   and footnotes so replies without major headings still offer structured position markers.
 * - Smooth cross-dissolve & thumb morph across turn/conversation switches without tearing down observers.
 */
export const TurnReplyScrollIndex = memo(function TurnReplyScrollIndex({
  turns,
  scrollContainerRef,
}: TurnReplyScrollIndexProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const hitzoneRef = useRef<HTMLDivElement | null>(null);
  const triggerMeasureRef = useRef<(() => void) | null>(null);

  const [hoveredCard, setHoveredCard] = useState<HoveredCardState | null>(null);

  const paletteRef = useRef<ThemePalette>({
    accent: { r: 37, g: 88, b: 110 },
    muted: { r: 134, g: 142, b: 150 },
    secondary: { r: 83, g: 91, b: 98 },
  });

  const snapRef = useRef<TrackSnapshot>({
    visible: false,
    trackW: CANVAS_WIDTH,
    trackH: 0,
    rootLeft: 0,
    rootTop: 0,
    rootBottom: 0,
    minScrollTop: 0,
    maxScrollTop: 0,
    scrollSpan: 1,
    replyTop: 0,
    replyBottom: 0,
    replyHeight: 1,
    visibleTopOffset: 58,
    visibleBottomOffset: 120,
    visibleH: 120,
    jumpTopOffset: 72,
    targetThumbY: TRACK_PAD,
    targetThumbH: THUMB_MIN_H,
    markers: [],
    activeTurnId: null,
  });

  const animRef = useRef({
    visibleOpacity: 0,
    targetVisibleOpacity: 0,
    slideX: -3,
    targetSlideX: -3,
    hoverIntensity: 0,
    targetHoverIntensity: 0,
    thumbY: TRACK_PAD,
    thumbH: THUMB_MIN_H,
    thumbW: THUMB_W_REST,
    initializedThumb: false,
    renderedMarkers: new Map<string, RenderedMarker>(),
    hoveredMarkerId: null as string | null,
    dragging: false,
    dragTurnId: null as string | null,
    dragMode: 'thumb' as 'thumb' | 'track',
    pointerInHotzone: false,
    prevPointerY: 0,
    dragStartPointerY: 0,
    dragStartScrollTop: 0,
    pointerDownAt: 0,
    pointerDownY: 0,
    activePointerId: null as number | null,
    didDragMove: false,
  });

  useEffect(() => {
    const sc = scrollContainerRef.current;
    const root = rootRef.current;
    const canvas = canvasRef.current;
    const hitzone = hitzoneRef.current;
    if (!sc || !root || !canvas || !hitzone) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const prefersReduced =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

    let disposed = false;
    let rafId = 0;
    let measureRafId = 0;
    let idleTimer = 0;
    let lastWakeAt = 0;
    let lastDrawTime = 0;
    let scrollDirty = false;
    let inDrawFrame = false;
    let dpr = Math.max(1, window.devicePixelRatio || 1);
    let ro: ResizeObserver | null = null;
    let observedDockEl: HTMLElement | null = null;

    const layoutCache = {
      topbarH: readTopbarHeight(),
      hotzoneLeft: 0,
      scClientWidth: sc.clientWidth,
      scClientHeight: sc.clientHeight,
      scScrollHeight: sc.scrollHeight,
      activeTurnEl: null as HTMLElement | null,
      activeTurnId: null as string | null,
      turnBounds: [] as TurnVerticalBounds[],
      visibleTopOffset: readTopbarHeight() + 14,
      visibleBottomOffset: 120,
      valid: false,
    };

    paletteRef.current = readThemePalette();

    const clearIdleTimer = () => {
      if (idleTimer !== 0) {
        window.clearTimeout(idleTimer);
        idleTimer = 0;
      }
    };

    const scheduleIdleHide = (delayMs: number) => {
      idleTimer = window.setTimeout(() => {
        idleTimer = 0;
        const cur = animRef.current;
        if (cur.pointerInHotzone || cur.dragging) return;
        const elapsed = performance.now() - lastWakeAt;
        if (elapsed < IDLE_HIDE_DELAY_MS) {
          scheduleIdleHide(Math.max(16, IDLE_HIDE_DELAY_MS - elapsed));
          return;
        }
        cur.targetVisibleOpacity = 0;
        cur.targetSlideX = -3;
        ensureLoop();
      }, delayMs);
    };

    const wakeUp = (scheduleHide = true) => {
      const a = animRef.current;
      a.targetVisibleOpacity = 1;
      a.targetSlideX = 0;
      lastWakeAt = performance.now();
      if (scheduleHide && !a.pointerInHotzone && !a.dragging) {
        if (idleTimer === 0) {
          scheduleIdleHide(IDLE_HIDE_DELAY_MS);
        }
      } else if (!scheduleHide) {
        clearIdleTimer();
      }
      ensureLoop();
    };

    const syncCanvasBackingSize = (w: number, h: number) => {
      const nextDpr = Math.max(1, window.devicePixelRatio || 1);
      const pw = Math.max(1, Math.round(w * nextDpr));
      const ph = Math.max(1, Math.round(h * nextDpr));
      if (canvas.width !== pw || canvas.height !== ph || dpr !== nextDpr) {
        dpr = nextDpr;
        canvas.width = pw;
        canvas.height = ph;
      }
    };

    const setHoveredMarker = (next: HeadingMarker | null, pointerY: number) => {
      const a = animRef.current;
      const prevId = a.hoveredMarkerId;
      const nextId = next ? next.id : null;
      if (prevId === nextId) {
        if (next && Number.isFinite(pointerY)) {
          a.prevPointerY = pointerY;
        }
        return;
      }
      const dir: 1 | -1 = pointerY >= a.prevPointerY ? 1 : -1;
      a.prevPointerY = pointerY;
      a.hoveredMarkerId = nextId;
      if (next) {
        setHoveredCard({
          id: next.id,
          label: next.label,
          orderLabel: next.orderLabel,
          isPrimary: next.tier === 0,
          y: next.y,
          enterDir: dir,
        });
      } else {
        setHoveredCard(null);
      }
      ensureLoop();
    };

    const syncRenderedMarkers = (nextMarkers: HeadingMarker[]) => {
      const a = animRef.current;
      const activeIds = new Set<string>();
      const spawnHidden = a.visibleOpacity >= 0.05 && !prefersReduced;

      for (let i = 0; i < nextMarkers.length; i++) {
        const m = nextMarkers[i]!;
        activeIds.add(m.id);
        const existing = a.renderedMarkers.get(m.id);
        if (existing) {
          existing.label = m.label;
          existing.level = m.level;
          existing.tier = m.tier;
          existing.kind = m.kind;
          existing.targetY = m.y;
          existing.targetAlpha = 1;
        } else {
          a.renderedMarkers.set(m.id, {
            id: m.id,
            label: m.label,
            level: m.level,
            tier: m.tier,
            kind: m.kind,
            y: m.y,
            targetY: m.y,
            alpha: spawnHidden ? 0 : 1,
            targetAlpha: 1,
            hover: 0,
          });
        }
      }

      for (const [id, rm] of a.renderedMarkers) {
        if (!activeIds.has(id)) {
          rm.targetAlpha = 0;
        }
      }
    };

    const measureAndCompute = (wakeOnChange: boolean) => {
      if (disposed) return;

      const dockEl = getComposerDockEl();
      if (ro && dockEl !== observedDockEl) {
        if (observedDockEl) {
          ro.unobserve(observedDockEl);
        }
        observedDockEl = dockEl;
        if (observedDockEl) {
          ro.observe(observedDockEl);
        }
      }

      layoutCache.topbarH = readTopbarHeight();
      const rootRect = root.getBoundingClientRect();
      const ws = sc.parentElement;
      layoutCache.hotzoneLeft = ws ? ws.getBoundingClientRect().left : rootRect.left - 4;
      layoutCache.scClientWidth = sc.clientWidth;
      layoutCache.scClientHeight = sc.clientHeight;
      layoutCache.scScrollHeight = sc.scrollHeight;

      const trackH = Math.max(0, rootRect.height);
      const trackW = Math.max(CANVAS_WIDTH, rootRect.width || CANVAS_WIDTH);
      syncCanvasBackingSize(trackW, trackH);

      const scRect = sc.getBoundingClientRect();
      const scContentOriginY = scRect.top - sc.scrollTop;
      const visibleBottomOffset = computeVisibleBottomOffset(scRect);
      const scrollBottomOffset = computeScrollBottomOffset(scRect);

      const turnEls = sc.querySelectorAll<HTMLElement>('.turn[data-turn-id]:not(.turn-deferred)');
      const turnBounds: TurnVerticalBounds[] = [];
      const turnElById = new Map<string, HTMLElement>();
      const spanById = new Map<
        string,
        { turnTop: number; turnBottom: number; replyTop: number; replyBottom: number }
      >();

      for (let i = 0; i < turnEls.length; i++) {
        const el = turnEls[i]!;
        const id = el.dataset.turnId ?? `turn_${i}`;
        const span = measureTurnReplySpan(el, scContentOriginY);
        turnBounds.push({
          id,
          turnTop: span.turnTop,
          turnBottom: span.turnBottom,
          replyTop: span.replyTop,
          replyBottom: span.replyBottom,
        });
        turnElById.set(id, el);
        spanById.set(id, span);
      }

      const prevActiveTurnId = snapRef.current.activeTurnId;
      const prevTurnEl = prevActiveTurnId ? turnElById.get(prevActiveTurnId) ?? null : null;
      const selectionTopOffset = computeVisibleTopOffset(prevTurnEl);
      const selectionViewTop = sc.scrollTop + selectionTopOffset;
      const selectionViewBottom = Math.max(
        selectionViewTop + 1,
        sc.scrollTop + sc.clientHeight - visibleBottomOffset
      );

      let activeTurnId: string | null = null;
      if (animRef.current.dragging && animRef.current.dragTurnId) {
        activeTurnId = turnElById.has(animRef.current.dragTurnId)
          ? animRef.current.dragTurnId
          : null;
      }
      if (activeTurnId === null) {
        activeTurnId = selectActiveTurnId(
          turnBounds,
          selectionViewTop,
          selectionViewBottom,
          prevActiveTurnId
        );
      }

      const turnEl = activeTurnId ? turnElById.get(activeTurnId) ?? null : null;
      const activeSpan = activeTurnId ? spanById.get(activeTurnId) ?? null : null;
      const visibleTopOffset = computeVisibleTopOffset(turnEl);

      layoutCache.turnBounds = turnBounds;
      layoutCache.activeTurnEl = turnEl;
      layoutCache.activeTurnId = activeTurnId;
      layoutCache.visibleTopOffset = visibleTopOffset;
      layoutCache.visibleBottomOffset = visibleBottomOffset;
      layoutCache.valid = Boolean(turnEl);

      if (!turnEl || !activeSpan || !activeTurnId || sc.clientWidth < 600 || trackH < 64) {
        snapRef.current = {
          ...snapRef.current,
          visible: false,
          trackW,
          trackH,
          rootLeft: rootRect.left,
          rootTop: rootRect.top,
          rootBottom: rootRect.bottom,
          markers: [],
          activeTurnId: null,
        };
        syncRenderedMarkers([]);
        setHoveredMarker(null, animRef.current.prevPointerY);
        ensureLoop();
        return;
      }

      const { replyTop, replyBottom } = activeSpan;
      const replyHeight = Math.max(0, replyBottom - replyTop);
      const jumpTopOffset = computeJumpTopOffset(turnEl);
      const visibleH = Math.max(120, sc.clientHeight - visibleTopOffset - visibleBottomOffset);
      const turnId = activeTurnId;

      type RawMarker = {
        id: string;
        label: string;
        level: number;
        kind: MarkerKind;
        el: HTMLElement;
        offsetInReply: number;
      };
      const rawMarkers: RawMarker[] = [];
      const usedElements = new Set<HTMLElement>();

      // 1. All visible Markdown headings H1–H6 (skip footnote headings & hidden nodes)
      const headingEls = turnEl.querySelectorAll<HTMLElement>(
        '.agent-prose h1, .agent-prose h2, .agent-prose h3, .agent-prose h4, .agent-prose h5, .agent-prose h6'
      );
      for (let i = 0; i < headingEls.length; i++) {
        const el = headingEls[i]!;
        if (el.closest('.md-footnotes')) continue;
        if (el.getClientRects().length === 0) continue;
        const label = cleanHeadingLabel(el);
        if (!label) continue;
        const level = clamp(Number(el.tagName.slice(1)) || 3, 1, 6);
        const topInScroll = el.getBoundingClientRect().top - scContentOriginY;
        usedElements.add(el);
        rawMarkers.push({
          id: `${turnId}_h_${i}_${level}`,
          label,
          level,
          kind: 'heading',
          el,
          offsetInReply: clamp(topInScroll - replyTop, 0, replyHeight),
        });
      }

      // 2. Standalone bold subheadings (`<p><strong>...</strong></p>`) only when real headings are sparse (< 2)
      if (rawMarkers.length < 2) {
        const proseParagraphs = turnEl.querySelectorAll<HTMLElement>('.agent-prose p');
        for (let i = 0; i < proseParagraphs.length; i++) {
          const p = proseParagraphs[i]!;
          if (p.getClientRects().length === 0) continue;
          const subLabel = detectStandaloneBoldSubheading(p);
          if (!subLabel) continue;
          const topInScroll = p.getBoundingClientRect().top - scContentOriginY;
          usedElements.add(p);
          rawMarkers.push({
            id: `${turnId}_sub_${i}`,
            label: subLabel,
            level: 4,
            kind: 'subheading',
            el: p,
            offsetInReply: clamp(topInScroll - replyTop, 0, replyHeight),
          });
        }
      }

      // 3. Fallback bold lead-ins when headings + standalone subheadings are sparse (< 2)
      if (rawMarkers.length < 2 && replyHeight >= visibleH * 0.65) {
        const candidates = turnEl.querySelectorAll<HTMLElement>(
          '.agent-prose > ol > li, .agent-prose > ul > li, .agent-prose > p'
        );
        for (let i = 0; i < candidates.length; i++) {
          const el = candidates[i]!;
          if (usedElements.has(el) || el.getClientRects().length === 0) continue;
          const ptLabel = detectLeadingBoldPoint(el);
          if (!ptLabel) continue;
          const topInScroll = el.getBoundingClientRect().top - scContentOriginY;
          usedElements.add(el);
          rawMarkers.push({
            id: `${turnId}_pt_${i}`,
            label: ptLabel,
            level: 5,
            kind: 'point',
            el,
            offsetInReply: clamp(topInScroll - replyTop, 0, replyHeight),
          });
        }
      }

      // 4. Footnotes section marker
      const footnotesEl = turnEl.querySelector<HTMLElement>('.md-footnotes');
      if (footnotesEl && footnotesEl.getClientRects().length > 0) {
        const topInScroll = footnotesEl.getBoundingClientRect().top - scContentOriginY;
        rawMarkers.push({
          id: `${turnId}_fn`,
          label: '注释',
          level: 6,
          kind: 'footnote',
          el: footnotesEl,
          offsetInReply: clamp(topInScroll - replyTop, 0, replyHeight),
        });
      }

      rawMarkers.sort((a, b) => a.offsetInReply - b.offsetInReply);

      const shouldShow = shouldShowReplyIndex(replyHeight, visibleH, rawMarkers.length);

      if (!shouldShow) {
        snapRef.current = {
          ...snapRef.current,
          visible: false,
          trackW,
          trackH,
          rootLeft: rootRect.left,
          rootTop: rootRect.top,
          rootBottom: rootRect.bottom,
          markers: [],
          activeTurnId: turnId,
        };
        syncRenderedMarkers([]);
        setHoveredMarker(null, animRef.current.prevPointerY);
        ensureLoop();
        return;
      }

      const maxContainerScroll = Math.max(0, sc.scrollHeight - sc.clientHeight);
      const minScrollTop = clamp(replyTop - visibleTopOffset, 0, maxContainerScroll);
      const maxScrollTop = clamp(
        Math.max(minScrollTop, replyBottom - sc.clientHeight + scrollBottomOffset),
        minScrollTop,
        maxContainerScroll
      );
      const scrollSpan = Math.max(1, maxScrollTop - minScrollTop);

      const { thumbY, thumbH } = computeVisibleThumbGeometry({
        scrollTop: sc.scrollTop,
        clientHeight: sc.clientHeight,
        replyTop,
        replyBottom,
        visibleTopOffset,
        visibleBottomOffset,
        trackH,
      });

      const laidOut = layoutOutlineMarkers(rawMarkers, replyHeight, trackH);
      const thinned: HeadingMarker[] = laidOut.map((m) => ({
        ...m,
        scrollTarget: clamp(replyTop + m.offsetInReply - jumpTopOffset, 0, maxContainerScroll),
      }));

      const prevTurnId = snapRef.current.activeTurnId;
      snapRef.current = {
        visible: true,
        trackW,
        trackH,
        rootLeft: rootRect.left,
        rootTop: rootRect.top,
        rootBottom: rootRect.bottom,
        minScrollTop,
        maxScrollTop,
        scrollSpan,
        replyTop,
        replyBottom,
        replyHeight,
        visibleTopOffset,
        visibleBottomOffset,
        visibleH,
        jumpTopOffset,
        targetThumbY: thumbY,
        targetThumbH: thumbH,
        markers: thinned,
        activeTurnId: turnId,
      };

      const a = animRef.current;
      // Only snap thumb when emerging from hidden; when switching turns while visible, morph smoothly!
      if (!a.initializedThumb || a.visibleOpacity < 0.05) {
        a.thumbY = thumbY;
        a.thumbH = thumbH;
        a.initializedThumb = true;
      }

      syncRenderedMarkers(thinned);

      if (a.hoveredMarkerId) {
        const still = thinned.find((m) => m.id === a.hoveredMarkerId) ?? null;
        if (!still) {
          setHoveredMarker(null, a.prevPointerY);
        } else {
          setHoveredCard((prev) =>
            prev && prev.id === still.id && (Math.abs(prev.y - still.y) > 0.5 || prev.orderLabel !== still.orderLabel)
              ? { ...prev, y: still.y, label: still.label, orderLabel: still.orderLabel, isPrimary: still.tier === 0 }
              : prev
          );
        }
      }

      if (wakeOnChange || (prevTurnId !== null && prevTurnId !== turnId)) {
        wakeUp(true);
      } else {
        ensureLoop();
      }
    };

    const syncThumbFromScroll = () => {
      if (disposed) return;
      if (
        !layoutCache.valid ||
        !layoutCache.activeTurnEl?.isConnected ||
        sc.scrollHeight !== layoutCache.scScrollHeight ||
        sc.clientHeight !== layoutCache.scClientHeight ||
        sc.clientWidth !== layoutCache.scClientWidth
      ) {
        measureAndCompute(true);
        return;
      }
      const scrollTop = sc.scrollTop;
      const viewTop = scrollTop + layoutCache.visibleTopOffset;
      const viewBottom = Math.max(
        viewTop + 1,
        scrollTop + layoutCache.scClientHeight - layoutCache.visibleBottomOffset
      );

      if (!animRef.current.dragging) {
        const nextActiveId = selectActiveTurnId(
          layoutCache.turnBounds,
          viewTop,
          viewBottom,
          layoutCache.activeTurnId
        );
        if (nextActiveId !== layoutCache.activeTurnId) {
          measureAndCompute(true);
          return;
        }
      }

      const snap = snapRef.current;
      if (snap.visible) {
        const { thumbY, thumbH } = computeVisibleThumbGeometry({
          scrollTop,
          clientHeight: layoutCache.scClientHeight,
          replyTop: snap.replyTop,
          replyBottom: snap.replyBottom,
          visibleTopOffset: snap.visibleTopOffset,
          visibleBottomOffset: snap.visibleBottomOffset,
          trackH: snap.trackH,
        });
        snap.targetThumbY = thumbY;
        snap.targetThumbH = thumbH;
        wakeUp(true);
      }
    };

    const drawFrame = (now: number) => {
      rafId = 0;
      if (disposed) return;

      let needsMore = false;
      const a = animRef.current;
      inDrawFrame = true;
      try {
        if (scrollDirty) {
          scrollDirty = false;
          syncThumbFromScroll();
        }

        const dt = lastDrawTime === 0 ? 1 / 60 : clamp((now - lastDrawTime) / 1000, 0, 0.05);
        lastDrawTime = now;
        const dtScale = dt * 60;

        const snap = snapRef.current;
        const palette = paletteRef.current;

        const opTarget = snap.visible ? a.targetVisibleOpacity : 0;
        const slideTarget = snap.visible ? a.targetSlideX : -3;
        const hoverTarget = snap.visible && (a.pointerInHotzone || a.dragging) ? 1 : 0;
        const thumbWTarget = hoverTarget > 0.5 ? THUMB_W_HOVER : THUMB_W_REST;

        const settle = (cur: number, target: number, alpha60: number, eps = 0.004) => {
          if (prefersReduced) return target;
          const alpha = 1 - Math.pow(1 - alpha60, dtScale);
          const next = lerp(cur, target, alpha);
          if (Math.abs(target - next) > eps) {
            needsMore = true;
            return next;
          }
          return target;
        };

        a.visibleOpacity = settle(a.visibleOpacity, opTarget, 0.2, 0.004);
        a.slideX = settle(a.slideX, slideTarget, 0.14, 0.05);
        a.hoverIntensity = settle(a.hoverIntensity, hoverTarget, 0.18, 0.005);
        a.thumbW = settle(a.thumbW, thumbWTarget, 0.2, 0.04);

        if (a.dragging || prefersReduced) {
          a.thumbY = snap.targetThumbY;
          a.thumbH = snap.targetThumbH;
        } else {
          a.thumbY = settle(a.thumbY, snap.targetThumbY, 0.16, 0.25);
          a.thumbH = settle(a.thumbH, snap.targetThumbH, 0.16, 0.25);
        }

        // Lerp persistent markers (smooth cross-dissolve across turn switches)
        for (const [id, rm] of a.renderedMarkers) {
          rm.y = settle(rm.y, rm.targetY, 0.18, 0.2);
          rm.alpha = settle(rm.alpha, rm.targetAlpha, 0.22, 0.008);
          const hoverGoal = a.hoveredMarkerId === id && rm.targetAlpha > 0 ? 1 : 0;
          rm.hover = settle(rm.hover, hoverGoal, 0.2, 0.006);
          if (rm.targetAlpha === 0 && rm.alpha <= 0.01) {
            a.renderedMarkers.delete(id);
          }
        }

        ctx.save();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, snap.trackW, snap.trackH);

        if (a.visibleOpacity > 0.004 && snap.trackH > 0) {
          ctx.translate(a.slideX, 0);

          const thumbX = CENTER_X - a.thumbW * 0.5;
          const thumbColor = mixRgb(palette.muted, palette.accent, a.hoverIntensity * 0.42);
          const thumbAlpha = a.visibleOpacity * (0.28 + 0.54 * a.hoverIntensity);

          // 1. Draw vertical rounded-pill thumb
          drawRoundedRectPath(ctx, thumbX, a.thumbY, a.thumbW, a.thumbH, a.thumbW * 0.5);
          ctx.fillStyle = rgba(thumbColor, thumbAlpha);
          ctx.fill();

          // 2. Signature roriri.one `destination-out` circular halo cutouts (tiered by hierarchy)
          if (a.renderedMarkers.size > 0) {
            ctx.globalCompositeOperation = 'destination-out';
            for (const rm of a.renderedMarkers.values()) {
              if (rm.alpha <= 0.02) continue;
              const isPrimary = rm.tier === 0;
              const baseR = isPrimary ? 3.5 : 1.9;
              const hoverR = isPrimary ? 4.6 : 3.2;
              const dotR = lerp(baseR, hoverR, rm.hover);
              const gap = isPrimary
                ? lerp(2.4, 3.8, a.hoverIntensity) + rm.hover * 0.5
                : lerp(1.6, 2.6, a.hoverIntensity) + rm.hover * 0.4;
              const cutoutR = (dotR + gap) * rm.alpha;
              if (rm.y + cutoutR < a.thumbY || rm.y - cutoutR > a.thumbY + a.thumbH) {
                continue;
              }
              ctx.beginPath();
              ctx.arc(CENTER_X, rm.y, cutoutR, 0, Math.PI * 2);
              ctx.fillStyle = 'rgba(0, 0, 0, 1)';
              ctx.fill();
            }

            // 3. Draw circular section marker dots with 4x area hierarchy contrast & sequential reading-order color
            ctx.globalCompositeOperation = 'source-over';
            for (const rm of a.renderedMarkers.values()) {
              if (rm.alpha <= 0.02) continue;
              const isPrimary = rm.tier === 0;
              const tierAlphaScale = isPrimary ? 1 : 0.72;
              const onThumb = rm.y >= a.thumbY - 2 && rm.y <= a.thumbY + a.thumbH + 2;
              const isPassed = rm.y < a.thumbY - 2;

              if (onThumb || rm.hover > 0.05) {
                const dotR = lerp(isPrimary ? 3.5 : 1.9, isPrimary ? 4.6 : 3.2, rm.hover);
                const emphasis = Math.max(a.hoverIntensity, rm.hover);
                ctx.beginPath();
                ctx.arc(CENTER_X, rm.y, dotR, 0, Math.PI * 2);
                ctx.fillStyle = rgba(
                  palette.accent,
                  a.visibleOpacity * rm.alpha * (0.84 + 0.16 * emphasis)
                );
                ctx.fill();
              } else if (isPassed) {
                const dotR = lerp(isPrimary ? 3.2 : 1.6, isPrimary ? 3.5 : 1.9, a.hoverIntensity);
                ctx.beginPath();
                ctx.arc(CENTER_X, rm.y, dotR, 0, Math.PI * 2);
                ctx.fillStyle = rgba(
                  palette.accent,
                  a.visibleOpacity * rm.alpha * tierAlphaScale * (0.42 + 0.36 * a.hoverIntensity)
                );
                ctx.fill();
              } else {
                const dotR = lerp(isPrimary ? 3.2 : 1.6, isPrimary ? 3.5 : 1.9, a.hoverIntensity);
                ctx.beginPath();
                ctx.arc(CENTER_X, rm.y, dotR, 0, Math.PI * 2);
                ctx.fillStyle = rgba(
                  palette.muted,
                  a.visibleOpacity * rm.alpha * tierAlphaScale * (0.26 + 0.42 * a.hoverIntensity)
                );
                ctx.fill();
              }
            }
          }
        }

        ctx.restore();
      } finally {
        inDrawFrame = false;
      }

      if (needsMore || a.dragging || scrollDirty) {
        rafId = requestAnimationFrame(drawFrame);
      } else {
        lastDrawTime = 0;
      }
    };

    const ensureLoop = () => {
      if (disposed || rafId !== 0 || inDrawFrame) return;
      rafId = requestAnimationFrame(drawFrame);
    };

    const scheduleMeasure = (wakeOnChange: boolean) => {
      if (disposed || measureRafId !== 0) return;
      if (document.body.classList.contains('is-resizing')) return;
      measureRafId = requestAnimationFrame(() => {
        measureRafId = 0;
        measureAndCompute(wakeOnChange);
      });
    };

    triggerMeasureRef.current = () => {
      layoutCache.valid = false;
      scheduleMeasure(false);
    };

    const findMarkerAtLocalY = (localY: number): HeadingMarker | null => {
      const markers = snapRef.current.markers;
      let best: HeadingMarker | null = null;
      let bestDist = MARKER_HIT_RADIUS + 0.01;
      for (let i = 0; i < markers.length; i++) {
        const m = markers[i]!;
        const d = Math.abs(localY - m.y);
        if (d < bestDist) {
          bestDist = d;
          best = m;
        }
      }
      return best;
    };

    const isInHotzone = (clientX: number, clientY: number): boolean => {
      const snap = snapRef.current;
      if (!snap.visible) return false;
      const leftEdge = layoutCache.valid ? layoutCache.hotzoneLeft : snap.rootLeft - 4;
      return (
        clientX >= leftEdge &&
        clientX <= leftEdge + HOTZONE_WIDTH &&
        clientY >= snap.rootTop - 8 &&
        clientY <= snap.rootBottom + 8
      );
    };

    const scrubToLocalY = (localY: number) => {
      const a = animRef.current;
      const snap = snapRef.current;
      if (!snap.visible) return;
      const nextScrollTop = computeDragScrollTop({
        mode: a.dragMode,
        localY,
        dragStartPointerY: a.dragStartPointerY,
        dragStartScrollTop: a.dragStartScrollTop,
        replyTop: snap.replyTop,
        replyHeight: snap.replyHeight,
        visibleTopOffset: snap.visibleTopOffset,
        visibleH: snap.visibleH,
        minScrollTop: snap.minScrollTop,
        maxScrollTop: snap.maxScrollTop,
        trackH: snap.trackH,
      });
      sc.scrollTop = nextScrollTop;
      const { thumbY, thumbH } = computeVisibleThumbGeometry({
        scrollTop: nextScrollTop,
        clientHeight: layoutCache.scClientHeight,
        replyTop: snap.replyTop,
        replyBottom: snap.replyBottom,
        visibleTopOffset: snap.visibleTopOffset,
        visibleBottomOffset: snap.visibleBottomOffset,
        trackH: snap.trackH,
      });
      snap.targetThumbY = thumbY;
      snap.targetThumbH = thumbH;
      ensureLoop();
    };

    const beginDrag = (pointerId: number, clientY: number) => {
      const a = animRef.current;
      const snap = snapRef.current;
      a.dragging = true;
      a.dragTurnId = snap.activeTurnId;
      a.activePointerId = pointerId;
      a.targetHoverIntensity = 1;
      hitzone.classList.add('is-dragging');
      hitzone.style.pointerEvents = 'auto';
      try {
        hitzone.setPointerCapture(pointerId);
      } catch {
        // Ignore if pointer already released
      }
      const localY = clientY - snap.rootTop;
      const onThumb = localY >= a.thumbY - 6 && localY <= a.thumbY + a.thumbH + 6;
      a.dragMode = onThumb ? 'thumb' : 'track';
      a.dragStartPointerY = localY;
      a.dragStartScrollTop = sc.scrollTop;
      wakeUp(false);
    };

    const endDrag = () => {
      const a = animRef.current;
      if (!a.dragging) return;
      const pid = a.activePointerId;
      a.dragging = false;
      a.dragTurnId = null;
      a.activePointerId = null;
      hitzone.classList.remove('is-dragging');
      hitzone.style.pointerEvents = 'none';
      if (pid !== null) {
        try {
          if (hitzone.hasPointerCapture(pid)) {
            hitzone.releasePointerCapture(pid);
          }
        } catch {
          // Ignore
        }
      }
      scheduleMeasure(false);
      wakeUp(true);
    };

    const onScroll = () => {
      if (document.body.classList.contains('is-resizing')) return;
      scrollDirty = true;
      ensureLoop();
    };

    const onPointerMove = (e: PointerEvent) => {
      if (document.body.classList.contains('is-resizing')) return;
      const a = animRef.current;
      const snap = snapRef.current;
      if (a.dragging) {
        const localY = e.clientY - snap.rootTop;
        scrubToLocalY(localY);
        const marker = findMarkerAtLocalY(localY);
        setHoveredMarker(marker, e.clientY);
        return;
      }

      if (a.pointerDownAt !== 0 && !a.didDragMove) {
        if (Math.abs(e.clientY - a.pointerDownY) > 3) {
          a.didDragMove = true;
          beginDrag(e.pointerId, e.clientY);
          const localY = e.clientY - snap.rootTop;
          scrubToLocalY(localY);
          return;
        }
      }

      const inZone = isInHotzone(e.clientX, e.clientY);
      if (inZone) {
        const entered = !a.pointerInHotzone;
        a.pointerInHotzone = true;
        a.targetHoverIntensity = 1;
        if (entered) {
          a.prevPointerY = e.clientY;
          measureAndCompute(false);
        }
        const localY = e.clientY - snapRef.current.rootTop;
        const marker = findMarkerAtLocalY(localY);
        setHoveredMarker(marker, e.clientY);
        wakeUp(false);
      } else if (a.pointerInHotzone) {
        a.pointerInHotzone = false;
        a.targetHoverIntensity = 0;
        setHoveredMarker(null, e.clientY);
        wakeUp(true);
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      if (!isInHotzone(e.clientX, e.clientY)) return;
      const a = animRef.current;
      const snap = snapRef.current;
      const localY = e.clientY - snap.rootTop;

      a.pointerDownAt = performance.now();
      a.pointerDownY = e.clientY;
      a.dragStartScrollTop = sc.scrollTop;
      a.didDragMove = false;
      a.pointerInHotzone = true;

      e.preventDefault();

      const onThumb = localY >= a.thumbY - 6 && localY <= a.thumbY + a.thumbH + 6;
      if (onThumb) {
        beginDrag(e.pointerId, e.clientY);
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      const a = animRef.current;
      if (a.pointerDownAt === 0 && !a.dragging) return;

      const elapsed = performance.now() - a.pointerDownAt;
      const moveDist = Math.abs(e.clientY - a.pointerDownY);
      const wasDragging = a.dragging;
      const wasQuickClick = elapsed < CLICK_MAX_MS && moveDist < CLICK_MAX_MOVE_PX;

      a.pointerDownAt = 0;
      a.didDragMove = false;

      if (wasDragging) {
        endDrag();
      }

      if (wasQuickClick && snapRef.current.visible) {
        const snap = snapRef.current;
        const localY = e.clientY - snap.rootTop;
        const marker = findMarkerAtLocalY(localY);
        if (marker) {
          let targetTop = marker.scrollTarget;
          if (marker.el.isConnected) {
            const turnEl = marker.el.closest<HTMLElement>('.turn');
            const topOffset = turnEl ? computeJumpTopOffset(turnEl) : readTopbarHeight() + 28;
            const liveHeadingTop =
              marker.el.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop;
            targetTop = clamp(
              liveHeadingTop - topOffset,
              0,
              Math.max(0, sc.scrollHeight - sc.clientHeight)
            );
          }
          sc.scrollTo({ top: targetTop, behavior: 'smooth' });
        } else {
          const targetTop = computeDragScrollTop({
            mode: 'track',
            localY,
            dragStartPointerY: localY,
            dragStartScrollTop: sc.scrollTop,
            replyTop: snap.replyTop,
            replyHeight: snap.replyHeight,
            visibleTopOffset: snap.visibleTopOffset,
            visibleH: snap.visibleH,
            minScrollTop: snap.minScrollTop,
            maxScrollTop: snap.maxScrollTop,
            trackH: snap.trackH,
          });
          sc.scrollTo({
            top: targetTop,
            behavior: 'smooth',
          });
        }
        wakeUp(true);
      }
    };

    const onResize = () => {
      layoutCache.valid = false;
      layoutCache.topbarH = readTopbarHeight();
      scheduleMeasure(false);
    };

    sc.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    window.addEventListener('resize', onResize, { passive: true });

    ro = new ResizeObserver(() => {
      layoutCache.valid = false;
      scheduleMeasure(false);
    });
    ro.observe(sc);
    ro.observe(root);

    const isSelectionOverlayNode = (node: Node): boolean =>
      node.nodeType === Node.ELEMENT_NODE &&
      ((node as Element).classList.contains('smooth-selection-layer') ||
        (node as Element).classList.contains('smooth-selection-origin') ||
        (node as Element).classList.contains('smooth-selection-pill') ||
        (node as Element).classList.contains('quote-jump-highlight-layer') ||
        (node as Element).classList.contains('quote-jump-highlight-pill'));

    const isStreamingOverlayNode = (node: Node): boolean => {
      if (node.nodeType === Node.TEXT_NODE) return true;
      if (node.nodeType !== Node.ELEMENT_NODE) return false;
      const el = node as Element;
      return (
        el.classList.contains('smooth-selection-layer') ||
        el.classList.contains('smooth-selection-origin') ||
        el.classList.contains('smooth-selection-pill') ||
        el.classList.contains('quote-jump-highlight-layer') ||
        el.classList.contains('quote-jump-highlight-pill') ||
        el.classList.contains('stream-chunk')
      );
    };

    let streamThrottleTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleMeasureThrottled = () => {
      const streaming = Boolean(sc.querySelector('.is-streaming'));
      if (!streaming) {
        if (streamThrottleTimer !== null) {
          clearTimeout(streamThrottleTimer);
          streamThrottleTimer = null;
        }
        scheduleMeasure(false);
        return;
      }
      if (streamThrottleTimer !== null) return;
      streamThrottleTimer = setTimeout(() => {
        streamThrottleTimer = null;
        if (!disposed) {
          layoutCache.valid = false;
          scheduleMeasure(false);
        }
      }, 300);
    };

    // Observe `sc` directly so remounting `.reading-container` on conversation switch is always caught
    const mo = new MutationObserver((records) => {
      let relevant = false;
      for (let i = 0; i < records.length; i++) {
        const rec = records[i]!;
        if (rec.type !== 'childList') {
          relevant = true;
          break;
        }
        const added = rec.addedNodes;
        const removed = rec.removedNodes;
        if (added.length === 0 && removed.length === 0) continue;
        let onlyIgnored = true;
        for (let j = 0; j < added.length; j++) {
          if (!isStreamingOverlayNode(added[j]!)) {
            onlyIgnored = false;
            break;
          }
        }
        if (onlyIgnored) {
          for (let j = 0; j < removed.length; j++) {
            if (!isStreamingOverlayNode(removed[j]!)) {
              onlyIgnored = false;
              break;
            }
          }
        }
        if (!onlyIgnored) {
          relevant = true;
          break;
        }
      }
      if (!relevant) return;
      layoutCache.valid = false;
      scheduleMeasureThrottled();
    });
    mo.observe(sc, { childList: true, subtree: true });

    const themeMo = new MutationObserver(() => {
      paletteRef.current = readThemePalette();
      layoutCache.topbarH = readTopbarHeight();
      ensureLoop();
    });
    themeMo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });

    const bodyClassMo = new MutationObserver(() => {
      layoutCache.valid = false;
      layoutCache.topbarH = readTopbarHeight();
      scheduleMeasure(false);
    });
    bodyClassMo.observe(document.body, {
      attributes: true,
      attributeFilter: ['class'],
    });

    measureAndCompute(false);

    return () => {
      disposed = true;
      triggerMeasureRef.current = null;
      clearIdleTimer();
      if (streamThrottleTimer !== null) clearTimeout(streamThrottleTimer);
      if (rafId !== 0) cancelAnimationFrame(rafId);
      if (measureRafId !== 0) cancelAnimationFrame(measureRafId);
      sc.removeEventListener('scroll', onScroll);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('resize', onResize);
      ro?.disconnect();
      mo.disconnect();
      themeMo.disconnect();
      bodyClassMo.disconnect();
    };
  }, [scrollContainerRef, EFFECT_EPOCH]);

  const turnsStructureKey = useMemo(
    () => turns.map((t) => `${t.id}:${t.status}`).join('|'),
    [turns]
  );

  useEffect(() => {
    triggerMeasureRef.current?.();
  }, [turnsStructureKey]);

  return (
    <div
      ref={rootRef}
      className="reply-index-root"
      aria-hidden="true"
      data-pangu-ignore=""
    >
      <canvas ref={canvasRef} className="reply-index-canvas" />
      <div ref={hitzoneRef} className="reply-index-hitzone" />

      {hoveredCard && (
        <div
          key={hoveredCard.id}
          className="reply-index-card-wrap"
          style={
            {
              top: `${clamp(hoveredCard.y, 18, Math.max(18, snapRef.current.trackH - 18))}px`,
              '--card-enter-y': `${hoveredCard.enterDir * 10}px`,
            } as CSSProperties
          }
        >
          <div className={`reply-index-card${hoveredCard.isPrimary ? ' is-primary' : ' is-secondary'}`}>
            <span className={`reply-index-card-level mono${hoveredCard.isPrimary ? ' is-primary' : ''}`}>
              {hoveredCard.orderLabel}
            </span>
            <span className="reply-index-card-title">{hoveredCard.label}</span>
          </div>
        </div>
      )}
    </div>
  );
});
