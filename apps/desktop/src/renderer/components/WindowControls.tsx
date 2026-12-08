import { useEffect, useState } from 'react';
import type { WindowStateSnapshot } from '@quiet-agent/core';

export function WindowControls() {
  const [winState, setWinState] = useState<WindowStateSnapshot | null>(() => {
    const platform = window.quietAgent?.platform;
    if (!platform) return null;
    return { platform, isMaximized: false, isFullScreen: false, isFocused: true };
  });

  useEffect(() => {
    const api = window.quietAgent;
    if (!api?.getWindowState) return;

    let alive = true;
    const applyState = (next: WindowStateSnapshot) => {
      if (!alive) return;
      setWinState(next);
      const root = document.documentElement;
      root.setAttribute('data-platform', next.platform);
      root.classList.toggle('has-window-controls', next.platform !== 'darwin');
      root.classList.toggle('window-maximized', next.isMaximized);
      root.classList.toggle('window-fullscreen', next.isFullScreen);
      root.classList.toggle('window-blurred', !next.isFocused);
    };

    void api.getWindowState().then(applyState).catch(() => {});
    const unsubscribe = api.onWindowStateChange?.(applyState);

    return () => {
      alive = false;
      unsubscribe?.();
      const root = document.documentElement;
      root.removeAttribute('data-platform');
      root.classList.remove(
        'has-window-controls',
        'window-maximized',
        'window-fullscreen',
        'window-blurred'
      );
    };
  }, []);

  // Only render custom CSD buttons on Linux / Windows inside Electron (macOS uses native traffic lights)
  if (!winState || winState.platform === 'darwin') {
    return null;
  }

  const isExpanded = winState.isMaximized || winState.isFullScreen;

  return (
    <div className="window-controls" role="group" aria-label="窗口控制">
      <span className="window-controls-sep" aria-hidden="true" />
      <button
        type="button"
        className="win-ctrl-btn"
        title="最小化"
        aria-label="最小化窗口"
        onClick={() => void window.quietAgent?.minimizeWindow?.()}
      >
        <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true">
          <path d="M1.5 5.5H9.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
        </svg>
      </button>
      <button
        type="button"
        className="win-ctrl-btn"
        title={isExpanded ? '还原窗口' : '最大化'}
        aria-label={isExpanded ? '还原窗口' : '最大化窗口'}
        onClick={() => void window.quietAgent?.toggleMaximizeWindow?.()}
      >
        {isExpanded ? (
          <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true">
            <rect
              x="1.6"
              y="3.1"
              width="6.3"
              height="6.3"
              rx="1.2"
              stroke="currentColor"
              strokeWidth="1.2"
            />
            <path
              d="M3.6 3.1V2.4C3.6 1.85 4.05 1.4 4.6 1.4H8.6C9.15 1.4 9.6 1.85 9.6 2.4V6.4C9.6 6.95 9.15 7.4 8.6 7.4H7.9"
              stroke="currentColor"
              strokeWidth="1.2"
              strokeLinecap="round"
            />
          </svg>
        ) : (
          <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true">
            <rect
              x="1.75"
              y="1.75"
              width="7.5"
              height="7.5"
              rx="1.4"
              stroke="currentColor"
              strokeWidth="1.25"
            />
          </svg>
        )}
      </button>
      <button
        type="button"
        className="win-ctrl-btn close"
        title="关闭"
        aria-label="关闭窗口"
        onClick={() => void window.quietAgent?.closeWindow?.()}
      >
        <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true">
          <path
            d="M2.2 2.2L8.8 8.8M8.8 2.2L2.2 8.8"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
        </svg>
      </button>
    </div>
  );
}
