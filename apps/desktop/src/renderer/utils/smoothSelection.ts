/**
 * Smooth animated text-selection backdrop engine.
 *
 * Replaces Chromium's rigid native `::selection` background snapping with an edge-anchored,
 * host-layered highlight backdrop whose line pills smoothly glide via symmetric inset edges as
 * selections grow or shrink, softly fade on select/deselect, and cross-fade across theme switches.
 *
 * Guarantees:
 * - Native `<input>` / `<textarea>` selection stays untouched (CSS restores `--selection-bg`).
 * - KaTeX formulas keep their atomic `.math-selected` highlight (skipped via `[data-math-tex]`).
 * - `.smooth-selection-layer` intentionally avoids `mix-blend-mode` / `opacity` / `isolation`
 *   and auto-detaches when empty so Chromium `backdrop-filter` surfaces (sticky `.user-bubble`,
 *   `.topbar`, `.composer-dock`) stay intact at all times.
 * - Zero layout-thrashing per glyph: offscreen block culling, cached `user-select` & clip rects,
 *   and synchronous `no-motion` locking during scroll/resize for zero-lag tracking.
 */

export interface SelectionRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface HostResolution {
  host: HTMLElement;
  isFixed: boolean;
  isScrollAnchored: boolean;
  zIndex: string;
}

interface PillEntry {
  el: HTMLDivElement;
  rect: SelectionRect;
  exiting: boolean;
  exitTimer: number;
}

const MODAL_BACKDROP_SELECTOR =
  '.settings-backdrop, .modal-backdrop, .ext-link-backdrop, .cmd-backdrop, .attach-preview-backdrop';

const MATH_SKIP_SELECTOR = '[data-math-tex], .katex, .katex-mathml';

const SKIP_ELEMENT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT']);

const CULL_BLOCK_TAGS = new Set([
  'P',
  'PRE',
  'TABLE',
  'UL',
  'OL',
  'BLOCKQUOTE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
]);

const OFF_SCREEN_MARGIN_PX = 400;
const LINE_JOIN_GAP_PX = 6;
const EXIT_CLEANUP_MS = 150;
const SCROLL_MOTION_RESUME_MS = 80;

function makeRect(left: number, top: number, right: number, bottom: number): SelectionRect {
  return {
    left,
    top,
    right,
    bottom,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

function isDegenerateRect(r: SelectionRect): boolean {
  return r.width < 0.5 || r.height < 0.5;
}

function intersectRect(a: SelectionRect, b: SelectionRect): SelectionRect | null {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  if (right - left < 0.5 || bottom - top < 0.5) return null;
  return makeRect(left, top, right, bottom);
}

function isOverflowClipping(value: string): boolean {
  return value === 'hidden' || value === 'auto' || value === 'scroll' || value === 'clip';
}

function isEditableFormControl(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA';
}

/**
 * Groups raw per-glyph/span client rects into visual lines and merges horizontally
 * adjacent or overlapping rects (e.g. bold/italic spans, `<kbd>`, `.stream-chunk` tokens)
 * without bridging separate table columns.
 */
export function mergeSelectionLineRects(rects: readonly SelectionRect[]): SelectionRect[] {
  const valid = rects.filter((r) => !isDegenerateRect(r));
  if (valid.length === 0) return [];

  valid.sort((a, b) => {
    const cyA = (a.top + a.bottom) * 0.5;
    const cyB = (b.top + b.bottom) * 0.5;
    if (Math.abs(cyA - cyB) > 1) return cyA - cyB;
    return a.left - b.left;
  });

  interface LineBucket {
    top: number;
    bottom: number;
    rects: SelectionRect[];
  }

  const lines: LineBucket[] = [];

  for (let i = 0; i < valid.length; i++) {
    const r = valid[i]!;
    const cy = (r.top + r.bottom) * 0.5;
    let matched: LineBucket | null = null;

    // Scan from most recent bucket backwards for O(1) amortized grouping
    for (let j = lines.length - 1; j >= 0; j--) {
      const line = lines[j]!;
      const lineH = line.bottom - line.top;
      const lineCy = (line.top + line.bottom) * 0.5;
      const overlap = Math.min(r.bottom, line.bottom) - Math.max(r.top, line.top);
      const minH = Math.min(r.height, lineH);
      const maxH = Math.max(r.height, lineH);

      if (overlap >= 0.5 * minH || Math.abs(cy - lineCy) <= maxH * 0.45) {
        matched = line;
        break;
      }
      if (line.bottom + maxH < r.top) {
        break;
      }
    }

    if (matched) {
      matched.rects.push(r);
      if (r.top < matched.top) matched.top = r.top;
      if (r.bottom > matched.bottom) matched.bottom = r.bottom;
    } else {
      lines.push({ top: r.top, bottom: r.bottom, rects: [r] });
    }
  }

  const merged: SelectionRect[] = [];

  for (let i = 0; i < lines.length; i++) {
    const bucket = lines[i]!.rects;
    bucket.sort((a, b) => a.left - b.left);

    let cur = bucket[0]!;
    for (let j = 1; j < bucket.length; j++) {
      const next = bucket[j]!;
      if (next.left - cur.right <= LINE_JOIN_GAP_PX) {
        const left = Math.min(cur.left, next.left);
        const top = Math.min(cur.top, next.top);
        const right = Math.max(cur.right, next.right);
        const bottom = Math.max(cur.bottom, next.bottom);
        cur = makeRect(left, top, right, bottom);
      } else {
        merged.push(cur);
        cur = next;
      }
    }
    merged.push(cur);
  }

  return merged;
}

const UNBOUNDED_RECT: SelectionRect = makeRect(-1e9, -1e9, 1e9, 1e9);

function resolveSelectionHost(range: Range): HostResolution {
  const common = range.commonAncestorContainer;
  const commonEl =
    common.nodeType === Node.ELEMENT_NODE ? (common as Element) : common.parentElement;

  if (commonEl) {
    if (commonEl.closest(MODAL_BACKDROP_SELECTOR)) {
      return { host: document.body, isFixed: true, isScrollAnchored: false, zIndex: '62' };
    }

    if (document.body.classList.contains('sticky-prompt-mode')) {
      const userRow = commonEl.closest<HTMLElement>('.user-row');
      if (userRow) {
        return { host: userRow, isFixed: false, isScrollAnchored: true, zIndex: '2' };
      }
    }

    const stageScroll = commonEl.closest<HTMLElement>('.stage-scroll');
    if (stageScroll) {
      return { host: stageScroll, isFixed: false, isScrollAnchored: true, zIndex: '5' };
    }

    const artifactBody = commonEl.closest<HTMLElement>('.artifact-body');
    if (artifactBody) {
      return { host: artifactBody, isFixed: false, isScrollAnchored: true, zIndex: '5' };
    }

    const artifactInner = commonEl.closest<HTMLElement>('.artifact-inner');
    if (artifactInner) {
      return { host: artifactInner, isFixed: false, isScrollAnchored: false, zIndex: '5' };
    }

    const mainCol = commonEl.closest<HTMLElement>('.main-column');
    if (mainCol) {
      const insideUserRow = Boolean(commonEl.closest('.user-row'));
      return {
        host: mainCol,
        isFixed: false,
        isScrollAnchored: false,
        zIndex: insideUserRow ? '9' : '5',
      };
    }
  }

  return { host: document.body, isFixed: true, isScrollAnchored: false, zIndex: '5' };
}

function getSelectionDirectionIsBackward(sel: Selection): boolean {
  const { anchorNode, anchorOffset, focusNode, focusOffset } = sel;
  if (!anchorNode || !focusNode) return false;
  if (anchorNode === focusNode) {
    return focusOffset < anchorOffset;
  }
  try {
    const pos = anchorNode.compareDocumentPosition(focusNode);
    if (pos & Node.DOCUMENT_POSITION_PRECEDING) return true;
  } catch {
    // Detached/cross-root guard
  }
  return false;
}

function getHostInnerViewport(host: HTMLElement, isFixed: boolean): SelectionRect {
  if (isFixed) {
    return makeRect(0, 0, window.innerWidth, window.innerHeight);
  }
  const rect = host.getBoundingClientRect();
  const left = rect.left + host.clientLeft;
  const top = rect.top + host.clientTop;
  return makeRect(left, top, left + host.clientWidth, top + host.clientHeight);
}

function shouldCullElement(
  el: Element,
  cullBounds: SelectionRect,
  onCull?: () => void
): boolean {
  if (SKIP_ELEMENT_TAGS.has(el.tagName)) return true;
  if (el.hasAttribute('data-math-tex')) return true;
  if (
    el.classList.contains('katex-mathml') ||
    el.classList.contains('smooth-selection-layer')
  ) {
    return true;
  }
  if (CULL_BLOCK_TAGS.has(el.tagName) || el.classList.contains('turn')) {
    const r = el.getBoundingClientRect();
    if (
      r.bottom < cullBounds.top ||
      r.top > cullBounds.bottom ||
      r.right < cullBounds.left ||
      r.left > cullBounds.right
    ) {
      onCull?.();
      return true;
    }
  }
  return false;
}

const PILL_PAD_X = 2;
const PILL_PAD_Y = 0.5;

function applyPillGeometry(el: HTMLDivElement, rect: SelectionRect): void {
  const left = Math.round((rect.left - PILL_PAD_X) * 100) / 100;
  const top = Math.round((rect.top - PILL_PAD_Y) * 100) / 100;
  const right = Math.round((rect.right + PILL_PAD_X) * 100) / 100;
  const bottom = Math.round((rect.bottom + PILL_PAD_Y) * 100) / 100;
  el.style.left = `${left}px`;
  el.style.right = `${-right}px`;
  el.style.top = `${top}px`;
  el.style.bottom = `${-bottom}px`;
}

export function installSmoothSelectionBackdrop(): () => void {
  const docEl = document.documentElement;
  docEl.classList.add('has-smooth-selection');

  const layer = document.createElement('div');
  layer.className = 'smooth-selection-layer';
  layer.setAttribute('aria-hidden', 'true');
  layer.setAttribute('data-pangu-ignore', '');

  const origin = document.createElement('div');
  origin.className = 'smooth-selection-origin';
  layer.appendChild(origin);

  let currentHost: HTMLElement | null = null;
  let currentIsScrollAnchored = false;
  let currentNeedsScrollRefresh = false;
  let pills: PillEntry[] = [];
  let selectionRafId = 0;
  let scrollMotionTimer = 0;
  let disposed = false;

  const scratchRange = document.createRange();

  const destroyPillEntry = (entry: PillEntry) => {
    if (entry.exitTimer !== 0) {
      window.clearTimeout(entry.exitTimer);
      entry.exitTimer = 0;
    }
    entry.el.remove();
  };

  const detachLayerIfEmpty = () => {
    if (pills.length === 0 && layer.parentElement) {
      layer.remove();
      currentHost = null;
      currentIsScrollAnchored = false;
      currentNeedsScrollRefresh = false;
    }
  };

  const clearAllPillsImmediate = () => {
    for (let i = 0; i < pills.length; i++) {
      destroyPillEntry(pills[i]!);
    }
    pills = [];
    detachLayerIfEmpty();
  };

  const fadeOutAllPills = (animate: boolean) => {
    if (pills.length === 0) {
      detachLayerIfEmpty();
      return;
    }
    if (!animate) {
      clearAllPillsImmediate();
      return;
    }
    for (let i = 0; i < pills.length; i++) {
      const entry = pills[i]!;
      if (entry.exiting) continue;
      entry.exiting = true;
      entry.el.classList.add('is-exiting');
      entry.exitTimer = window.setTimeout(() => {
        entry.exitTimer = 0;
        entry.el.remove();
        const idx = pills.indexOf(entry);
        if (idx !== -1) pills.splice(idx, 1);
        detachLayerIfEmpty();
      }, EXIT_CLEANUP_MS);
    }
  };

  const extractLineRects = (
    range: Range,
    host: HTMLElement,
    isFixed: boolean,
    isScrollAnchored: boolean
  ): { rects: SelectionRect[]; needsScrollRefresh: boolean } => {
    const hostRect = isFixed ? null : host.getBoundingClientRect();
    const viewport = isFixed
      ? getHostInnerViewport(host, true)
      : makeRect(
          hostRect!.left + host.clientLeft,
          hostRect!.top + host.clientTop,
          hostRect!.left + host.clientLeft + host.clientWidth,
          hostRect!.top + host.clientTop + host.clientHeight
        );
    const cullBounds = makeRect(
      viewport.left - OFF_SCREEN_MARGIN_PX,
      viewport.top - OFF_SCREEN_MARGIN_PX,
      viewport.right + OFF_SCREEN_MARGIN_PX,
      viewport.bottom + OFF_SCREEN_MARGIN_PX
    );

    const originX = isFixed ? 0 : hostRect!.left + host.clientLeft - host.scrollLeft;
    const originY = isFixed ? 0 : hostRect!.top + host.clientTop - host.scrollTop;
    const clipBase = isScrollAnchored ? UNBOUNDED_RECT : viewport;
    let needsScrollRefresh = false;

    const userSelectNoneCache = new Map<Element, boolean>();
    const clipRectCache = new Map<Element, SelectionRect | null>();

    const isUserSelectNone = (el: Element): boolean => {
      const cached = userSelectNoneCache.get(el);
      if (cached !== undefined) return cached;
      const cs = window.getComputedStyle(el);
      const val = cs.userSelect || cs.webkitUserSelect;
      const isNone = val === 'none';
      userSelectNoneCache.set(el, isNone);
      return isNone;
    };

    const getClipRect = (el: Element): SelectionRect | null => {
      const cached = clipRectCache.get(el);
      if (cached !== undefined) return cached;

      let clip: SelectionRect | null = clipBase;
      if (el !== host && el !== document.documentElement) {
        const parentClip = el.parentElement ? getClipRect(el.parentElement) : clipBase;
        if (!parentClip) {
          clipRectCache.set(el, null);
          return null;
        }
        clip = parentClip;
        const cs = window.getComputedStyle(el);
        if (
          isOverflowClipping(cs.overflow) ||
          isOverflowClipping(cs.overflowX) ||
          isOverflowClipping(cs.overflowY)
        ) {
          needsScrollRefresh = true;
          const r = el.getBoundingClientRect();
          const inner = makeRect(
            r.left + el.clientLeft,
            r.top + el.clientTop,
            r.left + el.clientLeft + el.clientWidth,
            r.top + el.clientTop + el.clientHeight
          );
          clip = clip === UNBOUNDED_RECT ? inner : intersectRect(clip, inner);
        }
      }

      clipRectCache.set(el, clip);
      return clip;
    };

    const rawRects: SelectionRect[] = [];

    const collectFromTextNode = (textNode: Text) => {
      const len = textNode.length;
      if (len === 0) return;

      const parentEl = textNode.parentElement;
      if (!parentEl || parentEl.closest(MATH_SKIP_SELECTOR) || isUserSelectNone(parentEl)) return;

      const clip = getClipRect(parentEl);
      if (!clip) return;

      const isStart = textNode === range.startContainer;
      const isEnd = textNode === range.endContainer;
      const start = isStart ? Math.max(0, Math.min(len, range.startOffset)) : 0;
      const end = isEnd ? Math.max(0, Math.min(len, range.endOffset)) : len;

      if (!isStart && !isEnd) {
        try {
          if (range.comparePoint(textNode, len) < 0 || range.comparePoint(textNode, 0) > 0) {
            return;
          }
        } catch {
          return;
        }
      }

      if (end <= start) return;

      try {
        scratchRange.setStart(textNode, start);
        scratchRange.setEnd(textNode, end);
      } catch {
        return;
      }

      const clientRects = scratchRange.getClientRects();
      for (let i = 0; i < clientRects.length; i++) {
        const dr = clientRects[i]!;
        if (dr.width < 0.5 || dr.height < 0.5) continue;
        const baseRect = makeRect(dr.left, dr.top, dr.right, dr.bottom);
        const clipped = clip === UNBOUNDED_RECT ? baseRect : intersectRect(baseRect, clip);
        if (clipped) {
          rawRects.push(
            makeRect(
              clipped.left - originX,
              clipped.top - originY,
              clipped.right - originX,
              clipped.bottom - originY
            )
          );
        }
      }
    };

    const common = range.commonAncestorContainer;
    const commonParentEl =
      common.nodeType === Node.ELEMENT_NODE ? (common as Element) : common.parentElement;
    if (commonParentEl?.closest(MATH_SKIP_SELECTOR)) {
      return { rects: [], needsScrollRefresh: false };
    }

    const markCulled = () => {
      needsScrollRefresh = true;
    };

    if (common.nodeType === Node.TEXT_NODE) {
      collectFromTextNode(common as Text);
    } else if (common.nodeType === Node.ELEMENT_NODE) {
      const commonEl = common as Element;
      if (!shouldCullElement(commonEl, cullBounds, markCulled)) {
        const walker = document.createTreeWalker(
          commonEl,
          NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
          {
            acceptNode(node: Node): number {
              if (node.nodeType === Node.ELEMENT_NODE) {
                return shouldCullElement(node as Element, cullBounds, markCulled)
                  ? NodeFilter.FILTER_REJECT
                  : NodeFilter.FILTER_SKIP;
              }
              return NodeFilter.FILTER_ACCEPT;
            },
          }
        );

        let cur: Node | null;
        while ((cur = walker.nextNode())) {
          collectFromTextNode(cur as Text);
        }
      }
    }

    return { rects: mergeSelectionLineRects(rawRects), needsScrollRefresh };
  };

  const reconcile = (animate: boolean) => {
    if (disposed) return;

    if (isEditableFormControl(document.activeElement)) {
      fadeOutAllPills(animate);
      return;
    }

    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      fadeOutAllPills(animate);
      return;
    }

    const range = sel.getRangeAt(0);
    const { host, isFixed, isScrollAnchored, zIndex } = resolveSelectionHost(range);

    if (currentHost !== host || layer.parentElement !== host) {
      clearAllPillsImmediate();
      currentHost = host;
      host.appendChild(layer);
    }

    currentIsScrollAnchored = isScrollAnchored;
    layer.classList.toggle('is-fixed', isFixed);
    layer.classList.toggle('is-scroll-anchored', isScrollAnchored);
    layer.style.zIndex = zIndex;

    const { rects: targetRects, needsScrollRefresh } = extractLineRects(
      range,
      host,
      isFixed,
      isScrollAnchored
    );
    currentNeedsScrollRefresh = needsScrollRefresh;
    if (targetRects.length === 0) {
      fadeOutAllPills(animate);
      return;
    }

    const isBackward = getSelectionDirectionIsBackward(sel);
    const liveCandidates = pills.filter((p) => !p.exiting);
    const usedCandidates = new Set<PillEntry>();
    const nextLiveEntries: PillEntry[] = [];
    const newEntriesToBloom: Array<{ entry: PillEntry; target: SelectionRect }> = [];

    for (let i = 0; i < targetRects.length; i++) {
      const target = targetRects[i]!;
      const targetCy = (target.top + target.bottom) * 0.5;

      let bestMatch: PillEntry | null = null;
      let bestScore = Infinity;

      for (let j = 0; j < liveCandidates.length; j++) {
        const cand = liveCandidates[j]!;
        if (usedCandidates.has(cand)) continue;
        const old = cand.rect;
        const oldCy = (old.top + old.bottom) * 0.5;
        const maxH = Math.max(old.height, target.height);

        if (Math.abs(oldCy - targetCy) > maxH * 0.65) continue;

        const horizGap = Math.max(old.left, target.left) - Math.min(old.right, target.right);
        const sharesAnchor =
          Math.abs(old.left - target.left) <= 6 || Math.abs(old.right - target.right) <= 6;
        if (horizGap > 28 && !sharesAnchor) continue;

        const score =
          Math.abs(oldCy - targetCy) * 2 +
          Math.abs(old.left - target.left) +
          Math.abs(old.right - target.right);
        if (score < bestScore) {
          bestScore = score;
          bestMatch = cand;
        }
      }

      if (bestMatch) {
        usedCandidates.add(bestMatch);
        bestMatch.rect = target;
        applyPillGeometry(bestMatch.el, target);
        nextLiveEntries.push(bestMatch);
      } else {
        const el = document.createElement('div');
        el.className = animate ? 'smooth-selection-pill is-entering' : 'smooth-selection-pill';

        const entry: PillEntry = {
          el,
          rect: target,
          exiting: false,
          exitTimer: 0,
        };

        if (animate) {
          const startW = Math.min(target.width, Math.max(6, target.width * 0.35));
          const startLeft = isBackward ? target.right - startW : target.left;
          applyPillGeometry(
            el,
            makeRect(startLeft, target.top, startLeft + startW, target.bottom)
          );
          origin.appendChild(el);
          newEntriesToBloom.push({ entry, target });
        } else {
          applyPillGeometry(el, target);
          origin.appendChild(el);
        }

        nextLiveEntries.push(entry);
      }
    }

    // Batch a single reflow for all entering pills before triggering their bloom/glide transitions
    if (newEntriesToBloom.length > 0) {
      void layer.offsetWidth;
      for (let i = 0; i < newEntriesToBloom.length; i++) {
        const item = newEntriesToBloom[i]!;
        item.entry.el.classList.remove('is-entering');
        applyPillGeometry(item.entry.el, item.target);
      }
    }

    // Exit unmatched previous live pills
    for (let i = 0; i < liveCandidates.length; i++) {
      const cand = liveCandidates[i]!;
      if (usedCandidates.has(cand)) continue;
      if (!animate) {
        destroyPillEntry(cand);
        const idx = pills.indexOf(cand);
        if (idx !== -1) pills.splice(idx, 1);
      } else {
        cand.exiting = true;
        cand.el.classList.add('is-exiting');
        cand.exitTimer = window.setTimeout(() => {
          cand.exitTimer = 0;
          cand.el.remove();
          const idx = pills.indexOf(cand);
          if (idx !== -1) pills.splice(idx, 1);
          detachLayerIfEmpty();
        }, EXIT_CLEANUP_MS);
      }
    }

    // Preserve currently exiting pills alongside the newly reconciled live set
    const retainedExiting = pills.filter((p) => p.exiting && p.exitTimer !== 0);
    pills = [...nextLiveEntries, ...retainedExiting];
    detachLayerIfEmpty();
  };

  const onSelectionChange = () => {
    if (disposed || selectionRafId !== 0) return;
    selectionRafId = requestAnimationFrame(() => {
      selectionRafId = 0;
      reconcile(true);
    });
  };

  const onViewportShift = (e?: Event) => {
    if (disposed) return;
    if (isEditableFormControl(document.activeElement)) return;
    const sel = window.getSelection();
    const hasActiveSelection = Boolean(sel && !sel.isCollapsed && sel.rangeCount > 0);
    if (pills.length === 0 && !hasActiveSelection) return;

    if (e?.type === 'scroll' && e.target instanceof Node && currentHost) {
      if (!e.target.contains(currentHost) && !currentHost.contains(e.target)) {
        return;
      }
    }

    // Native GPU compositor scroll: skip DOM reads/writes when anchored inside the scrolling host
    // and no culled offscreen blocks or nested overflow scrollers need refreshing.
    if (
      e?.type === 'scroll' &&
      currentIsScrollAnchored &&
      e.target === currentHost &&
      !currentNeedsScrollRefresh
    ) {
      return;
    }

    const scheduleMotionResume = () => {
      if (scrollMotionTimer !== 0) {
        window.clearTimeout(scrollMotionTimer);
      }
      scrollMotionTimer = window.setTimeout(() => {
        scrollMotionTimer = 0;
        if (!disposed) {
          layer.classList.remove('no-motion');
        }
      }, SCROLL_MOTION_RESUME_MS);
    };

    if (e?.type === 'scroll') {
      if (!layer.classList.contains('no-motion')) {
        layer.classList.add('no-motion');
      }
      scheduleMotionResume();
      if (selectionRafId !== 0) return;
      selectionRafId = requestAnimationFrame(() => {
        selectionRafId = 0;
        reconcile(false);
      });
      return;
    }

    if (selectionRafId !== 0) {
      cancelAnimationFrame(selectionRafId);
      selectionRafId = 0;
    }

    if (!layer.classList.contains('no-motion')) {
      layer.classList.add('no-motion');
      void layer.offsetWidth;
    }
    reconcile(false);
    scheduleMotionResume();
  };

  const onWindowBlur = () => {
    layer.classList.add('is-window-blurred');
  };

  const onWindowFocus = () => {
    layer.classList.remove('is-window-blurred');
    onSelectionChange();
  };

  document.addEventListener('selectionchange', onSelectionChange);
  document.addEventListener('scroll', onViewportShift, { capture: true, passive: true });
  window.addEventListener('resize', onViewportShift, { passive: true });
  window.addEventListener('qa-split-resize-end', onViewportShift, { passive: true });
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('focus', onWindowFocus);

  return () => {
    disposed = true;
    docEl.classList.remove('has-smooth-selection');
    if (selectionRafId !== 0) {
      cancelAnimationFrame(selectionRafId);
      selectionRafId = 0;
    }
    if (scrollMotionTimer !== 0) {
      window.clearTimeout(scrollMotionTimer);
      scrollMotionTimer = 0;
    }
    document.removeEventListener('selectionchange', onSelectionChange);
    document.removeEventListener('scroll', onViewportShift, true);
    window.removeEventListener('resize', onViewportShift);
    window.removeEventListener('qa-split-resize-end', onViewportShift);
    window.removeEventListener('blur', onWindowBlur);
    window.removeEventListener('focus', onWindowFocus);
    clearAllPillsImmediate();
    layer.remove();
    currentHost = null;
  };
}
