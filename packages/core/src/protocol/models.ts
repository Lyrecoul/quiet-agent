/**
 * Model, provider, authentication, and permission protocol definitions.
 *
 * Aligns with the latest official API specifications:
 * - openai-responses: OpenAI Responses API & Open Responses (openresponses.org)
 * - anthropic-messages: Anthropic Messages API (adaptive thinking + output_config.effort)
 * - google-gemini: Google Gemini API (thinkingConfig.thinkingLevel / Interactions API)
 * - openai-chat-compat: Chat Completions compatibility layer (DeepSeek reasoning_content, proxies)
 */

export type BuiltinProviderId = 'google' | 'anthropic' | 'deepseek' | 'openai' | 'fixture';
export type ProviderId = BuiltinProviderId | (string & {});

export type ProviderProtocol =
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-gemini'
  | 'openai-chat-compat'
  | 'fixture';

/**
 * BYOK (`api_key`) is implemented first for MVP;
 * `oauth_subscription` is reserved for future official subscription / community plugins.
 */
export type AuthMode = 'api_key' | 'oauth_subscription' | 'none';

/**
 * Normalized reasoning effort tiers shown in Quiet Agent's Model Selector.
 * Each ProviderAdapter maps these to the provider's native parameter:
 * - OpenAI Responses: reasoning.effort ('none' | 'low' | 'medium' | 'high' | 'xhigh')
 * - Anthropic Messages: output_config.effort ('low' | 'medium' | 'high' | 'xhigh' | 'max') + thinking.type='adaptive'
 * - Gemini API: thinkingConfig.thinkingLevel ('MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH')
 * - DeepSeek / Chat Compat: reasoning_effort or extra_body.thinking
 */
export type ThinkingEffort = 'auto' | 'none' | 'low' | 'medium' | 'high' | 'xhigh';

export type PermissionPresetId = 'review' | 'default' | 'auto' | 'turbo';

export type AgentMode = 'chat' | 'task';

export type SandboxMode = 'off' | 'workspace';

export type SandboxBackend = 'bwrap' | 'seatbelt' | 'appcontainer' | 'none';

export interface SandboxPolicyConfig {
  mode: SandboxMode;
  /** Whether outbound network access is allowed inside the OS sandbox. Default false. */
  allowNetwork: boolean;
  /** Whether the user can choose to bypass the sandbox for a single command in the approval UI. */
  allowBypassInApproval: boolean;
  /** Strip sensitive credential-like environment variables when running sandboxed commands. */
  stripSensitiveEnv: boolean;
}

export interface SandboxCapabilities {
  platform: string;
  backend: SandboxBackend;
  available: boolean;
  supportsNetworkIsolation: boolean;
  supportsPidIsolation?: boolean;
  supportsReadIsolation?: boolean;
  binaryPath?: string;
  version?: string;
  detail: string;
}

export type DecisionModelMode = 'off' | 'assist' | 'auto_approve';

export interface DecisionModelConfig {
  /**
   * - `off`: Static policy rules + manual approval only
   * - `assist`: Calls decision model to annotate risk on manual approval cards (never auto-approves)
   * - `auto_approve`: In `auto` preset, auto-approves safe medium-risk calls above `minConfidence`;
   *   hard-blocked destructive commands ALWAYS require manual approval
   */
  mode: DecisionModelMode;
  /** `'follow_active'` reuses the conversation's active model, or specify a dedicated fast model ID. */
  modelId: 'follow_active' | (string & {});
  /** Minimum confidence score in [0, 1] required for auto-approval (default 0.8). */
  minConfidence: number;
  /** Timeout in milliseconds before failing closed to manual approval (default 10000). */
  timeoutMs: number;
}

export interface ApprovalRule {
  id: string;
  action: 'allow' | 'deny';
  /** Tool name (`run_command`, `write_file`, `edit_file`, `read_file`, or `*`). */
  toolName: string;
  /** Optional command prefix (for `run_command`) or path prefix (for file tools). */
  pattern?: string;
  createdAt: string;
  note?: string;
}

export const DEFAULT_SANDBOX_POLICY: SandboxPolicyConfig = {
  mode: 'workspace',
  allowNetwork: false,
  allowBypassInApproval: true,
  stripSensitiveEnv: true,
};

export const DEFAULT_DECISION_MODEL_CONFIG: DecisionModelConfig = {
  mode: 'auto_approve',
  modelId: 'follow_active',
  minConfidence: 0.8,
  timeoutMs: 10_000,
};

export interface ModelCapabilities {
  vision: boolean;
  tools: boolean;
  reasoning: boolean;
  promptCaching: boolean;
  nativeCompaction?: boolean;
  /** Which thinking effort strategy the adapter should emit for this model. */
  thinkingStyle?:
    | 'openai_reasoning_effort'
    | 'anthropic_adaptive_effort'
    | 'anthropic_budget_tokens'
    | 'gemini_thinking_level'
    | 'gemini_thinking_budget'
    | 'deepseek_reasoning_content'
    | 'none';
}

export interface ModelDefinition {
  id: string;
  providerId: ProviderId;
  protocol: ProviderProtocol;
  displayName: string;
  contextWindowTokens: number;
  contextLabel: string;
  defaultEffort: ThinkingEffort | null;
  supportedEfforts: ThinkingEffort[];
  capabilitiesSummary: string;
  capabilities: ModelCapabilities;
  isNew?: boolean;
  pinned?: boolean;
  enabled?: boolean;
  source?: 'builtin' | 'models.dev' | 'remote' | 'manual';
}

export interface ProviderConfig {
  id: ProviderId;
  name: string;
  protocol: ProviderProtocol;
  authMode: AuthMode;
  baseUrl?: string;
  enabled: boolean;
  /** Never stores raw secret in renderer state; only indicates whether keychain has a key. */
  hasStoredSecret: boolean;
  /** Optional default headers for custom relays/gateways. */
  customHeaders?: Record<string, string>;
  isCustom?: boolean;
  lastSyncedAt?: string;
  lastLatencyMs?: number;
}

export const THINKING_EFFORT_META: Record<
  ThinkingEffort,
  { shortLabel: string; label: string; hint: string }
> = {
  auto: { shortLabel: '自动', label: '自动 · 自适应思考', hint: '按任务动态调节' },
  none: { shortLabel: '无', label: '无 · 直出最快', hint: '关闭思考，最低延迟' },
  low: { shortLabel: '低', label: '低 · 轻度推理', hint: '轻量校对与问答' },
  medium: { shortLabel: '中', label: '中 · 均衡', hint: '日常协作与均衡' },
  high: { shortLabel: '高', label: '高 · 推荐', hint: '复杂架构与工具流' },
  xhigh: { shortLabel: '极致', label: '极致 · 深度思考', hint: '长链推理与排错' },
};

export const PERMISSION_PRESET_META: Record<
  PermissionPresetId,
  { id: PermissionPresetId; label: string; suffix?: string; description: string; isDangerous?: boolean }
> = {
  review: {
    id: 'review',
    label: '逐项审查',
    description: '每次执行命令或修改文件前均请求审批',
  },
  default: {
    id: 'default',
    label: '默认保护',
    description: '自动放行只读操作，写入与敏感命令前询问',
  },
  auto: {
    id: 'auto',
    label: '智能自动',
    description: '依据安全策略自动评估并执行低风险操作',
  },
  turbo: {
    id: 'turbo',
    label: '全自动',
    suffix: 'Turbo',
    description: '无限制运行全部命令，仅建议在沙盒内使用',
    isDangerous: true,
  },
};

export const DEFAULT_MODEL_CATALOG: ModelDefinition[] = [
  {
    id: 'gemini-4-neon',
    providerId: 'google',
    protocol: 'google-gemini',
    displayName: 'Gemini 4 Neon',
    contextWindowTokens: 1_000_000,
    contextLabel: '1M',
    defaultEffort: 'high',
    supportedEfforts: ['auto', 'none', 'low', 'medium', 'high', 'xhigh'],
    capabilitiesSummary: '视觉 · 工具调用 · 长文档',
    capabilities: {
      vision: true,
      tools: true,
      reasoning: true,
      promptCaching: true,
      thinkingStyle: 'gemini_thinking_level',
    },
    isNew: true,
    pinned: true,
  },
  {
    id: 'gemini-4-carbon',
    providerId: 'google',
    protocol: 'google-gemini',
    displayName: 'Gemini 4 Carbon',
    contextWindowTokens: 1_000_000,
    contextLabel: '1M',
    defaultEffort: 'medium',
    supportedEfforts: ['auto', 'none', 'low', 'medium', 'high'],
    capabilitiesSummary: '视觉 · 工具调用 · 均衡',
    capabilities: {
      vision: true,
      tools: true,
      reasoning: true,
      promptCaching: true,
      thinkingStyle: 'gemini_thinking_level',
    },
    isNew: true,
    pinned: false,
  },
  {
    id: 'gemini-4-hydrogen',
    providerId: 'google',
    protocol: 'google-gemini',
    displayName: 'Gemini 4 Hydrogen',
    contextWindowTokens: 512_000,
    contextLabel: '512K',
    defaultEffort: 'low',
    supportedEfforts: ['auto', 'none', 'low', 'high'],
    capabilitiesSummary: '快速响应 · 轻量任务',
    capabilities: {
      vision: true,
      tools: true,
      reasoning: true,
      promptCaching: true,
      thinkingStyle: 'gemini_thinking_level',
    },
    isNew: false,
    pinned: false,
  },
  {
    id: 'claude-opus-5-5',
    providerId: 'anthropic',
    protocol: 'anthropic-messages',
    displayName: 'Claude Opus 5.5',
    contextWindowTokens: 200_000,
    contextLabel: '200K',
    defaultEffort: 'high',
    supportedEfforts: ['auto', 'none', 'low', 'medium', 'high', 'xhigh'],
    capabilitiesSummary: '深度写作 · 复杂架构 · 工具',
    capabilities: {
      vision: true,
      tools: true,
      reasoning: true,
      promptCaching: true,
      thinkingStyle: 'anthropic_adaptive_effort',
    },
    isNew: true,
    pinned: true,
  },
  {
    id: 'claude-sonnet-5-5',
    providerId: 'anthropic',
    protocol: 'anthropic-messages',
    displayName: 'Claude Sonnet 5.5',
    contextWindowTokens: 200_000,
    contextLabel: '200K',
    defaultEffort: 'medium',
    supportedEfforts: ['auto', 'none', 'low', 'medium', 'high'],
    capabilitiesSummary: '日常工程 · 自适应思考 · 工具',
    capabilities: {
      vision: true,
      tools: true,
      reasoning: true,
      promptCaching: true,
      thinkingStyle: 'anthropic_adaptive_effort',
    },
    isNew: true,
    pinned: false,
  },
  {
    id: 'deepseek-v4-pro',
    providerId: 'deepseek',
    protocol: 'openai-chat-compat',
    displayName: 'DeepSeek V4 Pro',
    contextWindowTokens: 1_000_000,
    contextLabel: '1M',
    defaultEffort: 'high',
    supportedEfforts: ['auto', 'none', 'low', 'high', 'xhigh'],
    capabilitiesSummary: '深度推理 · 数学与代码',
    capabilities: {
      vision: false,
      tools: true,
      reasoning: true,
      promptCaching: true,
      thinkingStyle: 'deepseek_reasoning_content',
    },
    isNew: true,
    pinned: true,
  },
  {
    id: 'deepseek-v4-flash',
    providerId: 'deepseek',
    protocol: 'openai-chat-compat',
    displayName: 'DeepSeek V4 Flash',
    contextWindowTokens: 1_000_000,
    contextLabel: '1M',
    defaultEffort: 'low',
    supportedEfforts: ['auto', 'none', 'low', 'high', 'xhigh'],
    capabilitiesSummary: '高性价比 · 快速检索',
    capabilities: {
      vision: false,
      tools: true,
      reasoning: true,
      promptCaching: true,
      thinkingStyle: 'deepseek_reasoning_content',
    },
    isNew: false,
    pinned: false,
  },
  {
    id: 'gpt-5.2',
    providerId: 'openai',
    protocol: 'openai-responses',
    displayName: 'GPT-5.2',
    contextWindowTokens: 400_000,
    contextLabel: '400K',
    defaultEffort: 'medium',
    supportedEfforts: ['auto', 'low', 'medium', 'high', 'xhigh'],
    capabilitiesSummary: '多模态 · 通用推理 · 工具',
    capabilities: {
      vision: true,
      tools: true,
      reasoning: true,
      promptCaching: true,
      nativeCompaction: true,
      thinkingStyle: 'openai_reasoning_effort',
    },
    isNew: true,
    pinned: false,
  },
  {
    id: 'gpt-5-mini',
    providerId: 'openai',
    protocol: 'openai-responses',
    displayName: 'GPT-5 Mini',
    contextWindowTokens: 128_000,
    contextLabel: '128K',
    defaultEffort: null,
    supportedEfforts: [],
    capabilitiesSummary: '极速直出 · 摘要与润色',
    capabilities: {
      vision: true,
      tools: true,
      reasoning: false,
      promptCaching: true,
      thinkingStyle: 'none',
    },
    isNew: false,
    pinned: false,
  },
];
