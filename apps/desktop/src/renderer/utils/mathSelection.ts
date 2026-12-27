/**
 * Global atomic selection & single-line Markdown LaTeX copy support for KaTeX formulas.
 *
 * - Visually highlights every selected `[data-math-tex]` formula as ONE clean solid rectangle
 *   (`.math-selected`), eliminating Chromium's jagged per-glyph KaTeX selection fragments.
 * - Intercepts `copy` whenever the active selection intersects any `[data-math-tex]` node and
 *   writes clean single-line Markdown LaTeX (`$...$` / `$$...$$`) seamlessly mixed with prose.
 */

export function formatMathForCopy(tex: string, display: 'inline' | 'block'): string {
  const singleLine = tex
    .replace(/\r?\n/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return display === 'block' ? `$$${singleLine}$$` : `$${singleLine}$`;
}

function closestMathEl(node: Node | null): HTMLElement | null {
  if (!node) return null;
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return el?.closest<HTMLElement>('[data-math-tex]') ?? null;
}

const SKIP_COPY_SELECTOR = 'button, .code-header, .mermaid-header, .math-copy-btn, .katex-mathml';
const BLOCK_TAGS = new Set([
  'P',
  'DIV',
  'SECTION',
  'ARTICLE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'LI',
  'BLOCKQUOTE',
  'PRE',
  'TR',
]);

function serializeFragmentToMarkdownText(root: Node): string {
  const walk = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      return node.nodeValue ?? '';
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return '';
    }

    const el = node as HTMLElement;
    if (el.matches(SKIP_COPY_SELECTOR)) {
      return '';
    }

    const tex = el.getAttribute('data-math-tex');
    if (tex !== null) {
      const display = el.getAttribute('data-math-display') === 'block' ? 'block' : 'inline';
      return formatMathForCopy(tex, display);
    }

    if (el.tagName === 'BR') {
      return '\n';
    }

    // Preserve line breaks inside HighlightedCode (`.code-line` or block spans inside `<pre>`)
    if (el.tagName === 'PRE') {
      const lineSpans = Array.from(el.children);
      if (lineSpans.length > 0 && lineSpans.every((c) => c.tagName === 'SPAN')) {
        return lineSpans
          .map((s) => (s.textContent === '\u00a0' ? '' : (s.textContent ?? '')))
          .join('\n');
      }
      return el.textContent ?? '';
    }

    let acc = '';
    const children = Array.from(el.childNodes);
    for (let i = 0; i < children.length; i++) {
      const child = children[i]!;
      const piece = walk(child);
      if (!piece) continue;

      const isChildBlock =
        child.nodeType === Node.ELEMENT_NODE &&
        (BLOCK_TAGS.has((child as HTMLElement).tagName) ||
          (child as HTMLElement).getAttribute('data-math-display') === 'block');

      if (acc && isChildBlock && !acc.endsWith('\n')) {
        acc += '\n';
      }
      acc += piece;
      if (isChildBlock && i < children.length - 1 && !acc.endsWith('\n')) {
        acc += '\n';
      }
    }
    return acc;
  };

  return walk(root)
    .replace(/\u00a0/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function selectionIntersectsMath(sel: Selection): boolean {
  if (sel.isCollapsed || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  if (closestMathEl(range.startContainer) || closestMathEl(range.endContainer)) {
    return true;
  }
  const common = range.commonAncestorContainer;
  const scopeEl =
    common.nodeType === Node.ELEMENT_NODE ? (common as Element) : common.parentElement;
  if (!scopeEl) return false;
  return Array.from(scopeEl.querySelectorAll('[data-math-tex]')).some((el) => {
    try {
      return sel.containsNode(el, true);
    } catch {
      return false;
    }
  });
}

export function getSelectedTextForCopy(sel?: Selection | null): string {
  const activeSel = sel ?? (typeof window !== 'undefined' ? window.getSelection() : null);
  if (!activeSel || activeSel.isCollapsed || activeSel.rangeCount === 0) {
    return '';
  }

  const range = activeSel.getRangeAt(0);
  const startMath = closestMathEl(range.startContainer);
  const endMath = closestMathEl(range.endContainer);

  if (startMath && startMath === endMath) {
    const tex = startMath.getAttribute('data-math-tex') ?? '';
    const display = startMath.getAttribute('data-math-display') === 'block' ? 'block' : 'inline';
    return formatMathForCopy(tex, display);
  }

  if (selectionIntersectsMath(activeSel)) {
    const expanded = range.cloneRange();
    if (startMath) expanded.setStartBefore(startMath);
    if (endMath) expanded.setEndAfter(endMath);

    const container = document.createElement('div');
    container.appendChild(expanded.cloneContents());
    const serialized = serializeFragmentToMarkdownText(container);
    if (serialized) return serialized;
  }

  return activeSel.toString();
}

export function installMathSelectionHandlers(): () => void {
  let highlightedEls: HTMLElement[] = [];
  let selectionRafId = 0;

  const clearHighlights = () => {
    for (const el of highlightedEls) {
      el.classList.remove('math-selected');
    }
    highlightedEls = [];
  };

  const runSelectionScan = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      if (highlightedEls.length > 0) clearHighlights();
      return;
    }

    const range = sel.getRangeAt(0);
    const common = range.commonAncestorContainer;
    const directMath = closestMathEl(common);
    const nextHighlighted: HTMLElement[] = [];

    if (directMath) {
      nextHighlighted.push(directMath);
    } else {
      const scopeEl =
        common.nodeType === Node.ELEMENT_NODE ? (common as Element) : common.parentElement;
      if (scopeEl && scopeEl.querySelector('[data-math-tex]')) {
        const candidates = scopeEl.querySelectorAll<HTMLElement>('[data-math-tex]');
        for (const el of candidates) {
          try {
            if (sel.containsNode(el, true)) {
              nextHighlighted.push(el);
            }
          } catch {
            // ignore detached nodes
          }
        }
      }
    }

    const nextSet = new Set(nextHighlighted);
    for (const prev of highlightedEls) {
      if (!nextSet.has(prev)) prev.classList.remove('math-selected');
    }
    for (const el of nextHighlighted) {
      el.classList.add('math-selected');
    }
    highlightedEls = nextHighlighted;
  };

  const onSelectionChange = () => {
    if (selectionRafId) return;
    selectionRafId = requestAnimationFrame(() => {
      selectionRafId = 0;
      runSelectionScan();
    });
  };

  const onCopy = (e: ClipboardEvent) => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !e.clipboardData) {
      return;
    }

    const range = sel.getRangeAt(0);
    const startMath = closestMathEl(range.startContainer);
    const endMath = closestMathEl(range.endContainer);

    // Fast path: selection is entirely inside a single formula
    if (startMath && startMath === endMath) {
      const tex = startMath.getAttribute('data-math-tex') ?? '';
      const display = startMath.getAttribute('data-math-display') === 'block' ? 'block' : 'inline';
      e.clipboardData.setData('text/plain', formatMathForCopy(tex, display));
      e.preventDefault();
      return;
    }

    // Check if the selection contains any math formula at all
    if (!selectionIntersectsMath(sel)) return;

    // Expand range boundaries to whole math elements so partial formulas are never broken
    const expanded = range.cloneRange();
    if (startMath) expanded.setStartBefore(startMath);
    if (endMath) expanded.setEndAfter(endMath);

    const container = document.createElement('div');
    container.appendChild(expanded.cloneContents());
    const serialized = serializeFragmentToMarkdownText(container);

    if (serialized) {
      e.clipboardData.setData('text/plain', serialized);
      e.preventDefault();
    }
  };

  const onDragStart = (e: DragEvent) => {
    // Formulas use `user-select: all`, so dragging after clicking a formula would otherwise
    // start a native Chromium selection drag (`WaylandDataDragController::StartSession`),
    // which can freeze window input under Linux Ozone Wayland (e.g. Electron 36 + KWin).
    const targetNode = e.target instanceof Node ? e.target : null;
    if (closestMathEl(targetNode)) {
      e.preventDefault();
      return;
    }
    const sel = window.getSelection();
    if (sel && selectionIntersectsMath(sel)) {
      e.preventDefault();
    }
  };

  document.addEventListener('selectionchange', onSelectionChange);
  document.addEventListener('copy', onCopy);
  document.addEventListener('dragstart', onDragStart, true);

  return () => {
    if (selectionRafId) {
      cancelAnimationFrame(selectionRafId);
      selectionRafId = 0;
    }
    clearHighlights();
    document.removeEventListener('selectionchange', onSelectionChange);
    document.removeEventListener('copy', onCopy);
    document.removeEventListener('dragstart', onDragStart, true);
  };
}
