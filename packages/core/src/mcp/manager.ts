import type { AgentMode } from '../protocol/models.js';
import type { ToolExecutionOutput } from '../tools/executor.js';
import type { LocalToolDefinition } from '../tools/types.js';
import { McpClientSession, type McpFetchImpl } from './client.js';
import { formatMcpErrorMessage } from './helpers.js';
import type {
  McpServerConfig,
  McpServerRuntimeState,
  McpServerSnapshot,
  McpToolDescriptor,
} from './types.js';

export interface McpResolvedSecrets {
  env: Record<string, string>;
  headers: Record<string, string>;
}

export interface McpManagerOptions {
  secretResolver?: (serverId: string) => McpResolvedSecrets;
  fetchImpl?: McpFetchImpl;
  onStateChanged?: () => void;
}

const MAX_RECENT_LOGS = 40;

function makeEmptyRuntime(serverId: string): McpServerRuntimeState {
  return {
    serverId,
    status: 'disconnected',
    tools: [],
    recentLogs: [],
  };
}

/**
 * Coordinates lifecycle, tool discovery, namespaced routing, and diagnostics across
 * all configured MCP servers. Zero Electron imports — safe for Main process & Vitest.
 */
export class McpServerManager {
  private readonly secretResolver: (serverId: string) => McpResolvedSecrets;
  private readonly fetchImpl?: McpFetchImpl;
  private readonly onStateChanged?: () => void;

  private readonly sessions = new Map<string, McpClientSession>();
  private readonly runtimes = new Map<string, McpServerRuntimeState>();
  private readonly toolRouting = new Map<
    string,
    { serverId: string; serverName: string; descriptor: McpToolDescriptor }
  >();

  constructor(options: McpManagerOptions = {}) {
    this.secretResolver = options.secretResolver ?? (() => ({ env: {}, headers: {} }));
    this.fetchImpl = options.fetchImpl;
    this.onStateChanged = options.onStateChanged;
  }

  private emitChange(): void {
    this.onStateChanged?.();
  }

  private ensureRuntime(serverId: string): McpServerRuntimeState {
    let rt = this.runtimes.get(serverId);
    if (!rt) {
      rt = makeEmptyRuntime(serverId);
      this.runtimes.set(serverId, rt);
    }
    return rt;
  }

  private appendLog(serverId: string, line: string): void {
    const rt = this.ensureRuntime(serverId);
    const ts = new Date().toTimeString().slice(0, 8);
    rt.recentLogs = [...rt.recentLogs, `[${ts}] ${line}`].slice(-MAX_RECENT_LOGS);
  }

  private rebuildRoutingForServer(serverId: string, serverName: string, tools: McpToolDescriptor[]): void {
    for (const [key, entry] of this.toolRouting.entries()) {
      if (entry.serverId === serverId) {
        this.toolRouting.delete(key);
      }
    }
    const shortId = serverId.replace(/[^a-zA-Z0-9_-]/g, '').slice(-6) || 'srv';
    for (const descriptor of tools) {
      let routeKey = descriptor.namespacedName;
      const existing = this.toolRouting.get(routeKey);
      if (existing && existing.serverId !== serverId) {
        const suffix = `_${shortId}`;
        routeKey = `${descriptor.namespacedName.slice(0, Math.max(1, 64 - suffix.length))}${suffix}`;
        let attempt = 2;
        while (
          this.toolRouting.has(routeKey) &&
          this.toolRouting.get(routeKey)!.serverId !== serverId
        ) {
          const numberedSuffix = `_${shortId}_${attempt++}`;
          routeKey = `${descriptor.namespacedName.slice(0, Math.max(1, 64 - numberedSuffix.length))}${numberedSuffix}`;
        }
      }
      this.toolRouting.set(routeKey, {
        serverId,
        serverName,
        descriptor: routeKey === descriptor.namespacedName ? descriptor : { ...descriptor, namespacedName: routeKey },
      });
    }
  }

  getRuntimeState(serverId: string): McpServerRuntimeState {
    const rt = this.runtimes.get(serverId);
    return rt
      ? { ...rt, tools: [...rt.tools], recentLogs: [...rt.recentLogs] }
      : makeEmptyRuntime(serverId);
  }

  getSnapshots(configs: readonly McpServerConfig[]): McpServerSnapshot[] {
    return configs.map((config) => ({
      config,
      runtime: this.getRuntimeState(config.id),
    }));
  }

  async connect(config: McpServerConfig): Promise<McpServerRuntimeState> {
    await this.disconnect(config.id, { silent: true });

    const startedAt = Date.now();
    const rt = this.ensureRuntime(config.id);
    rt.status = 'connecting';
    rt.lastError = undefined;
    this.appendLog(config.id, `正在连接 ${config.name} (${config.transport})…`);
    this.emitChange();

    const secrets = this.secretResolver(config.id);
    const session = new McpClientSession({
      config,
      resolvedSecretEnv: secrets.env,
      resolvedSecretHeaders: secrets.headers,
      fetchImpl: this.fetchImpl,
      onLog: (line) => {
        this.appendLog(config.id, line);
      },
      onUnexpectedClose: (reason) => {
        if (this.sessions.get(config.id) === session) {
          this.sessions.delete(config.id);
          const cur = this.ensureRuntime(config.id);
          cur.status = 'error';
          cur.lastError = reason;
          cur.tools = [];
          this.rebuildRoutingForServer(config.id, config.name, []);
          this.emitChange();
        }
      },
    });

    this.sessions.set(config.id, session);

    try {
      const info = await session.connect();
      if (this.sessions.get(config.id) !== session) {
        await session.close();
        return this.getRuntimeState(config.id);
      }
      const tools = await session.listTools();
      if (this.sessions.get(config.id) !== session) {
        await session.close();
        return this.getRuntimeState(config.id);
      }
      const latencyMs = Date.now() - startedAt;

      rt.status = 'connected';
      rt.protocolVersion = info.protocolVersion;
      rt.serverInfo = info.serverInfo;
      rt.tools = tools;
      rt.lastConnectedAt = new Date().toISOString();
      rt.lastLatencyMs = latencyMs;
      rt.lastError = undefined;
      this.appendLog(
        config.id,
        `已连接（协议 ${info.protocolVersion}，发现 ${tools.length} 个工具，耗时 ${latencyMs}ms）`
      );
      this.rebuildRoutingForServer(config.id, config.name, tools);
      this.emitChange();
      return this.getRuntimeState(config.id);
    } catch (err) {
      const message = formatMcpErrorMessage(err, {
        url: config.url,
        command: config.command,
        timeoutMs: config.timeoutMs,
      });
      await session.close();
      if (this.sessions.get(config.id) !== session) {
        return this.getRuntimeState(config.id);
      }
      this.sessions.delete(config.id);
      rt.status = 'error';
      rt.lastError = message;
      rt.tools = [];
      this.appendLog(config.id, `连接失败：${message}`);
      this.rebuildRoutingForServer(config.id, config.name, []);
      this.emitChange();
      return this.getRuntimeState(config.id);
    }
  }

  async refreshTools(config: McpServerConfig): Promise<McpServerRuntimeState> {
    const session = this.sessions.get(config.id);
    if (!session) {
      return this.connect(config);
    }
    const rt = this.ensureRuntime(config.id);
    try {
      const tools = await session.listTools();
      if (this.sessions.get(config.id) !== session) {
        return this.getRuntimeState(config.id);
      }
      rt.tools = tools;
      rt.lastError = undefined;
      this.appendLog(config.id, `已刷新工具列表（共 ${tools.length} 个工具）`);
      this.rebuildRoutingForServer(config.id, config.name, tools);
      this.emitChange();
      return this.getRuntimeState(config.id);
    } catch (err) {
      if (this.sessions.get(config.id) !== session) {
        return this.getRuntimeState(config.id);
      }
      const message = formatMcpErrorMessage(err, {
        url: config.url,
        command: config.command,
        timeoutMs: config.timeoutMs,
      });
      rt.lastError = message;
      this.appendLog(config.id, `刷新工具失败：${message}`);
      this.emitChange();
      return this.getRuntimeState(config.id);
    }
  }

  async disconnect(
    serverId: string,
    options?: { silent?: boolean; removeRuntime?: boolean }
  ): Promise<McpServerRuntimeState> {
    const session = this.sessions.get(serverId);
    this.sessions.delete(serverId);
    if (session) {
      await session.close();
    }
    this.rebuildRoutingForServer(serverId, '', []);

    if (options?.removeRuntime) {
      this.runtimes.delete(serverId);
      if (!options.silent) this.emitChange();
      return makeEmptyRuntime(serverId);
    }

    const rt = this.ensureRuntime(serverId);
    rt.status = 'disconnected';
    rt.tools = [];
    rt.lastError = undefined;
    if (!options?.silent) {
      this.appendLog(serverId, '已断开连接');
      this.emitChange();
    }
    return this.getRuntimeState(serverId);
  }

  async disconnectAll(): Promise<void> {
    const ids = Array.from(this.sessions.keys());
    await Promise.allSettled(ids.map((id) => this.disconnect(id, { silent: true })));
  }

  /**
   * Returns provider-ready `LocalToolDefinition[]` for all enabled, connected MCP servers,
   * filtered by `disabledTools` and `availableInChat`.
   */
  getActiveTools(
    configs: readonly McpServerConfig[],
    mode: AgentMode | undefined
  ): LocalToolDefinition[] {
    const defs: LocalToolDefinition[] = [];
    for (const cfg of configs) {
      if (!cfg.enabled) continue;
      if (mode !== 'task' && !cfg.availableInChat) continue;
      const rt = this.runtimes.get(cfg.id);
      if (!rt || rt.status !== 'connected') continue;

      const disabledSet = new Set(cfg.disabledTools);
      for (const tool of rt.tools) {
        if (disabledSet.has(tool.name)) continue;
        defs.push({
          name: tool.namespacedName,
          description: `[MCP · ${cfg.name}] ${tool.description}`,
          defaultRisk: tool.defaultRisk,
          parameters: tool.inputSchema,
        });
      }
    }
    return defs;
  }

  resolveToolDisplayLabel(namespacedToolName: string): string | null {
    const route = this.toolRouting.get(namespacedToolName);
    if (!route) return null;
    return `${route.serverName} / ${route.descriptor.name}`;
  }

  async callNamespacedTool(
    namespacedToolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<ToolExecutionOutput> {
    const route = this.toolRouting.get(namespacedToolName);
    if (!route) {
      return {
        isError: true,
        summaryLabel: `MCP 工具不可用 (${namespacedToolName})`,
        outputText: `未找到已连接的 MCP 工具 "${namespacedToolName}"，请检查对应 MCP 服务器连接状态。`,
      };
    }

    const session = this.sessions.get(route.serverId);
    if (!session) {
      return {
        isError: true,
        summaryLabel: `MCP 服务已断开 (${route.serverName})`,
        outputText: `MCP 服务器「${route.serverName}」当前未连接，请先在「设置 → MCP 服务器」重新连接。`,
      };
    }

    try {
      const out = await session.callTool(route.descriptor.name, args, signal);
      return {
        isError: out.isError,
        summaryLabel: out.isError
          ? `MCP ${route.serverName} · ${route.descriptor.name} 失败`
          : `MCP ${route.serverName} · ${route.descriptor.name}`,
        outputText: out.outputText,
        images: out.images,
      };
    } catch (err) {
      const msg = formatMcpErrorMessage(err);
      this.appendLog(route.serverId, `调用工具 ${route.descriptor.name} 出错：${msg}`);
      return {
        isError: true,
        summaryLabel: `MCP ${route.serverName} · ${route.descriptor.name} 异常`,
        outputText: msg,
      };
    }
  }
}
