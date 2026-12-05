/// <reference types="vite/client" />
import type { QuietAgentBridge } from '@quiet-agent/core';

declare global {
  interface Window {
    quietAgent?: Partial<QuietAgentBridge>;
  }
}
