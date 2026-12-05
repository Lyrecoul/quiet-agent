import { useEffect, type RefObject } from 'react';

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
  useEffect(() => {
    const ta = textareaRef.current;
    const stage = stageRef.current;
    const caret = caretRef.current;
    if (!ta || !stage || !caret) return;

    const mirror = document.createElement('div');
    mirror.className = 'office-caret-mirror';
    mirror.setAttribute('aria-hidden', 'true');
    stage.appendChild(mirror);
    ta.classList.add('has-office-caret');

    let breatheTimer: ReturnType<typeof setTimeout> | null = null;
    let rafSync = 0;
    let wasVisible = false;

    const syncMirrorStyles = () => {
      const cs = window.getComputedStyle(ta);
      for (const p of MIRROR_PROPS) {
        mirror.style[p] = cs[p];
      }
      mirror.style.width = `${ta.clientWidth}px`;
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
      marker.textContent = after && after[0] !== '\n' ? after : '\u200b';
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

      if (noGlide || !wasVisible) {
        caret.classList.add('no-glide');
        caret.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
        void caret.offsetWidth;
        caret.classList.remove('no-glide');
      } else {
        caret.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
      }

      caret.classList.add('visible');
      wasVisible = true;
      resetBreathe();
    };

    const schedule = (noGlide: boolean) => {
      cancelAnimationFrame(rafSync);
      rafSync = requestAnimationFrame(() => updateCaret(noGlide));
    };

    const onFocus = () => updateCaret(true);
    const onInput = () => updateCaret(false);
    const onScroll = () => updateCaret(true);
    const onSchedule = () => schedule(false);
    const onMouseMove = (e: MouseEvent) => {
      if (e.buttons === 1) schedule(false);
    };
    const onSelectionChange = () => {
      if (document.activeElement === ta) schedule(false);
    };

    ta.addEventListener('focus', onFocus);
    ta.addEventListener('blur', hideCaret);
    ta.addEventListener('input', onInput);
    ta.addEventListener('compositionupdate', onSchedule);
    ta.addEventListener('compositionend', onSchedule);
    ta.addEventListener('keydown', onSchedule);
    ta.addEventListener('keyup', onInput);
    ta.addEventListener('mousedown', onSchedule);
    ta.addEventListener('mouseup', onSchedule);
    ta.addEventListener('mousemove', onMouseMove);
    ta.addEventListener('select', onSchedule);
    ta.addEventListener('scroll', onScroll);
    document.addEventListener('selectionchange', onSelectionChange);

    const ro = new ResizeObserver(() => {
      if (document.activeElement === ta) updateCaret(true);
    });
    ro.observe(ta);

    return () => {
      if (breatheTimer) clearTimeout(breatheTimer);
      cancelAnimationFrame(rafSync);
      ro.disconnect();
      ta.removeEventListener('focus', onFocus);
      ta.removeEventListener('blur', hideCaret);
      ta.removeEventListener('input', onInput);
      ta.removeEventListener('compositionupdate', onSchedule);
      ta.removeEventListener('compositionend', onSchedule);
      ta.removeEventListener('keydown', onSchedule);
      ta.removeEventListener('keyup', onInput);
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
  useEffect(() => {
    const ta = textareaRef.current;
    if (ta && document.activeElement === ta) {
      ta.dispatchEvent(new Event('input'));
    }
  }, [value, textareaRef]);
}
