import { needsPanguBoundarySpace, panguSpacing } from '@quiet-agent/core';

/**
 * High-performance, incremental DOM Pangu auto-spacing engine.
 *
 * Performance guarantees:
 * - Zero `getComputedStyle` / `getBoundingClientRect` calls (zero layout thrashing).
 * - O(1) tag/attribute/class checks with `TreeWalker` `FILTER_REJECT` to skip entire
 *   code/math/SVG/input subtrees in a single check.
 * - Incremental dirty-node queues coalesced via `requestAnimationFrame` (max 1 pass/frame).
 * - 4ms frame time-slicing budget so even mounting a massive 3,000-node history never drops frames.
 * - `WeakMap<Text, TextNodeState>` tracks raw/formatted pairs with zero memory leaks and
 *   supports instant, lossless restoration when the user toggles the feature off.
 */

interface TextNodeState {
  raw: string;
  formatted: string;
}

const IGNORED_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'TEXTAREA',
  'INPUT',
  'SELECT',
  'OPTION',
  'CODE',
  'PRE',
  'KBD',
  'SAMP',
  'VAR',
  'SVG',
  'MATH',
  'CANVAS',
  'IFRAME',
  'AUDIO',
  'VIDEO',
  'OBJECT',
  'EMBED',
]);

const IGNORED_CLASSES = [
  'katex',
  'mermaid',
  'mermaid-source',
  'mermaid-svg-wrap',
  'code-card',
  'ws-create-path',
  'trace-target-pill',
  'trace-target-cmd',
  'trace-tool-output',
  'trace-reasoning-card',
  'trace-full-cmd',
  'approval-code-preview',
  'approval-diff-box',
  'approval-cmd',
  'ext-link-url-box',
  'trusted-domain-chip',
  'rule-tool-name',
  'office-caret-mirror',
  'is-streaming',
  'stream-chunk',
] as const;
const IGNORED_CLASS_SET = new Set<string>(IGNORED_CLASSES);

const PROSE_BLOCK_TAGS = new Set([
  'P',
  'LI',
  'TD',
  'TH',
  'BLOCKQUOTE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'DD',
  'DT',
  'FIGCAPTION',
]);

const INLINE_PHRASING_TAGS = new Set([
  'STRONG',
  'B',
  'EM',
  'I',
  'A',
  'CODE',
  'MARK',
  'DEL',
  'S',
  'U',
  'KBD',
  'SPAN',
  'SMALL',
  'SUB',
  'SUP',
]);

const FRAME_BUDGET_MS = 4;
const MICROTASK_TEXT_BUDGET_MS = 2;
const BUDGET_CHECK_STRIDE = 64;

const nodeState = new WeakMap<Text, TextNodeState>();

function isIgnoredElement(el: Element): boolean {
  if (IGNORED_TAGS.has(el.tagName)) return true;

  if (el.hasAttribute('data-pangu-ignore')) return true;

  const ce = el.getAttribute('contenteditable');
  if (ce !== null && ce !== 'false') return true;

  const classList = el.classList;
  if (classList.length > 0) {
    for (let i = 0; i < classList.length; i++) {
      if (IGNORED_CLASS_SET.has(classList[i]!)) return true;
    }
  }

  return false;
}

function isInsideIgnoredAncestor(node: Node, root: Node): boolean {
  let cur: Element | null =
    node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  while (cur && cur !== root) {
    if (isIgnoredElement(cur)) return true;
    cur = cur.parentElement;
  }
  return false;
}

function isWhitespaceCode(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0xa0;
}

function getFirstEdgeCharCode(node: Node): number {
  let cur: Node | null = node;
  let depth = 0;
  while (cur && depth < 6) {
    if (cur.nodeType === Node.TEXT_NODE) {
      const text = cur.nodeValue;
      if (text && text.length > 0) {
        return text.charCodeAt(0);
      }
      return 0;
    }
    cur = cur.firstChild;
    depth++;
  }
  return 0;
}

function getLastEdgeCharCode(node: Node): number {
  let cur: Node | null = node;
  let depth = 0;
  while (cur && depth < 6) {
    if (cur.nodeType === Node.TEXT_NODE) {
      const text = cur.nodeValue;
      if (text && text.length > 0) {
        return text.charCodeAt(text.length - 1);
      }
      return 0;
    }
    cur = cur.lastChild;
    depth++;
  }
  return 0;
}

function formatTextNode(textNode: Text): void {
  const current = textNode.nodeValue;
  if (!current || current.length === 0) return;

  const existing = nodeState.get(textNode);
  const raw = existing && current === existing.formatted ? existing.raw : current;

  let next = panguSpacing(raw);

  // Safe inline boundary spacing inside prose containers (e.g. `使用<code>React</code>构建`)
  const parent = textNode.parentElement;
  if (next.length > 0 && parent && PROSE_BLOCK_TAGS.has(parent.tagName)) {
    const firstCode = next.charCodeAt(0);
    if (!isWhitespaceCode(firstCode)) {
      const prev = textNode.previousSibling;
      if (
        prev &&
        prev.nodeType === Node.ELEMENT_NODE &&
        INLINE_PHRASING_TAGS.has((prev as Element).tagName) &&
        !(prev as Element).hasAttribute('data-pangu-ignore')
      ) {
        const prevLast = getLastEdgeCharCode(prev);
        if (prevLast !== 0 && !isWhitespaceCode(prevLast) && needsPanguBoundarySpace(prevLast, firstCode)) {
          next = ` ${next}`;
        }
      }
    }

    const lastCode = next.charCodeAt(next.length - 1);
    if (!isWhitespaceCode(lastCode)) {
      const nextSib = textNode.nextSibling;
      if (
        nextSib &&
        nextSib.nodeType === Node.ELEMENT_NODE &&
        INLINE_PHRASING_TAGS.has((nextSib as Element).tagName) &&
        !(nextSib as Element).hasAttribute('data-pangu-ignore')
      ) {
        const nextFirst = getFirstEdgeCharCode(nextSib);
        if (nextFirst !== 0 && !isWhitespaceCode(nextFirst) && needsPanguBoundarySpace(lastCode, nextFirst)) {
          next = `${next} `;
        }
      }
    }
  }

  if (next !== current) {
    if (next === raw) {
      nodeState.delete(textNode);
    } else {
      nodeState.set(textNode, { raw, formatted: next });
    }
    textNode.nodeValue = next;
  } else if (existing && next === raw) {
    nodeState.delete(textNode);
  }
}

function createTextWalker(root: Node): TreeWalker {
  return document.createTreeWalker(
    root,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode(node: Node): number {
        if (node.nodeType === Node.ELEMENT_NODE) {
          return isIgnoredElement(node as Element)
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    }
  );
}

function restoreSubtree(root: Node): void {
  const walker = createTextWalker(root);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const textNode = node as Text;
    const state = nodeState.get(textNode);
    if (state) {
      if (textNode.nodeValue === state.formatted) {
        textNode.nodeValue = state.raw;
      }
      nodeState.delete(textNode);
    }
  }
}

/**
 * Installs automatic Pangu spacing on `root` (defaults to `document.body`).
 * Returns a cleanup function that stops observation and restores all modified
 * text nodes back to their original raw values.
 */
export function installPanguDomAutoSpacing(root: Element = document.body): () => void {
  let disposed = false;
  let rafId = 0;

  const dirtyTextNodes = new Set<Text>();
  const dirtyElements = new Set<Element>();
  let activeWalker: TreeWalker | null = null;

  const enqueueInlineNeighbors = (node: Node) => {
    const parent = node.parentElement;
    if (!parent || !PROSE_BLOCK_TAGS.has(parent.tagName)) return;
    if (node.previousSibling && node.previousSibling.nodeType === Node.TEXT_NODE) {
      dirtyTextNodes.add(node.previousSibling as Text);
    }
    if (node.nextSibling && node.nextSibling.nodeType === Node.TEXT_NODE) {
      dirtyTextNodes.add(node.nextSibling as Text);
    }
  };

  const scheduleFlush = () => {
    if (disposed || rafId !== 0) return;
    rafId = requestAnimationFrame(flush);
  };

  const flushDirtyTextNodes = (budgetMs: number): boolean => {
    if (dirtyTextNodes.size === 0) return false;
    const startTime = performance.now();
    let processed = 0;
    for (const textNode of dirtyTextNodes) {
      dirtyTextNodes.delete(textNode);
      if (!textNode.isConnected) continue;
      if (!isInsideIgnoredAncestor(textNode, root)) {
        formatTextNode(textNode);
      }
      processed++;
      if ((processed & (BUDGET_CHECK_STRIDE - 1)) === 0) {
        if (performance.now() - startTime >= budgetMs) {
          return true;
        }
      }
    }
    return false;
  };

  const flush = () => {
    rafId = 0;
    if (disposed) return;

    const startTime = performance.now();
    let processed = 0;
    let yielded = flushDirtyTextNodes(FRAME_BUDGET_MS);

    // 2. Process mounted subtrees with frame time-slicing
    if (!yielded) {
      while (activeWalker || dirtyElements.size > 0) {
        if (activeWalker && !activeWalker.root.isConnected) {
          activeWalker = null;
        }
        if (!activeWalker) {
          const iter = dirtyElements.values().next();
          if (iter.done) break;
          const el = iter.value;
          dirtyElements.delete(el);
          if (!el.isConnected || isInsideIgnoredAncestor(el, root)) {
            continue;
          }
          activeWalker = createTextWalker(el);
        }

        let node: Node | null;
        while ((node = activeWalker.nextNode())) {
          formatTextNode(node as Text);
          processed++;
          if ((processed & (BUDGET_CHECK_STRIDE - 1)) === 0) {
            if (performance.now() - startTime >= FRAME_BUDGET_MS) {
              yielded = true;
              break;
            }
          }
        }

        if (yielded) break;
        activeWalker = null;
      }
    }

    // Discard self-generated characterData mutations from our synchronous writes above
    observer.takeRecords();

    if (yielded || dirtyTextNodes.size > 0 || dirtyElements.size > 0 || activeWalker !== null) {
      scheduleFlush();
    }
  };

  const observer = new MutationObserver((records) => {
    if (disposed) return;
    let hasDirtyText = false;

    for (let i = 0; i < records.length; i++) {
      const rec = records[i]!;
      if (rec.type === 'characterData') {
        const target = rec.target;
        if (target.nodeType === Node.TEXT_NODE) {
          const textNode = target as Text;
          const state = nodeState.get(textNode);
          if (state && textNode.nodeValue === state.formatted) {
            continue;
          }
          const parent = textNode.parentElement;
          if (parent && isInsideIgnoredAncestor(parent, root)) {
            continue;
          }
          dirtyTextNodes.add(textNode);
          // If an inline phrasing element's text changed (e.g. streaming inside <strong> or <code>),
          // re-check its immediate sibling text nodes for boundary spacing.
          if (parent && INLINE_PHRASING_TAGS.has(parent.tagName)) {
            enqueueInlineNeighbors(parent);
          }
          hasDirtyText = true;
        }
      } else if (rec.type === 'childList') {
        const added = rec.addedNodes;
        for (let j = 0; j < added.length; j++) {
          const addedNode = added[j]!;
          if (addedNode.nodeType === Node.TEXT_NODE) {
            if (!isInsideIgnoredAncestor(addedNode, root)) {
              dirtyTextNodes.add(addedNode as Text);
              hasDirtyText = true;
            }
          } else if (addedNode.nodeType === Node.ELEMENT_NODE) {
            const el = addedNode as Element;
            if (isIgnoredElement(el) || isInsideIgnoredAncestor(el, root)) {
              continue;
            }
            dirtyElements.add(el);
            if (INLINE_PHRASING_TAGS.has(el.tagName)) {
              enqueueInlineNeighbors(el);
              hasDirtyText = true;
            }
          }
        }
      }
    }

    if (hasDirtyText) {
      flushDirtyTextNodes(MICROTASK_TEXT_BUDGET_MS);
      observer.takeRecords();
    }

    if (dirtyTextNodes.size > 0 || dirtyElements.size > 0 || activeWalker !== null) {
      scheduleFlush();
    }
  });

  // Initial pass over existing DOM (time-sliced via the same flush pipeline)
  dirtyElements.add(root);
  flush();

  observer.observe(root, {
    childList: true,
    subtree: true,
    characterData: true,
  });

  return () => {
    disposed = true;
    if (rafId !== 0) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    observer.disconnect();
    dirtyTextNodes.clear();
    dirtyElements.clear();
    activeWalker = null;
    restoreSubtree(root);
  };
}
