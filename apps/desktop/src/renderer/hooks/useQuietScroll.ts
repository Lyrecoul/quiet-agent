import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

function hasScrollableDescendantForDelta(
  target: EventTarget | null,
  boundary: HTMLElement,
  deltaY: number
): boolean {
  let node: HTMLElement | null =
    target instanceof HTMLElement
      ? target
      : target instanceof Node
        ? target.parentElement
        : null;

  while (node && node !== boundary) {
    if (node.scrollHeight > node.clientHeight + 1) {
      const oy = window.getComputedStyle(node).overflowY;
      if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
        const atTop = node.scrollTop <= 0;
        const atBottom = node.scrollTop + node.clientHeight >= node.scrollHeight - 1;
        if ((deltaY < 0 && !atTop) || (deltaY > 0 && !atBottom)) {
          return true;
        }
      }
    }
    node = node.parentElement;
  }
  return false;
}

/**
 * Attaches frame-rate-independent inertial wheel smoothing (1 - exp(-13 * dt))
 * and hover/scroll scrollbar visibility class (`is-scrolling`), while yielding
 * precision trackpad gestures and nested scrollable panels back to native scroll.
 */
export function useSmoothWheelScroll(
  elRef: RefObject<HTMLElement | null>,
  options?: { isSidebarFade?: boolean; rebindKey?: unknown }
) {
  const cancelAnimationRef = useRef<(() => void) | null>(null);

  // Synchronously cancel any in-flight inertial scroll on rebind (e.g. session switch)
  // and compute initial edge-fade classes BEFORE first paint so fades never pop/flash in.
  useLayoutEffect(() => {
    cancelAnimationRef.current?.();
    const el = elRef.current;
    if (!el || !options?.isSidebarFade) {
      return () => {
        cancelAnimationRef.current?.();
      };
    }

    const top = el.scrollTop > 2;
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    el.classList.add('fade-no-anim');
    el.classList.toggle('fade-top', top);
    el.classList.toggle('fade-bottom', bottom);
    el.classList.toggle('fade-both', top && bottom);
    // Force style flush while transition is suppressed, then re-enable smooth scroll transitions
    void el.offsetHeight;
    const rafId = requestAnimationFrame(() => {
      el.classList.remove('fade-no-anim');
    });
    return () => {
      cancelAnimationRef.current?.();
      cancelAnimationFrame(rafId);
      el.classList.remove('fade-no-anim');
    };
  }, [elRef, options?.isSidebarFade, options?.rebindKey]);

  useEffect(() => {
    const el = elRef.current;
    if (!el) return;

    const prefersReduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    let hideTimer: ReturnType<typeof setTimeout> | null = null;

    const updateSidebarFade = () => {
      if (!options?.isSidebarFade) return;
      const top = el.scrollTop > 2;
      const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 2;
      el.classList.toggle('fade-top', top);
      el.classList.toggle('fade-bottom', bottom);
      el.classList.toggle('fade-both', top && bottom);
    };

    const onScrollClass = () => {
      el.classList.add('is-scrolling');
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = setTimeout(() => el.classList.remove('is-scrolling'), 650);
      updateSidebarFade();
    };

    el.addEventListener('scroll', onScrollClass, { passive: true });
    updateSidebarFade();

    let fadeRafId = 0;
    const scheduleSidebarFade = () => {
      if (fadeRafId) return;
      fadeRafId = requestAnimationFrame(() => {
        fadeRafId = 0;
        updateSidebarFade();
      });
    };

    let ro: ResizeObserver | null = null;
    if (options?.isSidebarFade) {
      ro = new ResizeObserver(scheduleSidebarFade);
      ro.observe(el);
    }

    let mo: MutationObserver | null = null;
    if (options?.isSidebarFade) {
      mo = new MutationObserver(scheduleSidebarFade);
      mo.observe(el, { childList: true, subtree: true });
    }

    if (prefersReduced) {
      return () => {
        if (hideTimer) clearTimeout(hideTimer);
        if (fadeRafId) cancelAnimationFrame(fadeRafId);
        el.removeEventListener('scroll', onScrollClass);
        ro?.disconnect();
        mo?.disconnect();
      };
    }

    let target = el.scrollTop;
    let current = el.scrollTop;
    let lastApplied = el.scrollTop;
    let rafId = 0;
    let lastTime = 0;

    const cancel = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      lastTime = 0;
      target = el.scrollTop;
      current = el.scrollTop;
      lastApplied = el.scrollTop;
    };
    cancelAnimationRef.current = cancel;

    const step = (now: number) => {
      // Yield immediately if programmatic scroll restoration or native scrolling moved scrollTop
      if (Math.abs(el.scrollTop - lastApplied) > 2) {
        cancel();
        return;
      }
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      target = Math.max(0, Math.min(maxScroll, target));
      const dt = lastTime === 0 ? 1 / 60 : Math.max(0, Math.min((now - lastTime) / 1000, 0.05));
      lastTime = now;
      const alpha = 1 - Math.exp(-13 * dt);
      current += (target - current) * alpha;
      el.scrollTop = current;
      lastApplied = el.scrollTop;

      if (Math.abs(target - current) < 0.45) {
        el.scrollTop = target;
        lastApplied = el.scrollTop;
        lastTime = 0;
        rafId = 0;
        return;
      }
      rafId = requestAnimationFrame(step);
    };

    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      if (e.deltaY !== 0 && hasScrollableDescendantForDelta(e.target, el, e.deltaY)) {
        cancel();
        return;
      }
      const maxScroll = el.scrollHeight - el.clientHeight;
      if (maxScroll <= 0) return;

      // Let high-frequency small trackpad increments use native OS momentum
      const isTrackpad = e.deltaMode === 0 && Math.abs(e.deltaY) < 42 && !Number.isInteger(e.deltaY);
      if (isTrackpad) {
        cancel();
        return;
      }

      e.preventDefault();
      e.stopPropagation();
      let delta = e.deltaY;
      if (e.deltaMode === 1) delta *= 32;
      else if (e.deltaMode === 2) delta *= el.clientHeight * 0.85;

      if (!rafId) {
        const startTop = el.scrollTop;
        el.scrollTop = startTop;
        current = el.scrollTop;
        target = current;
        lastApplied = current;
        lastTime = 0;
      }
      if ((delta > 0 && target < current) || (delta < 0 && target > current)) {
        target = current;
      }
      target = Math.max(0, Math.min(maxScroll, target + delta * 0.92));

      if (!rafId) {
        rafId = requestAnimationFrame(step);
      }
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('pointerdown', cancel, { passive: true });

    return () => {
      cancel();
      if (cancelAnimationRef.current === cancel) {
        cancelAnimationRef.current = null;
      }
      if (hideTimer) clearTimeout(hideTimer);
      if (fadeRafId) cancelAnimationFrame(fadeRafId);
      el.removeEventListener('scroll', onScrollClass);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('pointerdown', cancel);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [elRef, options?.isSidebarFade, options?.rebindKey]);
}
