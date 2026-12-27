/**
 * Writes text to the system clipboard with three-tier reliability:
 * 1. Trusted Electron main-process `clipboard.writeText` IPC (works in sandboxed & file:// builds).
 * 2. Async Clipboard API (`navigator.clipboard.writeText`).
 * 3. Legacy off-screen `<textarea>` + `document.execCommand('copy')` fallback preserving focus.
 */
export async function writeTextToClipboard(text: string): Promise<void> {
  const payload = typeof text === 'string' ? text : String(text ?? '');

  if (typeof window !== 'undefined' && window.quietAgent?.writeClipboardText) {
    try {
      const res = await window.quietAgent.writeClipboardText(payload);
      if (res?.ok) return;
    } catch {
      // fall through to browser clipboard APIs
    }
  }

  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(payload);
      return;
    } catch {
      // fall through to execCommand fallback
    }
  }

  if (typeof document !== 'undefined' && document.body) {
    const prevFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const textarea = document.createElement('textarea');
    textarea.value = payload;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    textarea.style.left = '-9999px';
    textarea.style.top = '0';
    document.body.appendChild(textarea);
    try {
      textarea.select();
      const copied = document.execCommand('copy');
      if (copied) return;
    } catch {
      // fall through to thrown error
    } finally {
      textarea.remove();
      try {
        prevFocus?.focus({ preventScroll: true });
      } catch {
        // ignore focus restore failure
      }
    }
  }

  throw new Error('无法写入系统剪贴板');
}
