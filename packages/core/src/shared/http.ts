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
  const { response, cleanup } = await fetchWithConnectTimeoutManaged(
    fetchImpl,
    input,
    init,
    connectTimeoutMs
  );
  // Best-effort cleanup when the parent signal fires or the body stream finishes isn't possible
  // without wrapping the stream; keep backward compatibility by detaching only if no body exists.
  if (!response.body) {
    cleanup();
  }
  return response;
}

/**
 * Managed variant of `fetchWithConnectTimeout` returning an explicit `cleanup()` callback
 * so callers can detach the parent AbortSignal listener in their `finally` block.
 */
export async function fetchWithConnectTimeoutManaged(
  fetchImpl: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  connectTimeoutMs: number
): Promise<{ response: Response; cleanup: () => void; controller: AbortController }> {
  const linked = createLinkedAbortController(init?.signal ?? undefined, connectTimeoutMs);
  try {
    const response = await fetchImpl(input, {
      ...init,
      signal: linked.signal,
    });
    linked.clearTimer();
    return { response, cleanup: linked.cleanup, controller: linked.controller };
  } catch (err) {
    linked.cleanup();
    throw err;
  }
}

/**
 * Reads a Response body as UTF-8 text while enforcing a maximum byte cap.
 */
export async function readResponseTextBounded(
  res: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<string> {
  const contentLength = res.headers.get('content-length');
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
      throw new Error(`响应体超过上限（${maxBytes} bytes）`);
    }
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`响应体超过上限（${maxBytes} bytes）`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          throw new Error(`响应体超过上限（${maxBytes} bytes）`);
        }
        chunks.push(value);
      }
    }
  } catch (err) {
    void reader.cancel().catch(() => {});
    throw err;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(merged);
}

/**
 * Fetches a URL and reads its full text body under a single timeout and byte limit.
 */
export async function fetchTextWithTimeout(
  fetchImpl: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  timeoutMs: number,
  maxBytes = 8 * 1024 * 1024
): Promise<{ response: Response; text: string }> {
  const linked = createLinkedAbortController(init?.signal ?? undefined, timeoutMs);
  try {
    const response = await fetchImpl(input, {
      ...init,
      signal: linked.signal,
    });
    const text = await readResponseTextBounded(response, maxBytes, linked.signal);
    return { response, text };
  } finally {
    linked.cleanup();
  }
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return true;
  }

  // IPv4 literal check
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  // IPv6 literal check (loopback, unspecified, ULA, link-local, IPv4-mapped)
  if (host.includes(':')) {
    if (host === '::' || host === '::1') return true;
    if (/^(fc|fd)/i.test(host)) return true;
    if (/^fe[89ab]/i.test(host)) return true;
    const mappedV4 = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(host);
    if (mappedV4) {
      return isPrivateOrLocalHostname(mappedV4[1]!);
    }
  }
  return false;
}

/**
 * Validates that a URL is an http(s) URL pointing to a public host (blocks SSRF targets).
 * Set `allowLocalhost: true` only for explicitly user-configured local services (e.g. SearXNG).
 */
export function assertSafePublicHttpUrl(
  rawUrl: string,
  options?: { allowLocalhost?: boolean }
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`无效的 URL：${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`不支持的 URL 协议（仅允许 http/https）：${parsed.protocol}`);
  }
  if (!options?.allowLocalhost && isPrivateOrLocalHostname(parsed.hostname)) {
    throw new Error(`出于安全策略限制，禁止访问内网或本地地址：${parsed.hostname}`);
  }
  return parsed;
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

const TIMEOUT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ESOCKETTIMEDOUT',
]);

const RETRYABLE_NETWORK_CODES = new Set([
  ...TIMEOUT_ERROR_CODES,
  'ECONNRESET',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'ECONNABORTED',
]);

function extractErrorChainInfo(err: unknown): {
  names: string[];
  codes: string[];
  messages: string[];
} {
  const names: string[] = [];
  const codes: string[] = [];
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = err;
  let depth = 0;

  while (cur !== null && cur !== undefined && depth < 6 && !seen.has(cur)) {
    seen.add(cur);
    depth++;
    if (typeof cur === 'object') {
      const obj = cur as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
      if (typeof obj.name === 'string' && obj.name) names.push(obj.name);
      if (typeof obj.code === 'string' && obj.code) codes.push(obj.code);
      if (typeof obj.message === 'string' && obj.message) messages.push(obj.message);
      cur = obj.cause;
    } else {
      const str = String(cur);
      if (str) messages.push(str);
      break;
    }
  }

  return { names, codes, messages };
}

/**
 * Returns true if the error represents a request/connection/SSE-idle timeout.
 */
export function isTimeoutError(err: unknown): boolean {
  const { names, codes, messages } = extractErrorChainInfo(err);
  if (
    names.some((n) => n === 'TimeoutError' || n === 'HeadersTimeoutError' || n === 'ConnectTimeoutError' || n === 'BodyTimeoutError')
  ) {
    return true;
  }
  if (codes.some((c) => TIMEOUT_ERROR_CODES.has(c))) {
    return true;
  }
  const combined = messages.join(' ').toLowerCase();
  return (
    combined.includes('timed out') ||
    combined.includes('timeout') ||
    combined.includes('超时')
  );
}

/**
 * Returns true for transient network failures & timeouts that are safe to retry
 * when no substantive stream output has been emitted yet and the parent signal is not aborted.
 */
export function isRetryableNetworkError(err: unknown, parentSignal?: AbortSignal): boolean {
  if (parentSignal?.aborted) return false;
  if (isTimeoutError(err)) return true;

  const { names, codes, messages } = extractErrorChainInfo(err);
  if (names.some((n) => n === 'AbortError') && !isTimeoutError(err)) {
    return false;
  }
  const combined = messages.join(' ').toLowerCase();
  if (
    codes.includes('ECONNREFUSED') ||
    codes.includes('ENOTFOUND') ||
    codes.includes('ERR_INVALID_URL') ||
    codes.some((c) => c.includes('CERT') || c.includes('SSL') || c.includes('TLS')) ||
    combined.includes('econnrefused') ||
    combined.includes('connection refused') ||
    combined.includes('enotfound') ||
    combined.includes('getaddrinfo') ||
    combined.includes('certificate') ||
    combined.includes('self-signed')
  ) {
    return false;
  }
  if (codes.some((c) => RETRYABLE_NETWORK_CODES.has(c))) {
    return true;
  }
  return (
    combined.includes('fetch failed') ||
    combined.includes('network error') ||
    combined.includes('networkerror') ||
    combined.includes('failed to fetch') ||
    combined.includes('socket hang up') ||
    combined.includes('other side closed') ||
    combined.includes('connection reset') ||
    combined.includes('econnreset') ||
    combined.includes('terminated')
  );
}

function extractTimeoutSecondsText(messages: string[]): string | null {
  const joined = messages.join(' ');
  const msMatch = /(\d+)\s*ms/i.exec(joined);
  if (msMatch) {
    const ms = Number(msMatch[1]);
    if (Number.isFinite(ms) && ms > 0) {
      return `${Math.max(1, Math.round(ms / 1000))} 秒`;
    }
  }
  const secMatch = /(\d+(?:\.\d+)?)\s*(?:s|sec|seconds|秒)/i.exec(joined);
  if (secMatch) {
    return `${secMatch[1]} 秒`;
  }
  return null;
}

/**
 * Translates low-level English network, timeout, TLS, and SSE stream errors into
 * concise, user-friendly Chinese messages.
 */
export function formatFriendlyNetworkError(err: unknown): string {
  const { codes, messages } = extractErrorChainInfo(err);
  const combinedRaw = messages.join(' · ').trim();
  const lower = combinedRaw.toLowerCase();

  if (lower.includes('sse stream idle timeout')) {
    const secText = extractTimeoutSecondsText(messages);
    return `流式响应空闲超时${secText ? `（超过 ${secText} 未收到模型新分片）` : ''}，请检查网络稳定性或稍后重试`;
  }

  if (isTimeoutError(err)) {
    const secText = extractTimeoutSecondsText(messages);
    return `请求连接超时${secText ? `（等待服务器响应超过 ${secText}）` : ''}，请检查网络、代理设置或服务商可用性`;
  }

  if (codes.includes('ECONNREFUSED') || lower.includes('econnrefused') || lower.includes('connection refused')) {
    return '连接被目标服务器拒绝（ECONNREFUSED），请确认接口地址、端口或本地服务是否已启动';
  }

  if (codes.includes('ENOTFOUND') || lower.includes('enotfound') || lower.includes('getaddrinfo')) {
    return '无法解析服务器域名（ENOTFOUND），请检查网络连接或 API Base URL 是否拼写正确';
  }

  if (codes.includes('EAI_AGAIN') || lower.includes('eai_again')) {
    return 'DNS 解析暂时超时（EAI_AGAIN），请检查网络或 DNS 配置后重试';
  }

  if (
    codes.includes('ECONNRESET') ||
    codes.includes('EPIPE') ||
    codes.includes('UND_ERR_SOCKET') ||
    codes.includes('UND_ERR_CLOSED') ||
    lower.includes('econnreset') ||
    lower.includes('socket hang up') ||
    lower.includes('other side closed') ||
    lower.includes('connection reset')
  ) {
    return '网络连接意外断开（对端重置或关闭连接），请检查代理或网络稳定性后重试';
  }

  if (
    codes.includes('ENETUNREACH') ||
    codes.includes('EHOSTUNREACH') ||
    lower.includes('enetunreach') ||
    lower.includes('ehostunreach')
  ) {
    return '无法访问目标网络或主机，请检查本地网络连接与路由/代理设置';
  }

  if (
    codes.some((c) => c.includes('CERT') || c.includes('SSL') || c.includes('TLS')) ||
    lower.includes('certificate') ||
    lower.includes('self-signed') ||
    lower.includes('unable to verify')
  ) {
    return `TLS/SSL 安全证书校验失败（${combinedRaw || '证书不受信任'}），请检查系统代理或 HTTPS 证书配置`;
  }

  if (lower.includes('exceeded maximum buffer size')) {
    return '单次流式响应数据包体积超出安全上限，建议压缩上下文或缩短单轮输出后重试';
  }

  if (lower === 'fetch failed' || lower.startsWith('fetch failed') || lower === 'failed to fetch') {
    const causeHint = messages.slice(1).find((m) => m && m.toLowerCase() !== 'fetch failed');
    return causeHint
      ? `网络请求失败（${causeHint}），请检查网络连接、API 地址或代理配置`
      : '网络请求失败，无法连接到模型服务，请检查网络连接、API Base URL 或代理配置';
  }

  if (lower.includes('terminated')) {
    return '连接在传输过程中被意外终止，请检查网络或服务商状态后重试';
  }

  return combinedRaw || '未知网络请求异常';
}

/**
 * Sleeps for `ms` milliseconds and rejects immediately with AbortError if `signal` aborts.
 */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  if (ms <= 0) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
