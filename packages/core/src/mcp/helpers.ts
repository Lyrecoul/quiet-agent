import type { AgentMode } from '../protocol/models.js';
import type { ToolJsonSchema, ToolJsonSchemaProperty, ToolRiskLevel } from '../tools/types.js';
import type {
  McpServerSnapshot,
  McpToolAnnotations,
  McpTransportType,
  SaveMcpServerInput,
} from './types.js';

export const DEFAULT_MCP_TIMEOUT_MS = 30_000;

export interface McpErrorFormatContext {
  url?: string;
  command?: string;
  timeoutMs?: number;
}

function extractUrlHost(rawUrl?: string): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.host || null;
  } catch {
    return null;
  }
}

interface CollectedErrorDetails {
  codes: string[];
  names: string[];
  messages: string[];
  endpoint?: string;
  hostname?: string;
}

function collectErrorDetails(err: unknown): CollectedErrorDetails {
  const details: CollectedErrorDetails = {
    codes: [],
    names: [],
    messages: [],
  };
  const visited = new Set<unknown>();
  const queue: Array<{ value: unknown; depth: number }> = [{ value: err, depth: 0 }];

  while (queue.length > 0) {
    const item = queue.shift()!;
    const { value, depth } = item;
    if (value === null || value === undefined || depth > 6 || visited.has(value)) {
      continue;
    }

    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) details.messages.push(trimmed);
      continue;
    }

    if (typeof value !== 'object') {
      const str = String(value).trim();
      if (str) details.messages.push(str);
      continue;
    }

    visited.add(value);
    const obj = value as Record<string, unknown>;

    if (typeof obj.name === 'string' && obj.name.trim()) {
      details.names.push(obj.name.trim());
    }
    if (typeof obj.code === 'string' && obj.code.trim()) {
      details.codes.push(obj.code.trim());
    }
    if (typeof obj.message === 'string' && obj.message.trim()) {
      details.messages.push(obj.message.trim());
    }
    if (typeof obj.hostname === 'string' && obj.hostname.trim() && !details.hostname) {
      details.hostname = obj.hostname.trim();
    }
    if (typeof obj.address === 'string' && obj.address.trim()) {
      const portPart = typeof obj.port === 'number' || typeof obj.port === 'string' ? `:${obj.port}` : '';
      const candidate = `${obj.address.trim()}${portPart}`;
      // Prefer IPv4 / readable address over ::1 when AggregateError tries both
      if (!details.endpoint || (details.endpoint.startsWith('::1') && !candidate.startsWith('::1'))) {
        details.endpoint = candidate;
      }
    }

    if ('cause' in obj && obj.cause !== undefined) {
      queue.push({ value: obj.cause, depth: depth + 1 });
    }
    if (Array.isArray(obj.errors)) {
      for (const sub of obj.errors) {
        queue.push({ value: sub, depth: depth + 1 });
      }
    }
  }

  return details;
}

/**
 * Translates raw Node / undici / Fetch / child_process errors into concise,
 * actionable Chinese messages for MCP runtime status & diagnostics.
 * Idempotent for already-localized messages and preserves custom MCP server errors.
 */
export function formatMcpErrorMessage(err: unknown, context?: McpErrorFormatContext): string {
  const details = collectErrorDetails(err);
  const rawMessage = details.messages[0] ?? (typeof err === 'string' ? err.trim() : '');
  const joinedMessages = details.messages.join(' | ');
  const codeSet = new Set(details.codes.map((c) => c.toUpperCase()));
  const nameSet = new Set(details.names);

  const hostFromUrl = extractUrlHost(context?.url);
  const endpoint = hostFromUrl ?? details.endpoint ?? details.hostname ?? null;
  const command = context?.command?.trim() || null;

  // 1. Specific POSIX / undici / Node network & process error codes
  if (codeSet.has('ECONNREFUSED') || /\bECONNREFUSED\b/i.test(joinedMessages)) {
    return endpoint
      ? `无法连接到服务器（${endpoint} 拒绝连接），请确认目标服务已启动且地址端口正确`
      : '无法连接到服务器（连接被拒绝），请确认目标服务已启动且地址端口正确';
  }

  if (
    codeSet.has('ENOTFOUND') ||
    codeSet.has('EAI_AGAIN') ||
    /\b(?:ENOTFOUND|EAI_AGAIN)\b/i.test(joinedMessages)
  ) {
    const targetHost = details.hostname ?? hostFromUrl;
    return targetHost
      ? `无法解析服务器域名（${targetHost}），请检查网络连接或地址拼写`
      : '无法解析服务器域名，请检查网络连接或服务器地址拼写';
  }

  if (
    codeSet.has('ETIMEDOUT') ||
    codeSet.has('UND_ERR_CONNECT_TIMEOUT') ||
    codeSet.has('UND_ERR_HEADERS_TIMEOUT') ||
    codeSet.has('UND_ERR_BODY_TIMEOUT') ||
    nameSet.has('TimeoutError') ||
    /\b(?:ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)\b/i.test(
      joinedMessages
    ) ||
    /(?:request\s+timed\s+out|connect\s+timeout|timed\s+out\s+after|aborted\s+due\s+to\s+timeout)/i.test(
      joinedMessages
    )
  ) {
    const msMatch = joinedMessages.match(/after\s+(\d+)\s*ms/i);
    const timeoutMs = msMatch ? Number(msMatch[1]) : context?.timeoutMs;
    const sec = timeoutMs && Number.isFinite(timeoutMs) ? Math.max(1, Math.round(timeoutMs / 1000)) : null;
    return sec
      ? `连接服务器超时（超过 ${sec} 秒），请检查服务响应或适当调大超时时间`
      : '连接服务器超时，请检查网络连接或服务响应状态';
  }

  if (
    codeSet.has('ECONNRESET') ||
    codeSet.has('EPIPE') ||
    codeSet.has('UND_ERR_SOCKET') ||
    /\b(?:ECONNRESET|EPIPE|UND_ERR_SOCKET)\b/i.test(joinedMessages) ||
    /(?:socket hang up|other side closed)/i.test(joinedMessages)
  ) {
    return '连接被服务器意外中断，请检查服务端运行状态或诊断日志';
  }

  if (
    codeSet.has('EHOSTUNREACH') ||
    codeSet.has('ENETUNREACH') ||
    codeSet.has('ECONNABORTED') ||
    /\b(?:EHOSTUNREACH|ENETUNREACH|ECONNABORTED)\b/i.test(joinedMessages)
  ) {
    return endpoint
      ? `网络不可达，无法访问服务器（${endpoint}），请检查网络或代理设置`
      : '网络不可达，无法访问目标服务器，请检查网络或代理设置';
  }

  if (
    details.codes.some((c) => /^(?:CERT_|ERR_TLS_|ERR_SSL_|UNABLE_TO_VERIFY_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN)/i.test(c)) ||
    /\b(?:CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|ERR_TLS_CERT_ALTNAME_INVALID)\b/i.test(
      joinedMessages
    )
  ) {
    return 'HTTPS 证书校验失败，请检查目标服务器的 TLS 证书配置';
  }

  if (
    codeSet.has('ERR_INVALID_URL') ||
    /^(?:invalid url|failed to parse url)/i.test(rawMessage)
  ) {
    return '服务器地址（URL）格式无效，请检查是否包含 http:// 或 https://';
  }

  if (codeSet.has('ENOENT') || /\bENOENT\b/i.test(joinedMessages)) {
    const spawnMatch = joinedMessages.match(/spawn\s+([^\s]+)\s+ENOENT/i);
    const missingCmd = command ?? spawnMatch?.[1] ?? null;
    return missingCmd
      ? `找不到启动命令「${missingCmd}」，请确认程序已安装且位于系统 PATH 中`
      : '找不到指定的启动命令或文件，请检查命令路径配置';
  }

  if (codeSet.has('EACCES') || codeSet.has('EPERM') || /\b(?:EACCES|EPERM)\b/i.test(joinedMessages)) {
    return command
      ? `没有执行启动命令「${command}」的权限，请检查文件执行权限`
      : '权限不足，无法启动或访问该 MCP 服务';
  }

  if (
    nameSet.has('AbortError') ||
    /^(?:this operation was aborted|the operation was aborted|aborted)$/i.test(rawMessage)
  ) {
    return '连接请求已取消';
  }

  // 2. Generic Fetch / Network failure fallback (e.g. Node undici "fetch failed" without cause)
  if (/^(?:typeerror:\s*)?(?:fetch failed|failed to fetch|networkerror\b.*|load failed)$/i.test(rawMessage)) {
    return endpoint
      ? `网络请求失败，无法连接到服务器（${endpoint}），请确认服务已启动且地址正确`
      : '网络请求失败，无法连接到服务器，请确认服务已启动且地址正确';
  }

  return rawMessage || '连接 MCP 服务器失败';
}

export function sanitizeMcpSlug(raw: string, fallback = 'server'): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .replace(/_{2,}/g, '_')
    .slice(0, 24);
  if (!cleaned || !/^[a-z0-9]/.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

function stableShortHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36).slice(0, 6).padStart(6, '0');
}

/**
 * Produces a provider-safe namespaced tool name (`mcp__<serverSlug>__<toolName>`)
 * matching `^[a-zA-Z0-9_-]{1,64}$` across OpenAI, Anthropic, Gemini, and DeepSeek.
 */
export function buildMcpNamespacedToolName(serverSlug: string, toolName: string): string {
  const cleanServer = sanitizeMcpSlug(serverSlug, 'mcp');
  const cleanTool = toolName
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'tool';
  const raw = `mcp__${cleanServer}__${cleanTool}`;
  if (raw.length <= 64) {
    return raw;
  }
  const suffix = `_${stableShortHash(`${serverSlug}:${toolName}`)}`;
  return `${raw.slice(0, 64 - suffix.length)}${suffix}`;
}

export function inferMcpToolRisk(annotations?: McpToolAnnotations): ToolRiskLevel {
  if (annotations?.readOnlyHint === true) return 'read';
  if (annotations?.destructiveHint === true) return 'command_sensitive';
  if (annotations?.openWorldHint === true) return 'network';
  return 'write';
}

function sanitizeSchemaProperty(raw: unknown): ToolJsonSchemaProperty {
  if (!raw || typeof raw !== 'object') {
    return { type: 'string', description: '' };
  }
  const obj = raw as Record<string, unknown>;
  let rawType = obj.type;
  if (Array.isArray(rawType)) {
    rawType = rawType.find((t) => typeof t === 'string' && t !== 'null') ?? 'string';
  }
  const type =
    rawType === 'string' ||
    rawType === 'number' ||
    rawType === 'integer' ||
    rawType === 'boolean' ||
    rawType === 'array' ||
    rawType === 'object'
      ? rawType
      : 'string';

  const prop: ToolJsonSchemaProperty = {
    type,
    description: typeof obj.description === 'string' ? obj.description : '',
  };

  if (Array.isArray(obj.enum)) {
    const strEnum = obj.enum.filter((v): v is string => typeof v === 'string');
    if (strEnum.length > 0 && type === 'string') {
      prop.enum = strEnum;
    }
  }

  if (type === 'array') {
    const itemsRaw = obj.items;
    const itemType =
      itemsRaw && typeof itemsRaw === 'object' && typeof (itemsRaw as Record<string, unknown>).type === 'string'
        ? String((itemsRaw as Record<string, unknown>).type)
        : 'string';
    prop.items = { type: itemType };
  }

  return prop;
}

/**
 * Normalizes arbitrary MCP JSON Schema `inputSchema` into a clean, strict object schema
 * compatible with OpenAI, Anthropic, Gemini, and OpenAI-compatible relays.
 */
export function sanitizeMcpInputSchema(raw: unknown): ToolJsonSchema {
  if (!raw || typeof raw !== 'object') {
    return { type: 'object', properties: {} };
  }
  const obj = raw as Record<string, unknown>;
  const rawProps = obj.properties;
  const properties: Record<string, ToolJsonSchemaProperty> = {};

  if (rawProps && typeof rawProps === 'object' && !Array.isArray(rawProps)) {
    for (const [key, val] of Object.entries(rawProps as Record<string, unknown>)) {
      if (!key) continue;
      properties[key] = sanitizeSchemaProperty(val);
    }
  }

  const required = Array.isArray(obj.required)
    ? obj.required.filter((r): r is string => typeof r === 'string' && r in properties)
    : undefined;

  return {
    type: 'object',
    properties,
    ...(required && required.length > 0 ? { required } : {}),
  };
}

const SENSITIVE_KEY_RE = /(?:api[_-]?key|token|secret|password|passwd|auth|bearer|cookie|credential|private[_-]?key)/i;

export function isSensitiveKeyName(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key.trim());
}

/**
 * Parses standard Claude Desktop / Cursor / Windsurf MCP JSON configuration:
 * `{ "mcpServers": { "name": { "command": "...", "args": [...], "env": {...} } } }`
 * or `{ "mcpServers": { "name": { "url": "https://...", "headers": {...}, "type": "sse" } } }`.
 * Automatically separates sensitive env vars & headers into `secretEnv` / `secretHeaders`
 * so credentials are stored encrypted via OS keychain.
 */
export function parseMcpServersJson(rawJson: string): SaveMcpServerInput[] {
  const trimmed = rawJson.trim();
  if (!trimmed) {
    throw new Error('请输入 MCP 配置 JSON');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`JSON 解析失败：${err instanceof Error ? err.message : '格式无效'}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('顶层必须为 JSON 对象（例如 { "mcpServers": { ... } }）');
  }

  const root = parsed as Record<string, unknown>;
  const mapSource =
    root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
      ? (root.mcpServers as Record<string, unknown>)
      : root.servers && typeof root.servers === 'object' && !Array.isArray(root.servers)
        ? (root.servers as Record<string, unknown>)
        : root;

  const entries = Object.entries(mapSource);
  if (entries.length === 0) {
    throw new Error('未在 JSON 中找到任何 MCP 服务器定义');
  }

  const results: SaveMcpServerInput[] = [];
  for (const [serverName, rawDef] of entries) {
    if (!rawDef || typeof rawDef !== 'object' || Array.isArray(rawDef)) {
      continue;
    }
    const def = rawDef as Record<string, unknown>;
    const rawUrl = typeof def.url === 'string' ? def.url.trim() : typeof def.serverUrl === 'string' ? def.serverUrl.trim() : '';
    const rawCommand = typeof def.command === 'string' ? def.command.trim() : '';

    if (!rawCommand && !rawUrl) {
      throw new Error(`服务器 "${serverName}" 缺少 command（stdio）或 url（HTTP/SSE）`);
    }

    let transport: McpTransportType;
    const explicitType = String(def.type ?? def.transport ?? '').toLowerCase();
    if (explicitType === 'sse') {
      transport = 'sse';
    } else if (explicitType === 'http' || explicitType === 'streamable-http' || explicitType === 'streamable_http') {
      transport = 'streamable-http';
    } else if (explicitType === 'stdio') {
      transport = 'stdio';
    } else if (rawUrl) {
      transport = rawUrl.toLowerCase().endsWith('/sse') ? 'sse' : 'streamable-http';
    } else {
      transport = 'stdio';
    }

    const args = Array.isArray(def.args)
      ? def.args.map((a) => String(a))
      : undefined;
    const cwd = typeof def.cwd === 'string' && def.cwd.trim() ? def.cwd.trim() : undefined;

    const env: Record<string, string> = {};
    const secretEnv: Record<string, string | null> = {};
    if (def.env && typeof def.env === 'object' && !Array.isArray(def.env)) {
      for (const [k, v] of Object.entries(def.env as Record<string, unknown>)) {
        const cleanK = k.trim();
        if (!cleanK || v === undefined || v === null) continue;
        const strV = String(v);
        if (isSensitiveKeyName(cleanK)) {
          secretEnv[cleanK] = strV;
        } else {
          env[cleanK] = strV;
        }
      }
    }

    const headers: Record<string, string> = {};
    const secretHeaders: Record<string, string | null> = {};
    if (def.headers && typeof def.headers === 'object' && !Array.isArray(def.headers)) {
      for (const [k, v] of Object.entries(def.headers as Record<string, unknown>)) {
        const cleanK = k.trim();
        if (!cleanK || v === undefined || v === null) continue;
        const strV = String(v);
        if (isSensitiveKeyName(cleanK)) {
          secretHeaders[cleanK] = strV;
        } else {
          headers[cleanK] = strV;
        }
      }
    }

    const timeoutMs =
      typeof def.timeoutMs === 'number' && Number.isFinite(def.timeoutMs)
        ? Math.max(3_000, Math.min(180_000, def.timeoutMs))
        : DEFAULT_MCP_TIMEOUT_MS;

    results.push({
      name: serverName.trim() || 'MCP Server',
      slug: sanitizeMcpSlug(serverName),
      transport,
      enabled: def.disabled === true ? false : true,
      autoConnect: true,
      availableInChat: def.availableInChat === false ? false : true,
      timeoutMs,
      command: transport === 'stdio' ? rawCommand : undefined,
      args: transport === 'stdio' ? args : undefined,
      cwd: transport === 'stdio' ? cwd : undefined,
      env: Object.keys(env).length > 0 ? env : undefined,
      secretEnv: Object.keys(secretEnv).length > 0 ? secretEnv : undefined,
      url: transport !== 'stdio' ? rawUrl : undefined,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      secretHeaders: Object.keys(secretHeaders).length > 0 ? secretHeaders : undefined,
    });
  }

  if (results.length === 0) {
    throw new Error('未解析出任何有效的 MCP 服务器配置');
  }

  return results;
}

/**
 * Formats a concise guidance section for the Agent system prompt listing active MCP servers.
 */
export function buildMcpPromptSection(
  snapshots: readonly McpServerSnapshot[],
  mode: AgentMode | undefined
): string | undefined {
  const active = snapshots.filter((snap) => {
    if (!snap.config.enabled || snap.runtime.status !== 'connected') return false;
    if (mode !== 'task' && !snap.config.availableInChat) return false;
    const disabled = new Set(snap.config.disabledTools);
    return snap.runtime.tools.some((t) => !disabled.has(t.name));
  });

  if (active.length === 0) return undefined;

  const lines = active.map((snap) => {
    const disabled = new Set(snap.config.disabledTools);
    const enabledTools = snap.runtime.tools.filter((t) => !disabled.has(t.name));
    const names = enabledTools
      .slice(0, 8)
      .map((t) => `\`${t.namespacedName}\``)
      .join(', ');
    const more = enabledTools.length > 8 ? ` (+${enabledTools.length - 8} more)` : '';
    return `- ${snap.config.name} (${snap.config.transport}, ${enabledTools.length} tools): ${names}${more}`;
  });

  return `<connected_mcp_servers>\nExternal MCP (Model Context Protocol) tools are connected and mounted for this session:\n${lines.join('\n')}\nUse these tools directly when relevant to the user's request.\n</connected_mcp_servers>`;
}
