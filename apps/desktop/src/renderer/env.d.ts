/// <reference types="vite/client" />
import type { QuietAgentBridge } from '@quiet-agent/core';

declare module 'katex' {
  export interface KatexOptions {
    displayMode?: boolean;
    output?: 'html' | 'mathml' | 'htmlAndMathml';
    leqno?: boolean;
    fleqn?: boolean;
    throwOnError?: boolean;
    errorColor?: string;
    macros?: Record<string, string>;
    strict?: boolean | 'ignore' | 'warn' | 'error';
    trust?: boolean;
    maxSize?: number;
    maxExpand?: number;
  }

  const katex: {
    renderToString(tex: string, options?: KatexOptions): string;
  };

  export default katex;
}

declare global {
  interface Window {
    quietAgent?: Partial<QuietAgentBridge>;
  }
}
