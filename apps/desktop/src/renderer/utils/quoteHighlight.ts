import { formatMathForCopy } from './mathSelection';
import { mergeSelectionLineRects, type SelectionRect } from './smoothSelection';

const SKIP_QUOTE_SELECTOR =
  '.user-row, .msg-actions, .code-header, .mermaid-header, .math-copy-btn, .katex-mathml, button, script, style, .smooth-selection-layer, .quote-jump-highlight-layer';

const BLOCK_BOUNDARY_TAGS = new Set([
  'P',
  'DIV',
  'LI',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'BLOCKQUOTE',
  'PRE',
  'TR',
  'TD',
  'TH',
  'BR',
]);

type HaystackSegment =
  | {
      kind: 'text';
      start: number;
      end: number;
      node: Text;
      charOffsets: number[];
    }
  | {
      kind: 'math';
      start: number;
      end: number;
      el: HTMLElement;
    };

function normalizeWhitespace(input: string): string {
  return input.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

function isBlockBoundaryElement(el: Element): boolean {
  return (
    BLOCK_BOUNDARY_TAGS.has(el.tagName) ||
    el.classList.contains('code-line') ||
    el.getAttribute('data-math-display') === 'block'
  );
}

function clipRectToPreAncestor(rect: DOMRect, anchorEl: Element | null): SelectionRect | null {
  let left = rect.left;
  let top = rect.top;
  let right = rect.right;
  let bottom = rect.bottom;

  const pre = anchorEl?.closest<HTMLElement>('.code-card pre');
  if (pre) {
    const pr = pre.getBoundingClientRect();
    left = Math.max(left, pr.left);
    top = Math.max(top, pr.top);
    right = Math.min(right, pr.right);
    bottom = Math.min(bottom, pr.bottom);
  }

  if (right - left < 0.5 || bottom - top < 0.5) return null;
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
  };
}

function buildAssistantHaystack(turnEl: HTMLElement): {
  haystack: string;
  segments: HaystackSegment[];
} {
  let haystack = '';
  const segments: HaystackSegment[] = [];

  const appendSpaceBoundary = () => {
    if (haystack.length > 0 && haystack[haystack.length - 1] !== ' ') {
      haystack += ' ';
    }
  };

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const textNode = node as Text;
      const raw = textNode.nodeValue ?? '';
      if (!raw) return;

      const start = haystack.length;
      const charOffsets: number[] = [];
      let prevWasSpace = haystack.length === 0 || haystack[haystack.length - 1] === ' ';

      for (let i = 0; i < raw.length; i++) {
        const ch = raw[i]!;
        const isSpace = /\s/.test(ch);
        if (isSpace) {
          if (!prevWasSpace) {
            haystack += ' ';
            charOffsets.push(i);
            prevWasSpace = true;
          }
        } else {
          haystack += ch;
          charOffsets.push(i);
          prevWasSpace = false;
        }
      }

      if (charOffsets.length > 0) {
        segments.push({
          kind: 'text',
          start,
          end: haystack.length,
          node: textNode,
          charOffsets,
        });
      }
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    if (el.matches(SKIP_QUOTE_SELECTOR)) return;

    const tex = el.getAttribute('data-math-tex');
    if (tex !== null) {
      const display = el.getAttribute('data-math-display') === 'block' ? 'block' : 'inline';
      if (display === 'block') appendSpaceBoundary();
      const normalizedMath = normalizeWhitespace(formatMathForCopy(tex, display));
      if (normalizedMath) {
        const start = haystack.length;
        haystack += normalizedMath;
        segments.push({
          kind: 'math',
          start,
          end: haystack.length,
          el,
        });
      }
      if (display === 'block') appendSpaceBoundary();
      return;
    }

    const isBlock = isBlockBoundaryElement(el);
    if (isBlock) appendSpaceBoundary();
    if (el.tagName === 'BR') return;

    const children = el.childNodes;
    for (let i = 0; i < children.length; i++) {
      walk(children[i]!);
    }

    if (isBlock) appendSpaceBoundary();
  };

  walk(turnEl);
  return { haystack: haystack.trimEnd(), segments };
}

function locateMatchRange(haystack: string, needle: string): [number, number] | null {
  const exactIdx = haystack.indexOf(needle);
  if (exactIdx !== -1) {
    return [exactIdx, exactIdx + needle.length];
  }

  const lowerHaystack = haystack.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const ciIdx = lowerHaystack.indexOf(lowerNeedle);
  if (ciIdx !== -1) {
    return [ciIdx, ciIdx + lowerNeedle.length];
  }

  if (needle.length >= 60) {
    const headAnchor = lowerNeedle.slice(0, 48).trimEnd();
    const tailAnchor = lowerNeedle.slice(-40).trimStart();
    if (headAnchor.length >= 16) {
      const start = lowerHaystack.indexOf(headAnchor);
      if (start !== -1) {
        if (tailAnchor.length >= 12) {
          const searchFrom = start + headAnchor.length;
          const tailIdx = lowerHaystack.indexOf(tailAnchor, searchFrom);
          if (tailIdx !== -1) {
            const end = tailIdx + tailAnchor.length;
            if (end > start && end - start <= needle.length * 1.6) {
              return [start, end];
            }
          }
        }
        return [start, start + headAnchor.length];
      }
    }
  }

  return null;
}

/**
 * Finds the exact bounding line rects of a quoted excerpt inside an assistant turn,
 * returned in `scrollContainer`'s scroll-anchored coordinate space.
 */
export function findQuoteHighlightRectsInTurn(
  turnEl: HTMLElement,
  scrollContainer: HTMLElement,
  excerpt: string
): SelectionRect[] | null {
  const cleaned = excerpt.replace(/…+$/, '');
  const needle = normalizeWhitespace(cleaned);
  if (!needle) return null;

  const { haystack, segments } = buildAssistantHaystack(turnEl);
  if (!haystack) return null;

  const match = locateMatchRange(haystack, needle);
  if (!match) return null;

  const [matchStart, matchEnd] = match;
  const scRect = scrollContainer.getBoundingClientRect();
  const originX = scRect.left + scrollContainer.clientLeft - scrollContainer.scrollLeft;
  const originY = scRect.top + scrollContainer.clientTop - scrollContainer.scrollTop;

  const rawRects: SelectionRect[] = [];
  const scratchRange = document.createRange();

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.end <= matchStart) continue;
    if (seg.start >= matchEnd) break;

    if (seg.kind === 'math') {
      const r = seg.el.getBoundingClientRect();
      const clipped = clipRectToPreAncestor(r, seg.el);
      if (clipped) {
        rawRects.push({
          left: clipped.left - originX,
          top: clipped.top - originY,
          right: clipped.right - originX,
          bottom: clipped.bottom - originY,
          width: clipped.width,
          height: clipped.height,
        });
      }
      continue;
    }

    const localStart = Math.max(0, matchStart - seg.start);
    const localEnd = Math.min(seg.charOffsets.length - 1, matchEnd - seg.start - 1);
    if (localEnd < localStart) continue;

    const startOffset = seg.charOffsets[localStart]!;
    const endOffset = seg.charOffsets[localEnd]! + 1;
    if (endOffset <= startOffset) continue;

    try {
      scratchRange.setStart(seg.node, startOffset);
      scratchRange.setEnd(seg.node, Math.min(endOffset, seg.node.nodeValue?.length ?? endOffset));
    } catch {
      continue;
    }

    const clientRects = scratchRange.getClientRects();
    for (let j = 0; j < clientRects.length; j++) {
      const dr = clientRects[j]!;
      const clipped = clipRectToPreAncestor(dr, seg.node.parentElement);
      if (!clipped) continue;
      rawRects.push({
        left: clipped.left - originX,
        top: clipped.top - originY,
        right: clipped.right - originX,
        bottom: clipped.bottom - originY,
        width: clipped.width,
        height: clipped.height,
      });
    }
  }

  const merged = mergeSelectionLineRects(rawRects);
  return merged.length > 0 ? merged : null;
}

const QUOTE_PILL_PAD_X = 2.5;
const QUOTE_PILL_PAD_Y = 1;

/**
 * Mounts rounded transient highlight pills over the matched quote excerpt inside `scrollContainer`.
 * Returns an idempotent cleanup callback.
 */
export function showQuoteHighlightOverlay(
  scrollContainer: HTMLElement,
  rects: readonly SelectionRect[],
  durationMs = 1850
): () => void {
  const existing = scrollContainer.querySelectorAll('.quote-jump-highlight-layer');
  existing.forEach((node) => node.remove());

  if (rects.length === 0) return () => {};

  const layer = document.createElement('div');
  layer.className = 'quote-jump-highlight-layer';
  layer.setAttribute('aria-hidden', 'true');
  layer.setAttribute('data-pangu-ignore', '');

  for (let i = 0; i < rects.length; i++) {
    const r = rects[i]!;
    const pill = document.createElement('div');
    pill.className = 'quote-jump-highlight-pill';
    const left = Math.round((r.left - QUOTE_PILL_PAD_X) * 100) / 100;
    const top = Math.round((r.top - QUOTE_PILL_PAD_Y) * 100) / 100;
    const width = Math.round((r.width + QUOTE_PILL_PAD_X * 2) * 100) / 100;
    const height = Math.round((r.height + QUOTE_PILL_PAD_Y * 2) * 100) / 100;
    pill.style.left = `${left}px`;
    pill.style.top = `${top}px`;
    pill.style.width = `${width}px`;
    pill.style.height = `${height}px`;
    layer.appendChild(pill);
  }

  scrollContainer.appendChild(layer);

  let cleaned = false;
  let timer = 0;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (timer !== 0) {
      window.clearTimeout(timer);
      timer = 0;
    }
    layer.remove();
  };

  timer = window.setTimeout(cleanup, durationMs);
  return cleanup;
}
