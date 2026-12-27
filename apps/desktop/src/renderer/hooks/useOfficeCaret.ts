import { useEffect, useRef, type RefObject } from 'react';

const MIRROR_PROPS = [
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'fontVariant',
  'letterSpacing',
  'wordSpacing',
  'lineHeight',
  'textTransform',
  'textIndent',
  'tabSize',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'boxSizing',
] as const;

const CARET_W = 1.8;
const CARET_H = 15;

/**
 * MS Office-style smooth gliding & breathing caret synced to a textarea via mirror div.
 * Strictly preserves DESIGN_SPEC.md section 4 (Module 2) caret feel.
 */
export function useOfficeCaret(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  stageRef: RefObject<HTMLDivElement | null>,
  caretRef: RefObject<HTMLDivElement | null>,
  value: string
) {
  const isComposingRef = useRef(false);
  const syncCaretRef = useRef<((nextValue: string) => void) | null>(null);

  useEffect(() => {
    const ta = textareaRef.current;
    const stage = stageRef.current;
    const caret = caretRef.current;
    if (!ta || !stage || !caret) return;

    const mirror = document.createElement('div');
    mirror.className = 'office-caret-mirror';
    mirror.setAttribute('aria-hidden', 'true');
    mirror.setAttribute('data-pangu-ignore', '');
    stage.appendChild(mirror);
    ta.classList.add('has-office-caret');

    let breatheTimer: ReturnType<typeof setTimeout> | null = null;
    let rafSync = 0;
    let wasVisible = false;
    let mirrorSyncedWidth = -1;
    let lastX = Number.NaN;
    let lastY = Number.NaN;
    let lastUserValue: string | null = ta.value;

    const syncMirrorStyles = (force = false) => {
      if (!force && mirrorSyncedWidth === ta.clientWidth) return;
      const cs = window.getComputedStyle(ta);
      for (const p of MIRROR_PROPS) {
        mirror.style[p] = cs[p];
      }
      const autoSpace = cs.getPropertyValue('text-autospace');
      if (autoSpace) {
        mirror.style.setProperty('text-autospace', autoSpace);
      }
      mirror.style.width = `${ta.clientWidth}px`;
      mirrorSyncedWidth = ta.clientWidth;
    };

    const resetBreathe = () => {
      caret.classList.remove('breathing');
      if (breatheTimer) clearTimeout(breatheTimer);
      breatheTimer = setTimeout(() => {
        if (caret.classList.contains('visible')) {
          caret.classList.add('breathing');
        }
      }, 420);
    };

    const hideCaret = () => {
      if (breatheTimer) clearTimeout(breatheTimer);
      caret.classList.remove('visible', 'breathing');
      wasVisible = false;
      lastX = Number.NaN;
      lastY = Number.NaN;
    };

    const updateCaret = (noGlide: boolean) => {
      if (document.activeElement !== ta || ta.selectionStart !== ta.selectionEnd) {
        hideCaret();
        return;
      }

      syncMirrorStyles();
      const val = ta.value;
      const pos = ta.selectionDirection === 'backward' ? ta.selectionStart : ta.selectionEnd;
      const before = val.slice(0, pos);
      const after = val.slice(pos);

      mirror.textContent = '';
      if (before) mirror.appendChild(document.createTextNode(before));

      const marker = document.createElement('span');
      const firstChar =
        after && after[0] !== '\n' ? String.fromCodePoint(after.codePointAt(0)!) : '\u200b';
      marker.textContent = firstChar;
      mirror.appendChild(marker);

      const rects = marker.getClientRects();
      const markerRect = rects.length ? rects[0]! : marker.getBoundingClientRect();
      const mirrorRect = mirror.getBoundingClientRect();

      const rawX = markerRect.left - mirrorRect.left - ta.scrollLeft;
      const rawY = markerRect.top - mirrorRect.top - ta.scrollTop + (markerRect.height - CARET_H) / 2;

      if (rawY + CARET_H < -2 || rawY > ta.clientHeight + 2) {
        hideCaret();
        return;
      }

      const x = Math.max(0, Math.min(Math.max(0, ta.clientWidth - CARET_W), rawX - CARET_W / 2));
      const y = Math.max(0, rawY);
      const rx = Math.round(x * 10) / 10;
      const ry = Math.round(y * 10) / 10;
      const posChanged = rx !== lastX || ry !== lastY;

      if (!wasVisible) {
        caret.classList.add('no-glide');
        caret.style.transform = `translate3d(${rx.toFixed(1)}px, ${ry.toFixed(1)}px, 0)`;
        void caret.offsetWidth;
        caret.classList.remove('no-glide');
      } else if (posChanged) {
        if (noGlide && !isComposingRef.current) {
          caret.classList.add('no-glide');
          caret.style.transform = `translate3d(${rx.toFixed(1)}px, ${ry.toFixed(1)}px, 0)`;
          void caret.offsetWidth;
          caret.classList.remove('no-glide');
        } else {
          caret.style.transform = `translate3d(${rx.toFixed(1)}px, ${ry.toFixed(1)}px, 0)`;
        }
      }

      lastX = rx;
      lastY = ry;
      caret.classList.add('visible');
      const shouldResetBreathe = !wasVisible || posChanged;
      wasVisible = true;
      if (shouldResetBreathe) {
        resetBreathe();
      }
    };

    let pendingNoGlide = false;
    const schedule = (noGlide: boolean) => {
      pendingNoGlide = pendingNoGlide || noGlide;
      if (rafSync) return;
      rafSync = requestAnimationFrame(() => {
        rafSync = 0;
        const ng = pendingNoGlide;
        pendingNoGlide = false;
        updateCaret(ng);
      });
    };

    syncCaretRef.current = (nextValue: string) => {
      if (document.activeElement !== ta) return;
      // Ignore React state echoes of user typing/IME commits so they never cancel the smooth glide.
      if (lastUserValue === nextValue && ta.value === nextValue) {
        return;
      }
      lastUserValue = null;
      schedule(true);
    };

    const onFocus = () => schedule(true);
    const onBlur = () => {
      pendingNoGlide = false;
      isComposingRef.current = false;
      hideCaret();
    };
    const onInput = () => {
      lastUserValue = ta.value;
      schedule(false);
    };
    const onScroll = () => schedule(true);
    const onSchedule = () => schedule(false);
    const onKeyUp = () => schedule(false);
    const onCompositionStart = () => {
      isComposingRef.current = true;
      schedule(false);
    };
    const onCompositionEnd = () => {
      isComposingRef.current = false;
      lastUserValue = ta.value;
      schedule(false);
    };
    const onMouseMove = (e: MouseEvent) => {
      if (e.buttons === 1) schedule(false);
    };
    const onSelectionChange = () => {
      if (document.activeElement === ta) schedule(false);
    };

    ta.addEventListener('focus', onFocus);
    ta.addEventListener('blur', onBlur);
    ta.addEventListener('input', onInput);
    ta.addEventListener('compositionstart', onCompositionStart);
    ta.addEventListener('compositionupdate', onSchedule);
    ta.addEventListener('compositionend', onCompositionEnd);
    ta.addEventListener('keydown', onSchedule);
    ta.addEventListener('keyup', onKeyUp);
    ta.addEventListener('mousedown', onSchedule);
    ta.addEventListener('mouseup', onSchedule);
    ta.addEventListener('mousemove', onMouseMove);
    ta.addEventListener('select', onSchedule);
    ta.addEventListener('scroll', onScroll);
    document.addEventListener('selectionchange', onSelectionChange);

    const onSplitResizeEnd = () => {
      if (ta.clientWidth !== mirrorSyncedWidth) {
        mirrorSyncedWidth = -1;
        if (document.activeElement === ta) schedule(true);
      }
    };
    const ro = new ResizeObserver(() => {
      if (document.body.classList.contains('is-resizing')) return;
      // Only snap on horizontal width changes (text reflow / scrollbar toggle),
      // never on pure vertical auto-grow height transitions while typing.
      if (ta.clientWidth !== mirrorSyncedWidth) {
        mirrorSyncedWidth = -1;
        if (document.activeElement === ta) schedule(true);
      }
    });
    ro.observe(ta);
    window.addEventListener('qa-split-resize-end', onSplitResizeEnd);

    // If textarea was already focused before effect mounted, show caret right away
    if (document.activeElement === ta) {
      schedule(true);
    }

    return () => {
      syncCaretRef.current = null;
      isComposingRef.current = false;
      if (breatheTimer) clearTimeout(breatheTimer);
      cancelAnimationFrame(rafSync);
      ro.disconnect();
      window.removeEventListener('qa-split-resize-end', onSplitResizeEnd);
      ta.removeEventListener('focus', onFocus);
      ta.removeEventListener('blur', onBlur);
      ta.removeEventListener('input', onInput);
      ta.removeEventListener('compositionstart', onCompositionStart);
      ta.removeEventListener('compositionupdate', onSchedule);
      ta.removeEventListener('compositionend', onCompositionEnd);
      ta.removeEventListener('keydown', onSchedule);
      ta.removeEventListener('keyup', onKeyUp);
      ta.removeEventListener('mousedown', onSchedule);
      ta.removeEventListener('mouseup', onSchedule);
      ta.removeEventListener('mousemove', onMouseMove);
      ta.removeEventListener('select', onSchedule);
      ta.removeEventListener('scroll', onScroll);
      document.removeEventListener('selectionchange', onSelectionChange);
      ta.classList.remove('has-office-caret');
      mirror.remove();
    };
  }, [textareaRef, stageRef, caretRef]);

  // Sync when programmatic value changes (e.g., quick prompt fill or send clear)
  // Never dispatch synthetic `input` events — doing so disrupts Linux CJK IME composition.
  useEffect(() => {
    if (isComposingRef.current) return;
    syncCaretRef.current?.(value);
  }, [value]);
}
