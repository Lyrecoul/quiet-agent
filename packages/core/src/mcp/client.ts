import { spawn, type ChildProcess } from 'node:child_process';
import type { ToolResultImage } from '../protocol/items.js';
import {
  buildMcpNamespacedToolName,
  DEFAULT_MCP_TIMEOUT_MS,
  inferMcpToolRisk,
  sanitizeMcpInputSchema,
} from './helpers.js';
import type {
  McpServerConfig,
  McpToolAnnotations,
  McpToolDescriptor,
} from './types.js';

export type McpFetchImpl = typeof fetch;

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

function extractSsePayloads(rawText: string): Array<{ event: string; data: string }> {
  const blocks = rawText.replace(/\r\n/g, '\n').split(/\n\n+/);
  const events: Array<{ event: string; data: string }> = [];
  for (const block of blocks) {
    if (!block.trim()) continue;
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim() || 'message';
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      events.push({ event: eventName, data: dataLines.join('\n') });
    }
  }
  return events;
}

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
        if (images.length < 4) {
          images.push({ mimeType, dataUrl });
        }
        textParts.push(`[image: ${mimeType}]`);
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
      ...process.env,
      ...(this.config.env ?? {}),
      ...this.resolvedSecretEnv,
    };

    const child = spawn(command, args, {
      cwd: this.config.cwd?.trim() || undefined,
      env: mergedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });
    this.child = child;

    child.stdout?.on('data', (chunk: Buffer) => {
      this.stdoutBuf += chunk.toString('utf-8');
      let nlIdx = this.stdoutBuf.indexOf('\n');
      while (nlIdx !== -1) {
        const line = this.stdoutBuf.slice(0, nlIdx);
        this.stdoutBuf = this.stdoutBuf.slice(nlIdx + 1);
        this.handleIncomingJsonRpc(line);
        nlIdx = this.stdoutBuf.indexOf('\n');
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf-8');
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) this.log(`[stderr] ${line}`);
      }
    });

    child.on('error', (err) => {
      const msg = `无法启动 MCP 进程 (${command}): ${err.message}`;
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

    const connectTimer = setTimeout(() => controller.abort(), this.getTimeoutMs());
    let res: Response;
    try {
      res = await this.fetchImpl(baseUrl.toString(), {
        method: 'GET',
        headers: this.buildHttpHeaders({ Accept: 'text/event-stream' }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(connectTimer);
    }

    if (!res.ok || !res.body) {
      throw new Error(`SSE 连接失败（HTTP ${res.status}）`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    await new Promise<void>((resolveEndpoint, rejectEndpoint) => {
      let endpointResolved = false;
      const endpointTimer = setTimeout(() => {
        if (!endpointResolved) {
          endpointResolved = true;
          rejectEndpoint(new Error('等待 SSE endpoint 事件超时'));
        }
      }, this.getTimeoutMs());

      const pump = async () => {
        try {
          while (!this.closed) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const normalized = buffer.replace(/\r\n/g, '\n');
            const sepIdx = normalized.lastIndexOf('\n\n');
            if (sepIdx === -1) continue;

            const ready = normalized.slice(0, sepIdx);
            buffer = normalized.slice(sepIdx + 2);

            for (const ev of extractSsePayloads(ready)) {
              if (ev.event === 'endpoint') {
                const resolved = new URL(ev.data.trim(), baseUrl).toString();
                this.ssePostUrl = resolved;
                if (!endpointResolved) {
                  endpointResolved = true;
                  clearTimeout(endpointTimer);
                  resolveEndpoint();
                }
              } else if (ev.event === 'message') {
                this.handleIncomingJsonRpc(ev.data);
              }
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
          const msg = err instanceof Error ? err.message : 'SSE 流读取失败';
          if (!endpointResolved) {
            endpointResolved = true;
            clearTimeout(endpointTimer);
            rejectEndpoint(new Error(msg));
          } else if (!this.closed) {
            this.closed = true;
            this.rejectAllPending(msg);
            this.onUnexpectedClose?.(msg);
          }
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
      return new Promise<unknown>((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          rejectPromise(new Error(`MCP 请求 ${method} 超时`));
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
      const postUrl = this.ssePostUrl;
      return new Promise<unknown>((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          rejectPromise(new Error(`MCP SSE 请求 ${method} 超时`));
        }, this.getTimeoutMs());

        const onAbort = () => {
          if (this.pending.delete(id)) {
            clearTimeout(timer);
            rejectPromise(new Error(`MCP SSE 请求 ${method} 已取消`));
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

        void this.fetchImpl(postUrl, {
          method: 'POST',
          headers: this.buildHttpHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(payload),
          signal,
        })
          .then(async (res) => {
            if (!res.ok) {
              const errText = await res.text().catch(() => '');
              if (this.pending.delete(id)) {
                clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                rejectPromise(
                  new Error(`MCP SSE POST 失败（HTTP ${res.status}）${errText ? `: ${errText.slice(0, 160)}` : ''}`)
                );
              }
              return;
            }
            const ct = res.headers.get('content-type') ?? '';
            if (ct.includes('application/json')) {
              const bodyText = await res.text();
              if (bodyText.trim()) {
                this.handleIncomingJsonRpc(bodyText);
              }
            }
          })
          .catch((err) => {
            if (this.pending.delete(id)) {
              clearTimeout(timer);
              signal?.removeEventListener('abort', onAbort);
              rejectPromise(err instanceof Error ? err : new Error(String(err)));
            }
          });
      });
    }

    // Streamable HTTP (MCP 2025-03-26)
    const rawUrl = this.config.url?.trim();
    if (!rawUrl) {
      throw new Error('Streamable HTTP 传输缺少服务器地址（url）');
    }

    const reqAbort = new AbortController();
    const timer = setTimeout(() => reqAbort.abort(), this.getTimeoutMs());
    const onParentAbort = () => reqAbort.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
      const res = await this.fetchImpl(rawUrl, {
        method: 'POST',
        headers: this.buildHttpHeaders({
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        }),
        body: JSON.stringify(payload),
        signal: reqAbort.signal,
      });

      const sid = res.headers.get('mcp-session-id') ?? res.headers.get('Mcp-Session-Id');
      if (sid) {
        this.sessionId = sid;
      }

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(
          `MCP HTTP 错误（${res.status}）${errBody ? `: ${errBody.slice(0, 200)}` : ''}`
        );
      }

      const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
      const rawText = await res.text();

      if (contentType.includes('text/event-stream')) {
        const events = extractSsePayloads(rawText);
        for (const ev of events) {
          try {
            const msg = JSON.parse(ev.data) as JsonRpcResponse;
            if (msg.id === id) {
              if (msg.error) {
                throw new Error(`MCP 错误 (${msg.error.code}): ${msg.error.message}`);
              }
              return msg.result;
            }
          } catch (innerErr) {
            if (innerErr instanceof Error && innerErr.message.startsWith('MCP 错误')) {
              throw innerErr;
            }
          }
        }
        throw new Error(`MCP Streamable HTTP 响应中未找到请求 #${id} 的结果`);
      }

      const parsed = JSON.parse(rawText) as JsonRpcResponse;
      if (parsed.error) {
        throw new Error(`MCP 错误 (${parsed.error.code}): ${parsed.error.message}`);
      }
      return parsed.result;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onParentAbort);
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
      await this.fetchImpl(targetUrl, {
        method: 'POST',
        headers: this.buildHttpHeaders({
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        }),
        body: JSON.stringify(payload),
      });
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
        await this.fetchImpl(this.config.url, {
          method: 'DELETE',
          headers: this.buildHttpHeaders(),
        });
      } catch {
        // Ignore session cleanup errors
      }
      this.sessionId = null;
    }

    if (this.child) {
      const proc = this.child;
      this.child = null;
      try {
        proc.kill('SIGTERM');
        setTimeout(() => {
          if (!proc.killed) {
            try {
              proc.kill('SIGKILL');
            } catch {
              // already exited
            }
          }
        }, 1_500).unref?.();
      } catch {
        // already exited
      }
    }
  }
}
