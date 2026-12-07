import type { AgentMode } from '../protocol/models.js';
import type { ToolJsonSchema, ToolJsonSchemaProperty, ToolRiskLevel } from '../tools/types.js';
import type {
  McpServerSnapshot,
  McpStarterPreset,
  McpToolAnnotations,
  McpTransportType,
  SaveMcpServerInput,
} from './types.js';

export const DEFAULT_MCP_TIMEOUT_MS = 30_000;

export const MCP_STARTER_PRESETS: readonly McpStarterPreset[] = [
  {
    id: 'preset-filesystem',
    name: 'Filesystem',
    slug: 'filesystem',
    tagline: '访问指定本地目录的文件读写与目录检索（stdio）',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '/path/to/allowed/dir'],
    availableInChat: false,
  },
  {
    id: 'preset-fetch',
    name: 'Fetch',
    slug: 'fetch',
    tagline: '抓取并转换网页正文为 Markdown（uvx stdio）',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-fetch'],
    availableInChat: true,
  },
  {
    id: 'preset-memory',
    name: 'Memory',
    slug: 'memory',
    tagline: '基于本地知识图谱的持久记忆服务（stdio）',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory'],
    availableInChat: true,
  },
  {
    id: 'preset-context7',
    name: 'Context7 Docs',
    slug: 'context7',
    tagline: '实时查询主流开源库最新官方文档（Streamable HTTP）',
    transport: 'streamable-http',
    url: 'https://mcp.context7.com/mcp',
    availableInChat: true,
  },
];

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
