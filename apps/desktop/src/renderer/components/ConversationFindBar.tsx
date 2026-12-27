import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import type { ChatTurn } from '../data/seedData';

interface ConversationFindBarProps {
  open: boolean;
  focusTick: number;
  turns: readonly ChatTurn[];
  stageScrollRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  onEnsureTurnHydrated: (turnIdx: number) => boolean;
  onHighlightTurn: (turnId: string) => void;
}

interface HighlightRegistryLike {
  set: (name: string, highlight: unknown) => void;
  delete: (name: string) => void;
}

type HighlightCtorLike = new (...ranges: Range[]) => unknown;

function getCssHighlights(): { registry: HighlightRegistryLike; HighlightCtor: HighlightCtorLike } | null {
  if (typeof window === 'undefined' || typeof CSS === 'undefined') return null;
  const registry = (CSS as unknown as { highlights?: HighlightRegistryLike }).highlights;
  const HighlightCtor = (window as unknown as { Highlight?: HighlightCtorLike }).Highlight;
  if (!registry || !HighlightCtor) return null;
  return { registry, HighlightCtor };
}

function clearFindHighlights(): void {
  const api = getCssHighlights();
  if (!api) return;
  api.registry.delete('conv-find');
  api.registry.delete('conv-find-active');
}

function countOccurrences(haystack: string, needleLower: string): number {
  if (!haystack || !needleLower) return 0;
  const lower = haystack.toLowerCase();
  let count = 0;
  let pos = 0;
  while (pos <= lower.length - needleLower.length) {
    const idx = lower.indexOf(needleLower, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needleLower.length;
  }
  return count;
}

function collectTurnSearchableText(turn: ChatTurn): string {
  const parts: string[] = [];
  if (turn.userText) parts.push(turn.userText);
  if (turn.blocks) {
    for (const block of turn.blocks) {
      if (block.kind === 'prose' && block.text) {
        parts.push(block.text);
      } else if (block.kind === 'trace') {
        if (block.summary) parts.push(block.summary);
        for (const step of block.steps) {
          if (step.label) parts.push(step.label);
          if (step.detail) parts.push(step.detail);
        }
      }
    }
  }
  if (turn.questions?.length) {
    for (const q of turn.questions) {
      if (q.spec.title) parts.push(q.spec.title);
      if (q.spec.description) parts.push(q.spec.description);
      if (q.resolution?.answers?.length) {
        for (const a of q.resolution.answers) {
          if (a.question) parts.push(a.question);
          if (a.selectedOptions.length > 0) parts.push(a.selectedOptions.join(' '));
          if (a.customText) parts.push(a.customText);
        }
      }
      if (q.resolution?.note) parts.push(q.resolution.note);
    }
  }
  if (turn.todoList?.items?.length) {
    for (const item of turn.todoList.items) {
      if (item.title) parts.push(item.title);
      if (item.note) parts.push(item.note);
    }
  }
  if (!turn.blocks) {
    if (turn.proseParagraphs?.length) parts.push(turn.proseParagraphs.join('\n'));
    if (turn.proseHeading) parts.push(turn.proseHeading);
    if (turn.proseBullets?.length) {
      parts.push(turn.proseBullets.map((b) => `${b.bold} ${b.body}`).join('\n'));
    }
    if (turn.streamChunks?.length) parts.push(turn.streamChunks.join(''));
    if (turn.codeBlock?.code) parts.push(turn.codeBlock.code);
    if (turn.table) {
      parts.push(turn.table.headers.join(' '));
      for (const row of turn.table.rows) {
        parts.push(row.join(' '));
      }
    }
    if (turn.traceSteps?.length) {
      for (const step of turn.traceSteps) {
        if (step.label) parts.push(step.label);
        if (step.detail) parts.push(step.detail);
      }
    }
  }
  return parts.join('\n');
}

const SKIP_SELECTOR =
  '.msg-actions, .user-bubble-actions, .user-bubble-expand-btn, .conv-find-bar, .turn-deferred, script, style';

interface FindMatchEntry {
  turnId: string;
  turnIdx: number;
  range: Range | null;
}

function collectDomRangesByTurn(
  root: HTMLElement,
  needleLower: string
): Map<string, Range[]> {
  const byTurn = new Map<string, Range[]>();
  const needleLen = needleLower.length;
  if (needleLen === 0) return byTurn;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT;
      if (!node.nodeValue || node.nodeValue.length < needleLen) return NodeFilter.FILTER_SKIP;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    const text = textNode.nodeValue ?? '';
    const lower = text.toLowerCase();
    let pos = 0;
    const turnEl = textNode.parentElement?.closest<HTMLElement>('.turn[data-turn-id]');
    const turnId = turnEl?.dataset.turnId;
    if (turnId) {
      while (pos <= lower.length - needleLen) {
        const idx = lower.indexOf(needleLower, pos);
        if (idx === -1) break;
        const range = document.createRange();
        range.setStart(textNode, idx);
        range.setEnd(textNode, idx + needleLen);
        let list = byTurn.get(turnId);
        if (!list) {
          list = [];
          byTurn.set(turnId, list);
        }
        list.push(range);
        pos = idx + needleLen;
      }
    }
    current = walker.nextNode();
  }

  return byTurn;
}

/**
 * Quiet floating find-in-conversation bar (`⌘F` / `Ctrl+F`).
 * Uses CSS Custom Highlight API (`CSS.highlights`) so React text nodes, KaTeX,
 * and streaming Markdown are NEVER mutated.
 */
export const ConversationFindBar = memo(function ConversationFindBar({
  open,
  focusTick,
  turns,
  stageScrollRef,
  onClose,
  onEnsureTurnHydrated,
  onHighlightTurn,
}: ConversationFindBarProps) {
  const [rawQuery, setRawQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const [scanTick, setScanTick] = useState(0);
  const [matches, setMatches] = useState<FindMatchEntry[]>([]);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const pendingScrollRef = useRef(false);

  // Focus & select input whenever opened or re-triggered via Mod+F
  useEffect(() => {
    if (!open) {
      clearFindHighlights();
      return;
    }
    const raf = requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        el.focus({ preventScroll: true });
        el.select();
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [open, focusTick]);

  // Clear highlights on unmount
  useEffect(() => {
    return () => {
      clearFindHighlights();
    };
  }, []);

  // Gentle 60ms debounce for large conversations
  useEffect(() => {
    if (!rawQuery) {
      setDebouncedQuery('');
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedQuery(rawQuery);
    }, 60);
    return () => clearTimeout(timer);
  }, [rawQuery]);

  const turnTextCounts = useMemo(() => {
    const needle = debouncedQuery.trim().toLowerCase();
    if (!open || !needle) return new Map<string, number>();
    const map = new Map<string, number>();
    for (const turn of turns) {
      const count = countOccurrences(collectTurnSearchableText(turn), needle);
      if (count > 0) map.set(turn.id, count);
    }
    return map;
  }, [open, debouncedQuery, turns]);

  const isAnyStreaming = useMemo(() => turns.some((t) => t.status === 'streaming'), [turns]);

  // Build match list combining live DOM Ranges with JS counts for deferred/collapsed turns.
  // Throttle re-scans to 200ms while streaming so live token updates never thrash the DOM walker.
  useEffect(() => {
    const needle = debouncedQuery.trim().toLowerCase();
    if (!open || !needle) {
      setMatches([]);
      setActiveIdx(0);
      clearFindHighlights();
      return;
    }

    const runScan = () => {
      const sc = stageScrollRef.current;
      const streamRoot = sc?.querySelector<HTMLElement>('#chatStream') ?? sc;
      const domByTurn = streamRoot
        ? collectDomRangesByTurn(streamRoot, needle)
        : new Map<string, Range[]>();

      const nextMatches: FindMatchEntry[] = [];
      for (let i = 0; i < turns.length; i++) {
        const turn = turns[i]!;
        const domRanges = domByTurn.get(turn.id);
        if (domRanges && domRanges.length > 0) {
          for (const range of domRanges) {
            nextMatches.push({ turnId: turn.id, turnIdx: i, range });
          }
        } else {
          const jsCount = turnTextCounts.get(turn.id) ?? 0;
          for (let k = 0; k < jsCount; k++) {
            nextMatches.push({ turnId: turn.id, turnIdx: i, range: null });
          }
        }
      }

      setMatches(nextMatches);
      setActiveIdx((cur) => {
        if (nextMatches.length === 0) return 0;
        return Math.min(cur, nextMatches.length - 1);
      });
    };

    if (!isAnyStreaming) {
      runScan();
      return;
    }
    const timer = window.setTimeout(runScan, 200);
    return () => window.clearTimeout(timer);
  }, [open, debouncedQuery, turns, turnTextCounts, stageScrollRef, scanTick, isAnyStreaming]);

  // Reset active match to 0 and scroll to it when the user changes the query or re-opens
  useEffect(() => {
    if (!open || !debouncedQuery.trim()) return;
    setActiveIdx(0);
    pendingScrollRef.current = true;
  }, [open, debouncedQuery]);

  // Apply CSS Custom Highlights and scroll the active match into the safe reading area
  const scrollMatchIntoView = useCallback(
    (entry: FindMatchEntry) => {
      const sc = stageScrollRef.current;
      if (!sc) return;

      const topbarH =
        parseInt(getComputedStyle(document.documentElement).getPropertyValue('--topbar-height'), 10) ||
        44;
      const scRect = sc.getBoundingClientRect();
      const dockEl =
        document.getElementById('composerIsland') ?? document.getElementById('composerDock');
      const dockTop = dockEl ? dockEl.getBoundingClientRect().top : scRect.bottom - 180;
      const safeTop = scRect.top + topbarH + 48;
      const safeBottom = Math.min(scRect.bottom - 36, dockTop - 36);

      if (entry.range) {
        const rect = entry.range.getBoundingClientRect();
        if (rect.height > 0 && (rect.top < safeTop || rect.bottom > safeBottom)) {
          const desiredY = safeTop + Math.max(0, (safeBottom - safeTop) * 0.35);
          const nextTop = Math.max(0, sc.scrollTop + (rect.top - desiredY));
          sc.scrollTo({ top: nextTop, behavior: 'smooth' });
        }
        return;
      }

      const turnEl = sc.querySelector<HTMLElement>(
        `.turn[data-turn-id="${CSS.escape(entry.turnId)}"]`
      );
      if (turnEl) {
        const rect = turnEl.getBoundingClientRect();
        const nextTop = Math.max(0, sc.scrollTop + (rect.top - safeTop));
        sc.scrollTo({ top: nextTop, behavior: 'smooth' });
        onHighlightTurn(entry.turnId);
      }
    },
    [stageScrollRef, onHighlightTurn]
  );

  useEffect(() => {
    if (!open || matches.length === 0) {
      clearFindHighlights();
      return;
    }

    const safeIdx = Math.max(0, Math.min(activeIdx, matches.length - 1));
    const active = matches[safeIdx]!;

    // Ensure deferred turns hydrate before highlighting/scrolling
    if (!active.range) {
      const didHydrate = onEnsureTurnHydrated(active.turnIdx);
      if (didHydrate) {
        const raf = requestAnimationFrame(() => {
          setScanTick((t) => t + 1);
        });
        return () => cancelAnimationFrame(raf);
      }
    }

    const api = getCssHighlights();
    if (api) {
      const allRanges: Range[] = [];
      for (const m of matches) {
        if (m.range) allRanges.push(m.range);
      }
      if (allRanges.length > 0) {
        api.registry.set('conv-find', new api.HighlightCtor(...allRanges));
      } else {
        api.registry.delete('conv-find');
      }
      if (active.range) {
        api.registry.set('conv-find-active', new api.HighlightCtor(active.range));
      } else {
        api.registry.delete('conv-find-active');
      }
    }

    if (pendingScrollRef.current) {
      pendingScrollRef.current = false;
      scrollMatchIntoView(active);
    }
  }, [open, matches, activeIdx, onEnsureTurnHydrated, scrollMatchIntoView]);

  const stepMatch = (delta: 1 | -1) => {
    if (matches.length === 0) return;
    pendingScrollRef.current = true;
    setActiveIdx((cur) => (cur + delta + matches.length) % matches.length);
  };

  if (!open) return null;

  const hasQuery = rawQuery.trim().length > 0;
  const displayCount =
    matches.length > 0
      ? `${Math.min(activeIdx + 1, matches.length)} / ${matches.length}`
      : hasQuery && debouncedQuery.trim()
        ? '无匹配'
        : '';

  return (
    <div
      className="conv-find-bar elevated-popover"
      role="search"
      aria-label="在当前对话中查找"
      onClick={(e) => e.stopPropagation()}
    >
      <Search size={13.5} strokeWidth={1.6} className="conv-find-ico" aria-hidden="true" />
      <input
        ref={inputRef}
        type="text"
        className="conv-find-input"
        value={rawQuery}
        placeholder="在当前对话中查找…"
        aria-label="查找关键词"
        onChange={(e) => setRawQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          } else if (e.key === 'Enter') {
            e.preventDefault();
            stepMatch(e.shiftKey ? -1 : 1);
          }
        }}
      />
      {rawQuery && (
        <button
          type="button"
          className="conv-find-btn"
          title="清空"
          aria-label="清空查找关键词"
          onClick={() => {
            setRawQuery('');
            setDebouncedQuery('');
            inputRef.current?.focus({ preventScroll: true });
          }}
        >
          <X size={12} strokeWidth={1.8} />
        </button>
      )}
      {displayCount && <span className="conv-find-count mono">{displayCount}</span>}
      <div className="conv-find-nav">
        <button
          type="button"
          className="conv-find-btn"
          disabled={matches.length === 0}
          title="上一处 (Shift+Enter)"
          aria-label="上一处匹配"
          onClick={() => stepMatch(-1)}
        >
          <ChevronUp size={13.5} strokeWidth={1.7} />
        </button>
        <button
          type="button"
          className="conv-find-btn"
          disabled={matches.length === 0}
          title="下一处 (Enter)"
          aria-label="下一处匹配"
          onClick={() => stepMatch(1)}
        >
          <ChevronDown size={13.5} strokeWidth={1.7} />
        </button>
      </div>
      <span className="conv-find-sep" aria-hidden="true" />
      <button
        type="button"
        className="conv-find-btn"
        title="关闭查找 (Esc)"
        aria-label="关闭查找栏"
        onClick={onClose}
      >
        <X size={13.5} strokeWidth={1.7} />
      </button>
    </div>
  );
});
