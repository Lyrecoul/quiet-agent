/**
 * Keeps non-serializable DOM references for the active custom context menu
 * outside Zustand state so actions like Cut/Paste/Select All act on the exact target.
 */
export interface CapturedContextTarget {
  editableEl: HTMLInputElement | HTMLTextAreaElement | null;
  selStart: number;
  selEnd: number;
  selectAllContainer: HTMLElement | null;
}

let currentTarget: CapturedContextTarget | null = null;

export function setCapturedContextTarget(target: CapturedContextTarget | null): void {
  currentTarget = target;
}

export function getCapturedContextTarget(): CapturedContextTarget | null {
  return currentTarget;
}

export function clearCapturedContextTarget(): void {
  currentTarget = null;
}

export function restoreEditableFocusAndSelection(): HTMLInputElement | HTMLTextAreaElement | null {
  const target = currentTarget;
  const el = target?.editableEl;
  if (!el || !el.isConnected) return null;
  try {
    el.focus({ preventScroll: true });
    if (typeof target.selStart === 'number' && typeof target.selEnd === 'number') {
      el.setSelectionRange(target.selStart, target.selEnd);
    }
  } catch {
    // Some input types (e.g. email/number) do not support setSelectionRange
  }
  return el;
}

export function selectContentsOf(el: HTMLElement | null): void {
  if (!el || !el.isConnected) return;
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  sel.removeAllRanges();
  sel.addRange(range);
}
