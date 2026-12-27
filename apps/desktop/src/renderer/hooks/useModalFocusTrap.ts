import { useEffect, type RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/**
 * Traps Tab/Shift+Tab focus inside a modal dialog container while `open` is true,
 * and restores focus to the previously active element when closed.
 */
export function useModalFocusTrap(
  open: boolean,
  containerRef: RefObject<HTMLElement | null>,
  options?: { autoFocus?: boolean }
): void {
  const autoFocus = options?.autoFocus !== false;

  useEffect(() => {
    if (!open) return;
    const prevActive =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const getFocusable = (): HTMLElement[] => {
      const container = containerRef.current;
      if (!container) return [];
      return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (el) => !el.hasAttribute('inert') && el.offsetParent !== null
      );
    };

    let rafId = 0;
    if (autoFocus) {
      rafId = requestAnimationFrame(() => {
        const container = containerRef.current;
        if (!container) return;
        if (container.contains(document.activeElement)) return;
        const focusables = getFocusable();
        if (focusables.length > 0) {
          focusables[0]!.focus();
        } else {
          container.focus();
        }
      });
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const container = containerRef.current;
      if (!container) return;
      const focusables = getFocusable();
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || !container.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !container.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      document.removeEventListener('keydown', onKeyDown, true);
      if (prevActive && prevActive.isConnected) {
        prevActive.focus();
      }
    };
  }, [open, containerRef, autoFocus]);
}
