export interface SseEventFrame {
  event?: string;
  data: string;
}

export interface ParseSseOptions {
  maxBufferBytes?: number;
  idleTimeoutMs?: number;
}

const DEFAULT_MAX_SSE_BUFFER_BYTES = 8 * 1024 * 1024;

/**
 * Spec-compliant incremental Server-Sent Events (SSE) parser over Fetch ReadableStream.
 * Handles arbitrary chunk splits, CRLF/LF/CR newlines, multi-line `data:` fields,
 * buffer caps, idle timeouts, and AbortSignal cancellation.
 */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array> | null,
  signal?: AbortSignal,
  options?: ParseSseOptions
): AsyncIterable<SseEventFrame> {
  if (!body) return;

  const maxBufferBytes = options?.maxBufferBytes ?? DEFAULT_MAX_SSE_BUFFER_BYTES;
  const idleTimeoutMs = options?.idleTimeoutMs;
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent: string | undefined;
  let dataLines: string[] = [];
  let dataBytes = 0;
  let reachedDone = false;
  let cancelCalled = false;

  const cancelReaderOnce = (bounded: boolean): Promise<void> | void => {
    if (cancelCalled) return;
    cancelCalled = true;
    const cancelPromise = reader.cancel().catch(() => {});
    if (!bounded) {
      void cancelPromise;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 1_000);
      timer.unref?.();
    });
    return Promise.race([cancelPromise, timeoutPromise]).finally(() => {
      if (timer !== null) clearTimeout(timer);
    });
  };

  const onAbort = () => {
    cancelReaderOnce(false);
  };
  if (signal) {
    if (signal.aborted) {
      cancelReaderOnce(false);
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
      throw new DOMException('Aborted', 'AbortError');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const flush = (): SseEventFrame | null => {
    if (dataLines.length === 0) {
      currentEvent = undefined;
      dataBytes = 0;
      return null;
    }
    const frame: SseEventFrame = {
      event: currentEvent,
      data: dataLines.join('\n'),
    };
    currentEvent = undefined;
    dataLines = [];
    dataBytes = 0;
    return frame;
  };

  const processLine = (line: string): SseEventFrame | null => {
    if (line === '') {
      return flush();
    }
    if (line.startsWith(':')) {
      return null;
    }
    if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim();
      return null;
    }
    if (line.startsWith('data:')) {
      const raw = line.slice(5);
      const val = raw.startsWith(' ') ? raw.slice(1) : raw;
      dataBytes += val.length;
      if (dataBytes > maxBufferBytes) {
        throw new Error(`SSE frame exceeded maximum buffer size (${maxBufferBytes} bytes)`);
      }
      dataLines.push(val);
    }
    return null;
  };

  const readNextChunk = async () => {
    if (!idleTimeoutMs || idleTimeoutMs <= 0) {
      return reader.read();
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            cancelReaderOnce(false);
            reject(new DOMException(`SSE stream idle timeout after ${idleTimeoutMs}ms`, 'TimeoutError'));
          }, idleTimeoutMs);
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  try {
    while (true) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const { value, done } = await readNextChunk();
      if (done) {
        reachedDone = true;
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > maxBufferBytes) {
        throw new Error(`SSE stream exceeded maximum buffer size (${maxBufferBytes} bytes)`);
      }

      // Normalize standalone CR line endings only when not followed by LF (preserve trailing \r if at end of chunk)
      let offset = 0;
      while (offset < buffer.length) {
        const lfIdx = buffer.indexOf('\n', offset);
        const crIdx = buffer.indexOf('\r', offset);

        let lineEnd = -1;
        let step = 1;
        if (lfIdx !== -1 && (crIdx === -1 || lfIdx < crIdx)) {
          lineEnd = lfIdx;
          step = 1;
        } else if (crIdx !== -1) {
          if (crIdx + 1 === buffer.length) {
            // Wait for next chunk in case `\r` is part of `\r\n`
            break;
          }
          lineEnd = crIdx;
          step = buffer[crIdx + 1] === '\n' ? 2 : 1;
        } else {
          break;
        }

        const line = buffer.slice(offset, lineEnd);
        offset = lineEnd + step;
        const frame = processLine(line);
        if (frame) yield frame;
      }

      if (offset > 0) {
        buffer = buffer.slice(offset);
      }
    }

    buffer += decoder.decode();
    if (buffer.length > 0) {
      for (const rawLine of buffer.split(/\r\n|\n|\r/)) {
        const frame = processLine(rawLine);
        if (frame) yield frame;
      }
    }
    const last = flush();
    if (last) yield last;
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
    if (!reachedDone) {
      await cancelReaderOnce(true);
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

export function normalizeBaseUrl(baseUrl: string | undefined, fallback: string): string {
  return (baseUrl?.trim() || fallback).replace(/\/+$/, '');
}
