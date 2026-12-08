import type { ModelDefinition, ThinkingEffort } from '../protocol/models.js';

export interface LinkedAbortResult {
  controller: AbortController;
  signal: AbortSignal;
  clearTimer: () => void;
  cleanup: () => void;
  didTimeout: () => boolean;
}

/**
 * Creates an AbortController linked to an optional parent AbortSignal and an optional timeout.
 * Handles already-aborted parent signals synchronously and guarantees listener/timer cleanup.
 * Browser-safe (zero Node imports).
 */
export function createLinkedAbortController(
  parent?: AbortSignal,
  timeoutMs?: number
): LinkedAbortResult {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const onParentAbort = () => {
    controller.abort(parent?.reason ?? new DOMException('Aborted', 'AbortError'));
  };

  if (parent) {
    if (parent.aborted) {
      onParentAbort();
    } else {
      parent.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  if (timeoutMs && timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, 'TimeoutError'));
    }, timeoutMs);
  }

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const cleanup = () => {
    clearTimer();
    if (parent) {
      parent.removeEventListener('abort', onParentAbort);
    }
  };

  return {
    controller,
    signal: controller.signal,
    clearTimer,
    cleanup,
    didTimeout: () => timedOut,
  };
}

/**
 * Fetch wrapper enforcing a total request timeout.
 * Cleans up the timeout timer once `fetchImpl` settles; pass `signal` through from `init`.
 */
export async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  timeoutMs: number
): Promise<Response> {
  const linked = createLinkedAbortController(init?.signal ?? undefined, timeoutMs);
  try {
    return await fetchImpl(input, {
      ...init,
      signal: linked.signal,
    });
  } finally {
    linked.cleanup();
  }
}

/**
 * Fetch wrapper for streaming requests: applies a connection/first-byte timeout while waiting
 * for response headers, then clears ONLY the connect timer so long-lived streams remain linked
 * to the parent `init.signal` until the caller finishes or aborts.
 */
export async function fetchWithConnectTimeout(
  fetchImpl: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  connectTimeoutMs: number
): Promise<Response> {
  const linked = createLinkedAbortController(init?.signal ?? undefined, connectTimeoutMs);
  try {
    const res = await fetchImpl(input, {
      ...init,
      signal: linked.signal,
    });
    linked.clearTimer();
    return res;
  } catch (err) {
    linked.cleanup();
    throw err;
  }
}

/**
 * Selects the lightest supported thinking effort for internal auxiliary calls
 * (title generation, context compaction, permission decision model).
 */
export function pickMinimalThinkingEffort(model: ModelDefinition): ThinkingEffort | null {
  if (!model.capabilities.reasoning) return null;
  if (model.supportedEfforts.includes('none')) return 'none';
  if (model.supportedEfforts.includes('low')) return 'low';
  return null;
}
