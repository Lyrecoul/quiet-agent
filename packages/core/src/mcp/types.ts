import type { ToolJsonSchema, ToolRiskLevel } from '../tools/types.js';

export type McpTransportType = 'stdio' | 'streamable-http' | 'sse';

export type McpConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDescriptor {
  serverId: string;
  /** Original tool name returned by the MCP server. */
  name: string;
  /** Globally unique tool name exposed to LLM adapters (`mcp__<serverSlug>__<toolName>`). */
  namespacedName: string;
  description: string;
  inputSchema: ToolJsonSchema;
  annotations?: McpToolAnnotations;
  defaultRisk: ToolRiskLevel;
}

export interface McpServerConfig {
  id: string;
  name: string;
  /** Short slug used to namespace tool names (`mcp__<slug>__<tool>`). */
  slug: string;
  transport: McpTransportType;
  enabled: boolean;
  autoConnect: boolean;
  /** When true, enabled tools from this server are also available in Conversational Chat Mode. */
  availableInChat: boolean;
  timeoutMs: number;
  /** stdio transport fields */
  command?: string;
  args?: string[];
  cwd?: string;
  /** Non-secret plaintext environment variables (stdio). */
  env?: Record<string, string>;
  /** Key names of secret environment variables stored encrypted in OS keychain (values stay in Main). */
  secretEnvKeys?: string[];
  /** Streamable HTTP / SSE transport fields */
  url?: string;
  /** Non-secret HTTP headers. */
  headers?: Record<string, string>;
  /** Key names of secret HTTP headers stored encrypted in OS keychain (e.g. `Authorization`). */
  secretHeaderKeys?: string[];
  /** Original tool names explicitly disabled by the user. */
  disabledTools: string[];
  createdAt: string;
  updatedAt: string;
}

export type SaveMcpServerInput = Omit<
  McpServerConfig,
  'id' | 'createdAt' | 'updatedAt' | 'secretEnvKeys' | 'secretHeaderKeys' | 'disabledTools'
> & {
  id?: string;
  disabledTools?: string[];
  /** Secret env updates: non-empty string sets/updates; `null` deletes; omitted preserves existing. */
  secretEnv?: Record<string, string | null>;
  /** Secret header updates: non-empty string sets/updates; `null` deletes; omitted preserves existing. */
  secretHeaders?: Record<string, string | null>;
};

export interface McpServerRuntimeState {
  serverId: string;
  status: McpConnectionStatus;
  protocolVersion?: string;
  serverInfo?: { name: string; version?: string };
  tools: McpToolDescriptor[];
  lastConnectedAt?: string;
  lastLatencyMs?: number;
  lastError?: string;
  recentLogs: string[];
}

export interface McpServerSnapshot {
  config: McpServerConfig;
  runtime: McpServerRuntimeState;
}

export interface McpActionResult {
  ok: boolean;
  message: string;
  snapshot?: McpServerSnapshot;
}

export interface McpImportResult {
  ok: boolean;
  importedCount: number;
  message: string;
  snapshots: McpServerSnapshot[];
}

export interface McpStarterPreset {
  id: string;
  name: string;
  slug: string;
  tagline: string;
  transport: McpTransportType;
  command?: string;
  args?: string[];
  url?: string;
  availableInChat: boolean;
  envHint?: string;
}
