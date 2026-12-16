import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { ChatTurn } from '../data/seedData';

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

/**
 * Right-edge quick navigation rail inspired by Paper-Editorial minimaps:
 * rests as quiet horizontal tick marks and expands on hover/focus into a floating glass navigator.
 */
export const ConversationQuickNav = memo(function ConversationQuickNav({
  turns,
  scrollContainerRef,
  onSelectTurn,
}: ConversationQuickNavProps) {
  const [expanded, setExpanded] = useState(false);
  const [narrowStage, setNarrowStage] = useState(false);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(
    turns.length > 0 ? turns[turns.length - 1]!.id : null
  );
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const navItems = useMemo(
    () =>
      turns.map((turn, idx) => ({
        id: turn.id,
        label: deriveTurnNavLabel(turn, idx),
        streaming: turn.status === 'streaming',
      })),
    [turns]
  );

  // Hide automatically when split pane leaves insufficient horizontal breathing room
  useEffect(() => {
    const sc = scrollContainerRef.current;
    if (!sc) return;
    const syncWidth = () => {
      setNarrowStage(sc.clientWidth < 560);
    };
    syncWidth();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(syncWidth);
    ro.observe(sc);
    return () => ro.disconnect();
  }, [scrollContainerRef]);

  // Track which turn currently anchors the reading viewport
  const syncActiveTurn = useCallback(() => {
    const sc = scrollContainerRef.current;
    if (!sc || turns.length === 0) return;

    const distanceFromBottom = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
    if (distanceFromBottom <= 32) {
      setActiveTurnId(turns[turns.length - 1]!.id);
      return;
    }

    const turnEls = sc.querySelectorAll<HTMLElement>('.turn[data-turn-id]');
    if (turnEls.length === 0) return;

    const topbarH =
      parseInt(getComputedStyle(document.documentElement).getPropertyValue('--topbar-height'), 10) || 44;
    const anchorY = sc.getBoundingClientRect().top + topbarH + 88;

    let bestId = turnEls[0]!.dataset.turnId ?? null;
    for (const el of turnEls) {
      const rect = el.getBoundingClientRect();
      if (rect.top <= anchorY) {
        bestId = el.dataset.turnId ?? bestId;
      } else {
        break;
      }
    }
    if (bestId) {
      setActiveTurnId(bestId);
    }
  }, [scrollContainerRef, turns]);

  useEffect(() => {
    const sc = scrollContainerRef.current;
    if (!sc || turns.length < 2) return;
    let rafId = 0;
    const schedule = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        syncActiveTurn();
      });
    };
    syncActiveTurn();
    sc.addEventListener('scroll', schedule, { passive: true });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      sc.removeEventListener('scroll', schedule);
    };
  }, [scrollContainerRef, syncActiveTurn, turns.length]);

  useEffect(() => {
    return () => {
      if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
    };
  }, []);

  // Keep active row scrolled into view when expanding the floating list on very long conversations
  useEffect(() => {
    if (!expanded || !activeTurnId || !listRef.current) return;
    const activeBtn = listRef.current.querySelector<HTMLElement>(
      `[data-nav-turn-id="${CSS.escape(activeTurnId)}"]`
    );
    activeBtn?.scrollIntoView({ block: 'nearest' });
  }, [expanded, activeTurnId]);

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
    }, 140);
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
      {/* Collapsed right-edge minimalist tick rail */}
      <div className="quick-nav-rail" aria-hidden={expanded}>
        {navItems.map((item) => {
          const isActive = item.id === activeTurnId;
          return (
            <button
              key={item.id}
              type="button"
              tabIndex={expanded ? -1 : 0}
              className={`quick-nav-rail-btn${isActive ? ' active' : ''}${item.streaming ? ' streaming' : ''}`}
              title={item.label}
              aria-label={`跳转到：${item.label}`}
              onClick={() => onSelectTurn(item.id)}
            >
              <span className="quick-nav-tick" />
            </button>
          );
        })}
      </div>

      {/* Expanded floating glass navigator */}
      <div className="quick-nav-popover" aria-hidden={!expanded}>
        <div className="quick-nav-list" ref={listRef}>
          {navItems.map((item) => {
            const isActive = item.id === activeTurnId;
            return (
              <button
                key={item.id}
                type="button"
                data-nav-turn-id={item.id}
                tabIndex={expanded ? 0 : -1}
                className={`quick-nav-item${isActive ? ' active' : ''}${item.streaming ? ' streaming' : ''}`}
                title={item.label}
                onClick={() => onSelectTurn(item.id)}
              >
                {item.streaming && <span className="quick-nav-live-dot" aria-hidden="true" />}
                <span className="quick-nav-label truncate">{item.label}</span>
                <span className="quick-nav-tick" aria-hidden="true" />
              </button>
            );
          })}
        </div>
      </div>
    </nav>
  );
});
