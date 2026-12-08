import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/globals.css';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';

// Apply desktop platform chrome attributes before first paint so Linux transparent
// rounded corners and topbar window-control insets never flash on startup.
const desktopPlatform = window.quietAgent?.platform;
if (desktopPlatform) {
  document.documentElement.setAttribute('data-platform', desktopPlatform);
  document.documentElement.classList.toggle('has-window-controls', desktopPlatform !== 'darwin');
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary variant="app">
      <App />
    </ErrorBoundary>
  </StrictMode>
);
