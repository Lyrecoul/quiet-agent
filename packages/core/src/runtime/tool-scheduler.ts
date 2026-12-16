import type {
  LocalToolDefinition,
  ToolConcurrencyMode,
  ToolRiskLevel,
} from '../tools/types.js';

export const DEFAULT_MAX_PARALLEL_TOOLS = 6;

/**
 * Resolves the Oh My Pi-inspired concurrency mode (`shared` vs `exclusive`) for a tool call.
 * - `shared` calls can execute concurrently with adjacent `shared` calls in the same batch.
 * - `exclusive` calls act as serialization barriers (wait for prior parallel batch, run alone, block next batch).
 */
export function resolveToolConcurrency(
  toolDef: LocalToolDefinition | undefined,
  parsedArgs: Record<string, unknown> | null,
  riskLevel: ToolRiskLevel
): ToolConcurrencyMode {
  const toolName = toolDef?.name;
  if (toolName === 'ask_user_question') {
    return 'exclusive';
  }
  if (toolName === 'run_command') {
    if (parsedArgs?.background === true) {
      return 'exclusive';
    }
    return riskLevel === 'command_safe' ? 'shared' : 'exclusive';
  }
  if (
    toolName === 'write_file' ||
    toolName === 'edit_file' ||
    toolName === 'stop_background_task'
  ) {
    return 'exclusive';
  }
  if (toolDef?.concurrency) {
    return toolDef.concurrency;
  }
  if (toolDef?.defaultRisk === 'read' || riskLevel === 'read') {
    return 'shared';
  }
  return 'exclusive';
}

export interface ConcurrencyPartitionable {
  concurrency: ToolConcurrencyMode;
  canRunParallel: boolean;
}

export interface ToolExecutionBatch<T> {
  mode: 'parallel' | 'serial';
  items: T[];
}

/**
 * Groups consecutive `shared` & parallelizable tool calls into parallel batches while treating
 * any `exclusive` or non-parallelizable call as a strict serialization barrier.
 */
export function partitionToolCallsByConcurrency<T extends ConcurrencyPartitionable>(
  items: readonly T[]
): Array<ToolExecutionBatch<T>> {
  const batches: Array<ToolExecutionBatch<T>> = [];
  let currentShared: T[] = [];

  const flushShared = () => {
    if (currentShared.length === 0) return;
    if (currentShared.length === 1) {
      batches.push({ mode: 'serial', items: currentShared });
    } else {
      batches.push({ mode: 'parallel', items: currentShared });
    }
    currentShared = [];
  };

  for (const item of items) {
    if (item.concurrency === 'shared' && item.canRunParallel) {
      currentShared.push(item);
    } else {
      flushShared();
      batches.push({ mode: 'serial', items: [item] });
    }
  }
  flushShared();

  return batches;
}

/**
 * Bounded concurrency semaphore for limiting simultaneously active parallel tool executions.
 */
export class ConcurrencySemaphore {
  private readonly limit: number;
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(limit: number) {
    this.limit = Math.max(1, Math.floor(limit));
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const idx = this.waiters.indexOf(wake);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      const wake = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        this.active++;
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(wake);
    });
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) {
      next();
    }
  }
}

/**
 * Push-based AsyncIterable queue so parallel tool workers can stream RunEvents live
 * into an async generator without waiting for the entire batch to settle.
 */
export class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly buffer: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.buffer.push(item);
    }
  }

  drainReady(): T[] {
    if (this.buffer.length === 0) return [];
    return this.buffer.splice(0, this.buffer.length);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter({ value: undefined as unknown as T, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.buffer.length > 0) {
          return Promise.resolve({ value: this.buffer.shift()!, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}
