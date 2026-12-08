export type DesktopPlatform = 'darwin' | 'win32' | 'linux' | 'other';

/** Detect the host OS platform, preferring Electron's preload value with a browser fallback. */
export function getDesktopPlatform(): DesktopPlatform {
  const preloadPlatform = typeof window !== 'undefined' ? window.quietAgent?.platform : undefined;
  if (preloadPlatform === 'darwin' || preloadPlatform === 'win32' || preloadPlatform === 'linux') {
    return preloadPlatform;
  }
  if (typeof navigator !== 'undefined') {
    const ua = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase();
    if (ua.includes('mac')) return 'darwin';
    if (ua.includes('win')) return 'win32';
    if (ua.includes('linux')) return 'linux';
  }
  return 'other';
}

export const desktopPlatform: DesktopPlatform = getDesktopPlatform();
export const isMacPlatform = desktopPlatform === 'darwin';

/** Format a primary-modifier shortcut label for the current OS (e.g. `⌘K` on macOS, `Ctrl+K` elsewhere). */
export function formatModShortcut(key: string): string {
  return isMacPlatform ? `⌘${key}` : `Ctrl+${key}`;
}

/** OS-appropriate trash/recycle bin noun in Chinese UI copy. */
export const TRASH_NOUN = isMacPlatform ? '废纸篓' : '回收站';
