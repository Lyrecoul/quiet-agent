export interface SseEventFrame {
  event?: string;
  data: string;
}

/**
 * Spec-compliant incremental Server-Sent Events (SSE) parser over Fetch ReadableStream.
 * Handles arbitrary chunk splits, CRLF/LF newlines, multi-line `data:` fields, and AbortSignal.
 */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array> | null,
  signal?: AbortSignal
): AsyncIterable<SseEventFrame> {
  if (!body) return;

  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  const flush = (): SseEventFrame | null => {
    if (dataLines.length === 0) {
      currentEvent = undefined;
      return null;
    }
    const frame: SseEventFrame = {
      event: currentEvent,
      data: dataLines.join('\n'),
    };
    currentEvent = undefined;
    dataLines = [];
    return frame;
  };

  try {
    while (true) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      let lineEnd = buffer.indexOf('\n');
      while (lineEnd !== -1) {
        let line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);

        if (line === '') {
          const frame = flush();
          if (frame) yield frame;
        } else if (line.startsWith(':')) {
          // SSE comment / keep-alive ping
        } else if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          const raw = line.slice(5);
          dataLines.push(raw.startsWith(' ') ? raw.slice(1) : raw);
        }

        lineEnd = buffer.indexOf('\n');
      }
    }

    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      for (const rawLine of buffer.split(/\r?\n/)) {
        if (rawLine.startsWith('data:')) {
          const raw = rawLine.slice(5);
          dataLines.push(raw.startsWith(' ') ? raw.slice(1) : raw);
        } else if (rawLine.startsWith('event:')) {
          currentEvent = rawLine.slice(6).trim();
        }
      }
    }
    const last = flush();
    if (last) yield last;
  } finally {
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
