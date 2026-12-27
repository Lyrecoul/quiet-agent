import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { ToolResultImage } from '../protocol/items.js';
import { parseSseStream } from '../providers/sse.js';
import {
  createLinkedAbortController,
  fetchWithConnectTimeoutManaged,
  fetchWithTimeout,
  readResponseTextBounded,
} from '../shared/http.js';
import { buildSanitizedEnv } from '../sandbox/sandbox.js';
import {
  buildMcpNamespacedToolName,
  DEFAULT_MCP_TIMEOUT_MS,
  formatMcpErrorMessage,
  inferMcpToolRisk,
  sanitizeMcpInputSchema,
} from './helpers.js';
import type {
  McpServerConfig,
  McpToolAnnotations,
  McpToolDescriptor,
} from './types.js';

export type McpFetchImpl = typeof fetch;

const MAX_MCP_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_MCP_IMAGE_BYTES = 4 * 1024 * 1024;

/**
 * Safely quotes a single argument for Windows cmd.exe batch execution (/d /s /c "...").
 * Rejects control characters, quotes, and delayed-expansion tokens that cmd.exe cannot safely escape.
 */
function quoteWinCmdArg(arg: string): string {
  const clean = String(arg ?? '');
  if (/[\r\n\0"!]/.test(clean)) {
    throw new Error(
      'Windows .cmd/.bat 启动参数包含不安全字符（引号、感叹号或控制字符），请改用可执行文件或直接通过 node 启动脚本'
    );
  }
  if (clean === '') {
    return '""';
  }
  if (!/[\s\t&|<>^();,=]/.test(clean)) {
    return clean;
  }
  // Wrap in quotes to neutralize `& | < > ^ ( ) ; , =` and spaces, then split `%` outside quotes as `"^%"`
  // so cmd.exe passes literal `%` without expanding `%VAR%`.
  return `"${clean}"`.replace(/%/g, '"^%"');
}

/**
 * Windows-safe stdio spawn resolver.
 * Resolves commands on Windows (handling .cmd/.bat shims, PATHEXT, and well-known node shims)
 * and returns the appropriate command, args, and windowsVerbatimArguments options.
 */
export function resolveStdioSpawnSpec(
  command: string,
  args: readonly string[],
  options?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    checkFileExists?: (p: string) => boolean;
  }
): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const checkExists = options?.checkFileExists ?? existsSync;

  const trimmedCmd = command.trim();
  if (platform !== 'win32') {
    return { command: trimmedCmd, args: [...args] };
  }

  const wellKnownShims = new Set(['npx', 'npm', 'pnpm', 'yarn', 'corepack', 'pnpx', 'bunx']);
  const isBatchShim = /\.(cmd|bat)$/i.test(trimmedCmd);
  const isNativeExe = /\.(exe|com)$/i.test(trimmedCmd);
  let resolvedCmd = trimmedCmd;

  if (!isBatchShim && !isNativeExe && !/[\\/]/.test(trimmedCmd)) {
    const pathEnv = env.PATH ?? env.Path ?? '';
    const pathExtEnv = env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD';
    const pathDirs = pathEnv.split(';').map((d) => d.trim()).filter(Boolean);
    const extList = pathExtEnv.split(';').map((e) => e.trim()).filter(Boolean);

    let found: string | undefined;
    for (const dir of pathDirs) {
      for (const ext of extList) {
        const withExt = path.win32.join(dir, `${trimmedCmd}${ext}`);
        if (checkExists(withExt)) {
          found = withExt;
          break;
        }
      }
      if (found) break;
    }

    if (found) {
      resolvedCmd = found;
      if (/\.(exe|com)$/i.test(found)) {
        return { command: found, args: [...args] };
      }
    } else {
      const lower = path.win32.basename(trimmedCmd, path.win32.extname(trimmedCmd)).toLowerCase();
      if (wellKnownShims.has(lower)) {
        resolvedCmd = `${trimmedCmd}.cmd`;
      }
    }
  }

  if (/\.(cmd|bat)$/i.test(resolvedCmd)) {
    const comSpec = env.ComSpec || env.COMSPEC || 'cmd.exe';
    const allArgs = [resolvedCmd, ...args];
    const quotedCmdLine = allArgs.map(quoteWinCmdArg).join(' ');
    // cmd.exe /d /s /c "..." with /s stripping outer quotes
    const finalCmdLine = `"${quotedCmdLine}"`;
    return {
      command: comSpec,
      args: ['/d', '/s', '/c', finalCmdLine],
      windowsVerbatimArguments: true,
    };
  }

  return {
    command: resolvedCmd,
    args: [...args],
  };
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: JsonRpcError;
  method?: string;
  params?: unknown;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface McpInitializeInfo {
  protocolVersion: string;
  serverInfo?: { name: string; version?: string };
}

export interface McpToolCallOutput {
  isError: boolean;
  outputText: string;
  images?: ToolResultImage[];
}

export interface McpClientOptions {
  config: McpServerConfig;
  resolvedSecretEnv?: Record<string, string>;
  resolvedSecretHeaders?: Record<string, string>;
  fetchImpl?: McpFetchImpl;
  onLog?: (line: string) => void;
  onUnexpectedClose?: (reason: string) => void;
}

const MAX_TOOL_OUTPUT_CHARS = 32_000;
const MAX_PAGINATION_PAGES = 20;
const MAX_STDIO_BUFFER_CHARS = 8 * 1024 * 1024;

function formatMcpContentResult(rawResult: unknown): McpToolCallOutput {
  if (!rawResult || typeof rawResult !== 'object') {
    return {
      isError: false,
      outputText: rawResult === undefined ? '(无返回内容)' : String(rawResult),
    };
  }

  const obj = rawResult as {
    isError?: boolean;
    content?: Array<Record<string, unknown>>;
    structuredContent?: unknown;
  };
  const isError = Boolean(obj.isError);
  const textParts: string[] = [];
  const images: ToolResultImage[] = [];

  if (Array.isArray(obj.content)) {
    for (const block of obj.content) {
      if (!block || typeof block !== 'object') continue;
      const type = String(block.type ?? '');
      if (type === 'text' && typeof block.text === 'string') {
        textParts.push(block.text);
      } else if (type === 'image' && typeof block.data === 'string') {
        const mimeType = typeof block.mimeType === 'string' ? block.mimeType : 'image/png';
        const dataUrl = block.data.startsWith('data:')
          ? block.data
          : `data:${mimeType};base64,${block.data}`;
        const rawB64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : block.data;
        const approxBytes = Math.floor((rawB64.length * 3) / 4);
        if (approxBytes > MAX_MCP_IMAGE_BYTES) {
          textParts.push(`[image omitted: ${mimeType} exceeds 4MB limit]`);
        } else {
          if (images.length < 4) {
            images.push({ mimeType, dataUrl });
          }
          textParts.push(`[image: ${mimeType}]`);
        }
      } else if (type === 'resource' && block.resource && typeof block.resource === 'object') {
        const res = block.resource as { uri?: string; text?: string; mimeType?: string };
        if (typeof res.text === 'string') {
          textParts.push(res.uri ? `[resource: ${res.uri}]\n${res.text}` : res.text);
        } else if (res.uri) {
          textParts.push(`[resource: ${res.uri} (${res.mimeType ?? 'binary'})]`);
        }
      } else {
        textParts.push(JSON.stringify(block));
      }
    }
  }

  if (textParts.length === 0 && obj.structuredContent !== undefined) {
    textParts.push(JSON.stringify(obj.structuredContent, null, 2));
  }

  let outputText = textParts.join('\n\n').trim() || '(工具执行完成，无文本输出)';
  if (outputText.length > MAX_TOOL_OUTPUT_CHARS) {
    outputText = `${outputText.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n\n…[输出已截断，共 ${outputText.length} 字符]`;
  }

  return {
    isError,
    outputText,
    images: images.length > 0 ? images : undefined,
  };
}

/**
 * Spec-compliant zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 client.
 * Supports `stdio`, `streamable-http` (2025-03-26), and legacy `sse` (2024-11-05) transports.
 */
export class McpClientSession {
  private readonly config: McpServerConfig;
  private readonly resolvedSecretEnv: Record<string, string>;
  private readonly resolvedSecretHeaders: Record<string, string>;
  private readonly fetchImpl: McpFetchImpl;
  private readonly onLog?: (line: string) => void;
  private readonly onUnexpectedClose?: (reason: string) => void;

  private nextId = 1;
  private closed = false;
  private pending = new Map<number, PendingRpc>();

  // stdio state
  private child: ChildProcess | null = null;
  private stdoutBuf = '';
  private stdoutDecoder = new StringDecoder('utf-8');
  private stderrDecoder = new StringDecoder('utf-8');

  // HTTP / SSE state
  private sessionId: string | null = null;
  private sseAbort: AbortController | null = null;
  private ssePostUrl: string | null = null;

  public info: McpInitializeInfo | null = null;

  constructor(options: McpClientOptions) {
    this.config = options.config;
    this.resolvedSecretEnv = options.resolvedSecretEnv ?? {};
    this.resolvedSecretHeaders = options.resolvedSecretHeaders ?? {};
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.onLog = options.onLog;
    this.onUnexpectedClose = options.onUnexpectedClose;
  }

  private log(line: string): void {
    const trimmed = line.trim();
    if (trimmed) {
      this.onLog?.(trimmed.slice(0, 500));
    }
  }

  private getTimeoutMs(): number {
    return Math.max(3_000, Math.min(180_000, this.config.timeoutMs || DEFAULT_MCP_TIMEOUT_MS));
  }

  private buildHttpHeaders(extra?: Record<string, string>): Record<string, string> {
    const merged: Record<string, string> = {
      ...(this.config.headers ?? {}),
      ...this.resolvedSecretHeaders,
      ...(extra ?? {}),
    };
    if (this.sessionId) {
      merged['Mcp-Session-Id'] = this.sessionId;
    }
    return merged;
  }

  private rejectAllPending(reason: string): void {
    for (const [id, p] of this.pending.entries()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private handleIncomingJsonRpc(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let msg: JsonRpcResponse;
    try {
      msg = JSON.parse(trimmed) as JsonRpcResponse;
    } catch {
      this.log(`[stdout] ${trimmed}`);
      return;
    }

    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(`MCP 错误 (${msg.error.code}): ${msg.error.message}`));
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  private startStdioProcess(): void {
    const command = this.config.command?.trim();
    if (!command) {
      throw new Error('stdio 传输缺少启动命令（command）');
    }
    const args = this.config.args ?? [];
    const mergedEnv: NodeJS.ProcessEnv = {
      ...buildSanitizedEnv(process.env, true),
      ...(this.config.env ?? {}),
      ...this.resolvedSecretEnv,
    };

    const spawnSpec = resolveStdioSpawnSpec(command, args, { env: mergedEnv });
    const isPosix = process.platform !== 'win32';
    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: this.config.cwd?.trim() || undefined,
      env: mergedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: isPosix,
      windowsHide: true,
      windowsVerbatimArguments: Boolean(spawnSpec.windowsVerbatimArguments),
    });
    this.child = child;
    this.stdoutBuf = '';
    this.stdoutDecoder = new StringDecoder('utf-8');
    this.stderrDecoder = new StringDecoder('utf-8');

    // Prevent uncaught EPIPE crashes when child exits before stdin write finishes
    child.stdin?.on('error', () => {
      // Handled via write callback / child close
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      this.stdoutBuf += this.stdoutDecoder.write(chunk);
      if (this.stdoutBuf.length > MAX_STDIO_BUFFER_CHARS) {
        const msg = `MCP stdio stdout 缓冲区超过上限 (${MAX_STDIO_BUFFER_CHARS} chars)`;
        this.stdoutBuf = '';
        this.log(msg);
        this.rejectAllPending(msg);
        void this.close();
        return;
      }
      let offset = 0;
      while (offset < this.stdoutBuf.length) {
        const nlIdx = this.stdoutBuf.indexOf('\n', offset);
        if (nlIdx === -1) break;
        const line = this.stdoutBuf.slice(offset, nlIdx);
        offset = nlIdx + 1;
        this.handleIncomingJsonRpc(line);
      }
      if (offset > 0) {
        this.stdoutBuf = this.stdoutBuf.slice(offset);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = this.stderrDecoder.write(chunk);
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) this.log(`[stderr] ${line}`);
      }
    });

    child.on('error', (err) => {
      const msg = formatMcpErrorMessage(err, { command });
      this.log(msg);
      this.rejectAllPending(msg);
      if (!this.closed) {
        this.closed = true;
        this.onUnexpectedClose?.(msg);
      }
    });

    child.on('close', (code, signal) => {
      const reason = `MCP 进程已退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）`;
      this.rejectAllPending(reason);
      if (!this.closed) {
        this.closed = true;
        this.log(reason);
        this.onUnexpectedClose?.(reason);
      }
    });
  }

  private async startLegacySseConnection(): Promise<void> {
    const rawUrl = this.config.url?.trim();
    if (!rawUrl) {
      throw new Error('SSE 传输缺少服务器地址（url）');
    }
    const baseUrl = new URL(rawUrl);
    const controller = new AbortController();
    this.sseAbort = controller;

    const { response: res, cleanup: cleanupConnect } = await fetchWithConnectTimeoutManaged(
      this.fetchImpl,
      baseUrl.toString(),
      {
        method: 'GET',
        headers: this.buildHttpHeaders({ Accept: 'text/event-stream' }),
        signal: controller.signal,
      },
      this.getTimeoutMs()
    );

    if (!res.ok || !res.body) {
      cleanupConnect();
      throw new Error(`SSE 连接失败（HTTP ${res.status}）`);
    }

    await new Promise<void>((resolveEndpoint, rejectEndpoint) => {
      let endpointResolved = false;
      const endpointTimer = setTimeout(() => {
        if (!endpointResolved) {
          endpointResolved = true;
          controller.abort();
          rejectEndpoint(new Error('等待 SSE endpoint 事件超时'));
        }
      }, this.getTimeoutMs());
      endpointTimer.unref?.();

      const pump = async () => {
        try {
          for await (const ev of parseSseStream(res.body, controller.signal)) {
            if (this.closed) break;
            const eventName = ev.event || 'message';
            if (eventName === 'endpoint') {
              const resolvedUrl = new URL(ev.data.trim(), baseUrl);
              if (
                (resolvedUrl.protocol !== 'http:' && resolvedUrl.protocol !== 'https:') ||
                resolvedUrl.origin !== baseUrl.origin
              ) {
                throw new Error(
                  `拒绝跨源或非 HTTP(S) 的 SSE endpoint 重定向：${resolvedUrl.origin}`
                );
              }
              this.ssePostUrl = resolvedUrl.toString();
              if (!endpointResolved) {
                endpointResolved = true;
                clearTimeout(endpointTimer);
                resolveEndpoint();
              }
            } else if (eventName === 'message') {
              this.handleIncomingJsonRpc(ev.data);
            }
          }
          if (!endpointResolved) {
            endpointResolved = true;
            clearTimeout(endpointTimer);
            rejectEndpoint(new Error('SSE 流在返回 endpoint 前已关闭'));
          } else if (!this.closed) {
            this.closed = true;
            this.rejectAllPending('SSE 连接已断开');
            this.onUnexpectedClose?.('SSE 连接已断开');
          }
        } catch (err) {
          const msg = formatMcpErrorMessage(err, {
            url: rawUrl,
            timeoutMs: this.getTimeoutMs(),
          });
          if (!endpointResolved) {
            endpointResolved = true;
            clearTimeout(endpointTimer);
            rejectEndpoint(new Error(msg));
          } else if (!this.closed) {
            this.closed = true;
            this.rejectAllPending(msg);
            this.onUnexpectedClose?.(msg);
          }
        } finally {
          clearTimeout(endpointTimer);
          cleanupConnect();
        }
      };

      void pump();
    });
  }

  private async sendRequest(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (this.closed) {
      throw new Error('MCP 会话已关闭');
    }

    const id = this.nextId++;
    const payload: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params ? { params } : {}),
    };

    if (this.config.transport === 'stdio') {
      if (!this.child?.stdin || this.child.stdin.destroyed) {
        throw new Error('MCP stdio 进程管道不可用');
      }
      if (signal?.aborted) {
        throw new Error(`MCP 请求 ${method} 已取消`);
      }
      return new Promise<unknown>((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            signal?.removeEventListener('abort', onAbort);
            rejectPromise(new Error(`MCP 请求 ${method} 超时`));
          }
        }, this.getTimeoutMs());

        const onAbort = () => {
          if (this.pending.delete(id)) {
            clearTimeout(timer);
            rejectPromise(new Error(`MCP 请求 ${method} 已取消`));
          }
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        this.pending.set(id, {
          resolve: (val) => {
            signal?.removeEventListener('abort', onAbort);
            resolvePromise(val);
          },
          reject: (err) => {
            signal?.removeEventListener('abort', onAbort);
            rejectPromise(err);
          },
          timer,
        });

        this.child!.stdin!.write(`${JSON.stringify(payload)}\n`, 'utf-8', (err) => {
          if (err && this.pending.delete(id)) {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            rejectPromise(new Error(`写入 MCP stdin 失败：${err.message}`));
          }
        });
      });
    }

    if (this.config.transport === 'sse') {
      if (!this.ssePostUrl) {
        throw new Error('SSE endpoint 尚未就绪');
      }
      if (signal?.aborted) {
        throw new Error(`MCP SSE 请求 ${method} 已取消`);
      }
      const postUrl = this.ssePostUrl;
      return new Promise<unknown>((resolvePromise, rejectPromise) => {
        const linked = createLinkedAbortController(signal);

        const cleanupEntry = () => {
          linked.cleanup();
        };

        const timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            cleanupEntry();
            linked.controller.abort();
            rejectPromise(new Error(`MCP SSE 请求 ${method} 超时`));
          }
        }, this.getTimeoutMs());
        timer.unref?.();

        const onAbort = () => {
          if (this.pending.delete(id)) {
            clearTimeout(timer);
            cleanupEntry();
            rejectPromise(new Error(`MCP SSE 请求 ${method} 已取消`));
          }
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        this.pending.set(id, {
          resolve: (val) => {
            cleanupEntry();
            signal?.removeEventListener('abort', onAbort);
            resolvePromise(val);
          },
          reject: (err) => {
            cleanupEntry();
            signal?.removeEventListener('abort', onAbort);
            rejectPromise(err);
          },
          timer,
        });

        void this.fetchImpl(postUrl, {
          method: 'POST',
          headers: this.buildHttpHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(payload),
          signal: linked.signal,
        })
          .then(async (res) => {
            if (!res.ok) {
              const errText = await readResponseTextBounded(res, 64 * 1024, linked.signal).catch(() => '');
              if (this.pending.delete(id)) {
                clearTimeout(timer);
                cleanupEntry();
                signal?.removeEventListener('abort', onAbort);
                rejectPromise(
                  new Error(`MCP SSE POST 失败（HTTP ${res.status}）${errText ? `: ${errText.slice(0, 160)}` : ''}`)
                );
              }
              return;
            }
            const ct = res.headers.get('content-type') ?? '';
            if (ct.includes('application/json')) {
              const bodyText = await readResponseTextBounded(res, MAX_MCP_RESPONSE_BYTES, linked.signal);
              if (bodyText.trim()) {
                this.handleIncomingJsonRpc(bodyText);
              }
            }
          })
          .catch((err) => {
            if (this.pending.delete(id)) {
              clearTimeout(timer);
              cleanupEntry();
              signal?.removeEventListener('abort', onAbort);
              rejectPromise(
                new Error(
                  formatMcpErrorMessage(err, {
                    url: postUrl,
                    timeoutMs: this.getTimeoutMs(),
                  })
                )
              );
            }
          });
      });
    }

    // Streamable HTTP (MCP 2025-03-26)
    const rawUrl = this.config.url?.trim();
    if (!rawUrl) {
      throw new Error('Streamable HTTP 传输缺少服务器地址（url）');
    }

    const linked = createLinkedAbortController(signal, this.getTimeoutMs());

    try {
      const res = await this.fetchImpl(rawUrl, {
        method: 'POST',
        headers: this.buildHttpHeaders({
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        }),
        body: JSON.stringify(payload),
        signal: linked.signal,
      });

      const sid = res.headers.get('mcp-session-id') ?? res.headers.get('Mcp-Session-Id');
      if (sid) {
        this.sessionId = sid;
      }

      if (!res.ok) {
        const errBody = await readResponseTextBounded(res, 64 * 1024, linked.signal).catch(() => '');
        throw new Error(
          `MCP HTTP 错误（${res.status}）${errBody ? `: ${errBody.slice(0, 200)}` : ''}`
        );
      }

      const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
      if (contentType.includes('text/event-stream')) {
        for await (const frame of parseSseStream(res.body, linked.signal)) {
          let msg: JsonRpcResponse;
          try {
            msg = JSON.parse(frame.data) as JsonRpcResponse;
          } catch {
            continue;
          }
          if (msg.id === id) {
            if (msg.error) {
              throw new Error(`MCP 错误 (${msg.error.code}): ${msg.error.message}`);
            }
            return msg.result;
          }
        }
        throw new Error(`MCP Streamable HTTP 响应中未找到请求 #${id} 的结果`);
      }

      const rawText = await readResponseTextBounded(res, MAX_MCP_RESPONSE_BYTES, linked.signal);
      let parsed: JsonRpcResponse;
      try {
        parsed = JSON.parse(rawText) as JsonRpcResponse;
      } catch {
        throw new Error(`MCP HTTP 返回非 JSON 响应：${rawText.slice(0, 160)}`);
      }
      if (parsed.error) {
        throw new Error(`MCP 错误 (${parsed.error.code}): ${parsed.error.message}`);
      }
      return parsed.result;
    } catch (err) {
      if (linked.didTimeout()) {
        const sec = Math.max(1, Math.round(this.getTimeoutMs() / 1000));
        throw new Error(`连接服务器超时（超过 ${sec} 秒），请检查服务响应或适当调大超时时间`);
      }
      throw err;
    } finally {
      linked.cleanup();
    }
  }

  private async sendNotification(method: string, params?: Record<string, unknown>): Promise<void> {
    if (this.closed) return;
    const payload: JsonRpcRequest = {
      jsonrpc: '2.0',
      method,
      ...(params ? { params } : {}),
    };

    if (this.config.transport === 'stdio') {
      if (this.child?.stdin && !this.child.stdin.destroyed) {
        this.child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf-8');
      }
      return;
    }

    const targetUrl =
      this.config.transport === 'sse' ? this.ssePostUrl : this.config.url?.trim();
    if (!targetUrl) return;

    try {
      await fetchWithTimeout(
        this.fetchImpl,
        targetUrl,
        {
          method: 'POST',
          headers: this.buildHttpHeaders({
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          }),
          body: JSON.stringify(payload),
        },
        5_000
      );
    } catch {
      // Notifications are best-effort
    }
  }

  async connect(): Promise<McpInitializeInfo> {
    if (this.config.transport === 'stdio') {
      this.startStdioProcess();
    } else if (this.config.transport === 'sse') {
      await this.startLegacySseConnection();
    } else if (!this.config.url?.trim()) {
      throw new Error('Streamable HTTP 传输缺少服务器地址（url）');
    }

    const result = (await this.sendRequest('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: {
        name: 'quiet-agent',
        version: '0.1.0',
      },
    })) as {
      protocolVersion?: string;
      serverInfo?: { name?: string; version?: string };
    } | null;

    this.info = {
      protocolVersion: result?.protocolVersion || '2025-03-26',
      serverInfo: result?.serverInfo?.name
        ? { name: result.serverInfo.name, version: result.serverInfo.version }
        : undefined,
    };

    await this.sendNotification('notifications/initialized');
    return this.info;
  }

  async listTools(): Promise<McpToolDescriptor[]> {
    const discovered: McpToolDescriptor[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_PAGINATION_PAGES; page++) {
      const res = (await this.sendRequest(
        'tools/list',
        cursor ? { cursor } : undefined
      )) as {
        tools?: Array<{
          name?: string;
          description?: string;
          inputSchema?: unknown;
          annotations?: McpToolAnnotations;
        }>;
        nextCursor?: string;
      } | null;

      if (Array.isArray(res?.tools)) {
        for (const rawTool of res.tools) {
          const origName = rawTool?.name?.trim();
          if (!origName) continue;
          const annotations = rawTool.annotations;
          discovered.push({
            serverId: this.config.id,
            name: origName,
            namespacedName: buildMcpNamespacedToolName(this.config.slug, origName),
            description:
              rawTool.description?.trim() || `MCP tool "${origName}" from ${this.config.name}`,
            inputSchema: sanitizeMcpInputSchema(rawTool.inputSchema),
            annotations,
            defaultRisk: inferMcpToolRisk(annotations),
          });
        }
      }

      if (!res?.nextCursor || res.nextCursor === cursor) break;
      cursor = res.nextCursor;
    }

    return discovered;
  }

  async callTool(
    originalToolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<McpToolCallOutput> {
    const result = await this.sendRequest(
      'tools/call',
      {
        name: originalToolName,
        arguments: args,
      },
      signal
    );
    return formatMcpContentResult(result);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.rejectAllPending('MCP 连接已主动关闭');

    if (this.sseAbort) {
      this.sseAbort.abort();
      this.sseAbort = null;
    }

    if (this.config.transport === 'streamable-http' && this.sessionId && this.config.url) {
      try {
        await fetchWithTimeout(
          this.fetchImpl,
          this.config.url,
          {
            method: 'DELETE',
            headers: this.buildHttpHeaders(),
          },
          3_000
        );
      } catch {
        // Ignore session cleanup errors
      }
      this.sessionId = null;
    }

    if (this.child) {
      const proc = this.child;
      this.child = null;
      const isPosix = process.platform !== 'win32';
      const sendSignal = (sig: NodeJS.Signals) => {
        if (proc.exitCode !== null || proc.signalCode !== null) return;
        try {
          if (isPosix && proc.pid) {
            process.kill(-proc.pid, sig);
            return;
          }
        } catch {
          // fallback to direct kill
        }
        try {
          proc.kill(sig);
        } catch {
          // already exited
        }
      };

      if (!isPosix && proc.pid) {
        try {
          const killer = spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          killer.on('error', () => {
            sendSignal('SIGTERM');
          });
        } catch {
          sendSignal('SIGTERM');
        }
      } else {
        sendSignal('SIGTERM');
      }

      if (proc.exitCode === null && proc.signalCode === null) {
        await new Promise<void>((resolveExit) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(killTimer);
            clearTimeout(settleTimer);
            proc.removeListener('close', finish);
            proc.removeListener('exit', finish);
            resolveExit();
          };
          proc.once('close', finish);
          proc.once('exit', finish);
          const killTimer = setTimeout(() => {
            if (proc.exitCode === null && proc.signalCode === null) {
              sendSignal('SIGKILL');
            }
          }, 1_500);
          killTimer.unref?.();
          const settleTimer = setTimeout(finish, 2_000);
          settleTimer.unref?.();
        });
      }
    }
  }
}
