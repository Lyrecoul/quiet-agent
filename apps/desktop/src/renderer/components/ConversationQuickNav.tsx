import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { ChatTurn } from '../data/seedData';
import { useSmoothWheelScroll } from '../hooks/useQuietScroll';

interface ConversationQuickNavProps {
  turns: readonly ChatTurn[];
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  onSelectTurn: (turnId: string) => void;
}

function deriveTurnNavLabel(turn: ChatTurn, index: number): string {
  const lines = turn.userText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length > 0) {
    return lines[0]!;
  }
  if (turn.attachments && turn.attachments.length > 0) {
    const first = turn.attachments[0]!.name;
    return turn.attachments.length > 1 ? `${first} +${turn.attachments.length - 1}` : first;
  }
  return `第 ${index + 1} 轮`;
}

function formatNavIndex(num: number, total: number): string {
  const pad = total >= 100 ? 3 : 2;
  return String(num).padStart(pad, '0');
}

/**
 * Right-edge quick navigation rail inspired by Paper-Editorial minimaps:
 * - Collapsed rail auto-samples ticks when conversations grow long so it never overflows.
 * - Expanded floating navigator uses translucent frosted glass, hidden scrollbar with edge fade,
 *   a gentle hemispherical arc curve, tabular indices, and jump-lock to prevent mid-scroll bounce.
 */
export const ConversationQuickNav = memo(function ConversationQuickNav({
  turns,
  scrollContainerRef,
  onSelectTurn,
}: ConversationQuickNavProps) {
  const [expanded, setExpanded] = useState(false);
  const [narrowStage, setNarrowStage] = useState(false);
  const [maxRailTicks, setMaxRailTicks] = useState(14);
  const [fadeTop, setFadeTop] = useState(false);
  const [fadeBottom, setFadeBottom] = useState(false);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(
    turns.length > 0 ? turns[turns.length - 1]!.id : null
  );

  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const jumpLockRef = useRef<{ targetId: string; expiresAt: number } | null>(null);
  const curveRafRef = useRef(0);
  const prevExpandedRef = useRef(false);
  const turnOffsetsRef = useRef<Array<{ id: string; top: number }>>([]);
  const cachedScrollHeightRef = useRef(0);
  const cachedTopbarHRef = useRef(44);
  const activeTurnIdRef = useRef<string | null>(
    turns.length > 0 ? turns[turns.length - 1]!.id : null
  );
  activeTurnIdRef.current = activeTurnId;
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
  const structuralKey = useMemo(
    () => turns.map((t) => `${t.id}:${t.status}`).join('|'),
    [turns]
  );

  useSmoothWheelScroll(listRef, { rebindKey: `${expanded}:${turns.length}` });

  const navItems = useMemo(
    () =>
      turns.map((turn, idx) => ({
        id: turn.id,
        index: idx + 1,
        label: deriveTurnNavLabel(turn, idx),
        streaming: turn.status === 'streaming',
      })),
    [turns]
  );

  const activeIndex = useMemo(() => {
    if (!activeTurnId) return Math.max(0, navItems.length - 1);
    const idx = navItems.findIndex((it) => it.id === activeTurnId);
    return idx >= 0 ? idx : Math.max(0, navItems.length - 1);
  }, [navItems, activeTurnId]);

  // Sample collapsed rail ticks evenly when turns exceed viewport budget so ticks never overflow
  const railTicks = useMemo(() => {
    const n = navItems.length;
    if (n <= maxRailTicks) {
      return navItems.map((it, idx) => ({
        turnId: it.id,
        label: `${formatNavIndex(it.index, n)} · ${it.label}`,
        streaming: it.streaming,
        rangeStart: idx,
        rangeEnd: idx,
      }));
    }
    const ticks: Array<{
      turnId: string;
      label: string;
      streaming: boolean;
      rangeStart: number;
      rangeEnd: number;
    }> = [];
    for (let i = 0; i < maxRailTicks; i++) {
      const rangeStart = Math.floor((i * n) / maxRailTicks);
      const nextStart = Math.floor(((i + 1) * n) / maxRailTicks);
      const rangeEnd = Math.max(rangeStart, nextStart - 1);
      const repIdx =
        i === maxRailTicks - 1
          ? n - 1
          : i === 0
            ? 0
            : Math.min(n - 1, Math.floor((rangeStart + rangeEnd) / 2));
      const rep = navItems[repIdx]!;
      const anyStreaming = navItems.slice(rangeStart, rangeEnd + 1).some((x) => x.streaming);
      ticks.push({
        turnId: rep.id,
        label: `${formatNavIndex(rep.index, n)} · ${rep.label}`,
        streaming: anyStreaming,
        rangeStart,
        rangeEnd,
      });
    }
    return ticks;
  }, [navItems, maxRailTicks]);

  const rebuildTurnOffsets = useCallback(() => {
    const sc = scrollContainerRef.current;
    if (!sc) return;
    const topbarH =
      parseInt(getComputedStyle(document.documentElement).getPropertyValue('--topbar-height'), 10) || 44;
    cachedTopbarHRef.current = topbarH;
    const scRectTop = sc.getBoundingClientRect().top;
    const scScrollTop = sc.scrollTop;
    const turnEls = sc.querySelectorAll<HTMLElement>('.turn[data-turn-id]');
    const next: Array<{ id: string; top: number }> = [];
    for (let i = 0; i < turnEls.length; i++) {
      const el = turnEls[i]!;
      const id = el.dataset.turnId;
      if (!id) continue;
      next.push({ id, top: el.getBoundingClientRect().top - scRectTop + scScrollTop });
    }
    turnOffsetsRef.current = next;
    cachedScrollHeightRef.current = sc.scrollHeight;
  }, [scrollContainerRef]);

  // Monitor stage dimensions for narrow hide and collapsed rail capacity
  useEffect(() => {
    const sc = scrollContainerRef.current;
    if (!sc) return;
    const applySize = (width: number, height: number) => {
      setNarrowStage(width < 560);
      const budget = Math.max(8, Math.min(16, Math.floor((height - 240) / 14)));
      setMaxRailTicks(budget);
    };
    const syncSize = () => {
      if (document.body.classList.contains('is-resizing')) return;
      applySize(sc.clientWidth, sc.clientHeight);
      rebuildTurnOffsets();
    };
    syncSize();
    window.addEventListener('qa-split-resize-end', syncSize);
    if (typeof ResizeObserver === 'undefined') {
      return () => {
        window.removeEventListener('qa-split-resize-end', syncSize);
      };
    }
    const ro = new ResizeObserver((entries) => {
      if (document.body.classList.contains('is-resizing')) return;
      const entry = entries[0];
      if (entry) {
        applySize(entry.contentRect.width, entry.contentRect.height);
      } else {
        applySize(sc.clientWidth, sc.clientHeight);
      }
      rebuildTurnOffsets();
    });
    ro.observe(sc);
    return () => {
      ro.disconnect();
      window.removeEventListener('qa-split-resize-end', syncSize);
    };
  }, [scrollContainerRef, rebuildTurnOffsets]);

  // Apply gentle hemispherical arc & top/bottom fade without React re-renders during scroll
  const applyHemisphereCurve = useCallback(() => {
    const list = listRef.current;
    if (!list) return;

    const maxScroll = Math.max(0, list.scrollHeight - list.clientHeight);
    setFadeTop(list.scrollTop > 4);
    setFadeBottom(maxScroll - list.scrollTop > 4);

    const listRect = list.getBoundingClientRect();
    if (listRect.height <= 0) return;
    const centerY = listRect.top + listRect.height / 2;
    const halfH = Math.max(1, listRect.height / 2);

    const buttons = list.querySelectorAll<HTMLButtonElement>('.quick-nav-item');
    const centersY: number[] = new Array(buttons.length);
    for (let i = 0; i < buttons.length; i++) {
      const rect = buttons[i]!.getBoundingClientRect();
      centersY[i] = rect.top + rect.height / 2;
    }
    for (let i = 0; i < buttons.length; i++) {
      const btn = buttons[i]!;
      const d = Math.max(-1, Math.min(1, (centersY[i]! - centerY) / halfH));
      const absD = Math.abs(d);
      // Gentle inward right-aligned curve (max ~12px) and mild depth scale — no text-blurring rotateX
      const shiftX = Math.pow(absD, 1.85) * 12;
      const scale = 1 - absD * 0.055;
      const opacity = 1 - Math.pow(absD, 2) * 0.34;
      btn.style.transform = `translate3d(${shiftX.toFixed(1)}px, 0, 0) scale(${scale.toFixed(3)})`;
      btn.style.opacity = opacity.toFixed(3);
    }
  }, []);

  const scheduleCurveUpdate = useCallback(() => {
    if (curveRafRef.current) return;
    curveRafRef.current = requestAnimationFrame(() => {
      curveRafRef.current = 0;
      applyHemisphereCurve();
    });
  }, [applyHemisphereCurve]);

  // Track which turn currently anchors the reading viewport (respecting jump-lock)
  const syncActiveTurn = useCallback(() => {
    const sc = scrollContainerRef.current;
    const curTurns = turnsRef.current;
    if (!sc || curTurns.length === 0) return;

    const lock = jumpLockRef.current;
    if (lock) {
      if (performance.now() < lock.expiresAt) {
        return;
      }
      jumpLockRef.current = null;
    }

    const distanceFromBottom = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
    if (distanceFromBottom <= 32) {
      const lastId = curTurns[curTurns.length - 1]!.id;
      if (lastId !== activeTurnIdRef.current) {
        activeTurnIdRef.current = lastId;
        setActiveTurnId(lastId);
      }
      return;
    }

    if (
      turnOffsetsRef.current.length === 0 ||
      sc.scrollHeight !== cachedScrollHeightRef.current
    ) {
      rebuildTurnOffsets();
    }

    const offsets = turnOffsetsRef.current;
    if (offsets.length === 0) return;

    const anchorY = sc.scrollTop + cachedTopbarHRef.current + 88;
    let lo = 0;
    let hi = offsets.length - 1;
    let bestIdx = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid]!.top <= anchorY) {
        bestIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const bestId = offsets[bestIdx]!.id;
    if (bestId && bestId !== activeTurnIdRef.current) {
      activeTurnIdRef.current = bestId;
      setActiveTurnId(bestId);
    }
  }, [scrollContainerRef, rebuildTurnOffsets]);

  useEffect(() => {
    const sc = scrollContainerRef.current;
    if (!sc || turnsRef.current.length < 2) return;
    let rafId = 0;
    const schedule = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        syncActiveTurn();
      });
    };
    const onScrollEnd = () => {
      jumpLockRef.current = null;
      syncActiveTurn();
    };
    const onUserInteract = () => {
      jumpLockRef.current = null;
    };

    rebuildTurnOffsets();
    syncActiveTurn();
    sc.addEventListener('scroll', schedule, { passive: true });
    sc.addEventListener('scrollend', onScrollEnd, { passive: true });
    sc.addEventListener('wheel', onUserInteract, { passive: true });
    sc.addEventListener('pointerdown', onUserInteract, { passive: true });
    sc.addEventListener('touchstart', onUserInteract, { passive: true });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      sc.removeEventListener('scroll', schedule);
      sc.removeEventListener('scrollend', onScrollEnd);
      sc.removeEventListener('wheel', onUserInteract);
      sc.removeEventListener('pointerdown', onUserInteract);
      sc.removeEventListener('touchstart', onUserInteract);
    };
  }, [scrollContainerRef, syncActiveTurn, rebuildTurnOffsets, structuralKey]);

  useEffect(() => {
    return () => {
      if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
      if (curveRafRef.current) cancelAnimationFrame(curveRafRef.current);
    };
  }, []);

  // Only center the active row ONCE when transitioning from collapsed -> expanded.
  // Never fight user scroll inside the popover while it remains open!
  useLayoutEffect(() => {
    const list = listRef.current;
    const justOpened = expanded && !prevExpandedRef.current;
    prevExpandedRef.current = expanded;

    if (!expanded || !list) return;
    if (justOpened && activeTurnId) {
      const activeBtn = list.querySelector<HTMLElement>(
        `[data-nav-turn-id="${CSS.escape(activeTurnId)}"]`
      );
      if (activeBtn) {
        const targetScrollTop =
          activeBtn.offsetTop - list.clientHeight / 2 + activeBtn.offsetHeight / 2;
        list.scrollTop = Math.max(0, Math.min(list.scrollHeight - list.clientHeight, targetScrollTop));
      }
    }
    applyHemisphereCurve();
  }, [expanded, activeTurnId, turns.length, applyHemisphereCurve]);

  useEffect(() => {
    const list = listRef.current;
    if (!expanded || !list) return;
    const onListScroll = () => scheduleCurveUpdate();
    list.addEventListener('scroll', onListScroll, { passive: true });
    const ro = new ResizeObserver(scheduleCurveUpdate);
    ro.observe(list);
    return () => {
      list.removeEventListener('scroll', onListScroll);
      ro.disconnect();
    };
  }, [expanded, scheduleCurveUpdate]);

  const handleSelectNavTurn = (turnId: string) => {
    // Lock viewport active-turn tracking while smooth-scrolling across intermediate turns
    jumpLockRef.current = {
      targetId: turnId,
      expiresAt: performance.now() + 1400,
    };
    setActiveTurnId(turnId);
    onSelectTurn(turnId);
  };

  if (turns.length < 2 || narrowStage) {
    return null;
  }

  const handleEnter = () => {
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    setExpanded(true);
  };

  const handleLeave = () => {
    if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
    leaveTimerRef.current = setTimeout(() => {
      leaveTimerRef.current = null;
      setExpanded(false);
    }, 150);
  };

  return (
    <nav
      className={`quick-nav-anchor${expanded ? ' is-expanded' : ''}`}
      aria-label="对话快速导航"
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
      onFocus={handleEnter}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          handleLeave();
        }
      }}
    >
      {/* Collapsed right-edge minimalist tick rail (auto-sampled for long chats) */}
      <div className="quick-nav-rail" aria-hidden={expanded}>
        {railTicks.map((tick) => {
          const isActive = activeIndex >= tick.rangeStart && activeIndex <= tick.rangeEnd;
          return (
            <button
              key={`${tick.rangeStart}-${tick.turnId}`}
              type="button"
              tabIndex={expanded ? -1 : 0}
              className={`quick-nav-rail-btn${isActive ? ' active' : ''}${tick.streaming ? ' streaming' : ''}`}
              title={tick.label}
              aria-label={`跳转到：${tick.label}`}
              onClick={() => handleSelectNavTurn(tick.turnId)}
            >
              <span className="quick-nav-tick" />
            </button>
          );
        })}
      </div>

      {/* Expanded translucent frosted-glass hemispherical navigator */}
      <div className="quick-nav-popover" aria-hidden={!expanded}>
        <div className="quick-nav-pop-head">
          <span>对话导航</span>
          <span className="quick-nav-pop-count mono">
            {activeIndex + 1} / {navItems.length}
          </span>
        </div>

        <div
          className={`quick-nav-list${fadeTop && fadeBottom ? ' fade-both' : fadeTop ? ' fade-top' : fadeBottom ? ' fade-bottom' : ''}`}
          ref={listRef}
        >
          {navItems.map((item) => {
            const isActive = item.id === activeTurnId;
            return (
              <button
                key={item.id}
                type="button"
                data-nav-turn-id={item.id}
                tabIndex={expanded ? 0 : -1}
                className={`quick-nav-item${isActive ? ' active' : ''}${item.streaming ? ' streaming' : ''}`}
                title={`${formatNavIndex(item.index, navItems.length)} · ${item.label}`}
                onClick={() => handleSelectNavTurn(item.id)}
              >
                {item.streaming && <span className="quick-nav-live-dot" aria-hidden="true" />}
                <span className="quick-nav-label truncate">{item.label}</span>
                <span className="quick-nav-idx mono">{formatNavIndex(item.index, navItems.length)}</span>
                <span className="quick-nav-tick" aria-hidden="true" />
              </button>
            );
          })}
        </div>
      </div>
    </nav>
  );
});
