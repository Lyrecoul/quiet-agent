import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

let estimatedFrameDt = 1 / 60;

export function getEstimatedFrameDt(): number {
  return estimatedFrameDt;
}

export function recordObservedFrameDt(rawDt: number): void {
  if (rawDt >= 0.003 && rawDt <= 0.04) {
    estimatedFrameDt = estimatedFrameDt * 0.8 + rawDt * 0.2;
  }
}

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
    if (node.clientHeight > 0 && node.scrollHeight > node.clientHeight + 1) {
      const canScrollInDir =
        (deltaY < 0 && node.scrollTop > 0) ||
        (deltaY > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 1);
      if (canScrollInDir) {
        const oy = window.getComputedStyle(node).overflowY;
        if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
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
    let lastScrollAt = 0;
    let isScrollingClass = false;

    const updateSidebarFade = () => {
      if (!options?.isSidebarFade) return;
      const top = el.scrollTop > 2;
      const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 2;
      el.classList.toggle('fade-top', top);
      el.classList.toggle('fade-bottom', bottom);
      el.classList.toggle('fade-both', top && bottom);
    };

    const scheduleHideScrollingClass = (delayMs: number) => {
      hideTimer = setTimeout(() => {
        hideTimer = null;
        const elapsed = performance.now() - lastScrollAt;
        if (elapsed < 650) {
          scheduleHideScrollingClass(Math.max(16, 650 - elapsed));
          return;
        }
        isScrollingClass = false;
        el.classList.remove('is-scrolling');
      }, delayMs);
    };

    let fadeRafId = 0;
    const scheduleSidebarFade = () => {
      if (fadeRafId) return;
      fadeRafId = requestAnimationFrame(() => {
        fadeRafId = 0;
        updateSidebarFade();
      });
    };

    const onScrollClass = () => {
      lastScrollAt = performance.now();
      if (!isScrollingClass) {
        isScrollingClass = true;
        el.classList.add('is-scrolling');
      }
      if (hideTimer === null) {
        scheduleHideScrollingClass(650);
      }
      if (options?.isSidebarFade) {
        scheduleSidebarFade();
      }
    };

    el.addEventListener('scroll', onScrollClass, { passive: true });
    updateSidebarFade();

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
    let nativeMomentumUntil = 0;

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
      if (Math.abs(el.scrollTop - lastApplied) > 2.5) {
        cancel();
        return;
      }
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      target = Math.max(0, Math.min(maxScroll, target));
      const rawDt = lastTime === 0 ? getEstimatedFrameDt() : (now - lastTime) / 1000;
      if (lastTime !== 0) {
        recordObservedFrameDt(rawDt);
      }
      const dt = Math.max(0, Math.min(rawDt, 0.05));
      lastTime = now;

      const dpr = Math.max(1, window.devicePixelRatio || 1);
      const settleEps = Math.max(0.35, 0.55 / dpr);
      const remaining = target - current;

      if (Math.abs(remaining) <= settleEps) {
        current = target;
        el.scrollTop = target;
        lastApplied = target;
        lastTime = 0;
        rafId = 0;
        return;
      }

      const alpha = 1 - Math.exp(-13.5 * dt);
      const minStep = (55 / dpr) * dt;
      let deltaStep = remaining * alpha;
      if (Math.abs(deltaStep) < minStep) {
        deltaStep = Math.sign(remaining) * Math.min(Math.abs(remaining), minStep);
      }
      current = Math.max(0, Math.min(maxScroll, current + deltaStep));
      el.scrollTop = current;
      lastApplied = current;

      rafId = requestAnimationFrame(step);
    };

    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;

      const now = performance.now();
      const absY = Math.abs(e.deltaY);
      // Let trackpad gestures & OS inertial momentum use native compositor scroll
      const looksLikeTrackpad =
        e.deltaMode === 0 && (absY < 48 || !Number.isInteger(e.deltaY) || e.deltaX !== 0);
      if (looksLikeTrackpad) {
        nativeMomentumUntil = now + 220;
        cancel();
        return;
      }
      if (e.deltaMode === 0 && now < nativeMomentumUntil) {
        nativeMomentumUntil = now + 180;
        cancel();
        return;
      }
      if (e.deltaY !== 0 && hasScrollableDescendantForDelta(e.target, el, e.deltaY)) {
        cancel();
        return;
      }
      const maxScroll = el.scrollHeight - el.clientHeight;
      if (maxScroll <= 0) return;

      e.preventDefault();
      e.stopPropagation();
      let delta = e.deltaY;
      if (e.deltaMode === 1) delta *= 32;
      else if (e.deltaMode === 2) delta *= el.clientHeight * 0.85;

      if (!rafId) {
        const startTop = el.scrollTop;
        current = startTop;
        target = startTop;
        lastApplied = startTop;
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
