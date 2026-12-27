import type {
  ModelCapabilities,
  ModelDefinition,
  ProviderConfig,
  ProviderProtocol,
  ThinkingEffort,
} from '../protocol/models.js';
import type { FetchLike } from './openai-responses.js';

export const MODELS_DEV_API_URL = 'https://models.dev/api.json';

export interface ModelsDevRawModel {
  id?: string;
  name?: string;
  family?: string;
  release_date?: string;
  status?: string;
  attachment?: boolean;
  reasoning?: boolean;
  tool_call?: boolean;
  structured_output?: boolean;
  context?: number;
  max_output?: number;
  limit?: {
    context?: number;
    input?: number;
    output?: number;
  };
  modalities?: {
    input?: string[];
    output?: string[];
  };
}

export interface ModelsDevRawProvider {
  id?: string;
  name?: string;
  api?: string;
  doc?: string;
  models?: Record<string, ModelsDevRawModel>;
}

export type ModelsDevRawCatalog = Record<string, ModelsDevRawProvider>;

export interface ModelsDevNormalizedModel {
  id: string;
  name: string;
  releaseDate: string;
  contextWindowTokens: number;
  outputTokens: number;
  vision: boolean;
  tools: boolean;
  reasoning: boolean;
}

export interface ModelsDevNormalizedProvider {
  id: string;
  name: string;
  api?: string;
  models: ModelsDevNormalizedModel[];
}

export interface ModelsDevSnapshot {
  fetchedAt: string;
  providers: Record<string, ModelsDevNormalizedProvider>;
}

export interface ModelsDevProviderPreset {
  id: string;
  modelsDevKey?: string;
  label: string;
  name: string;
  baseUrl: string;
  protocol: ProviderProtocol;
  keyOptional?: boolean;
  modelCount?: number;
}

const NON_CHAT_MODEL_RE =
  /(embedding|embed-|rerank|whisper|tts|dall-e|moderation|transcribe|realtime|sora|davinci|babbage|bge-|e5-|imagen|veo|lyria|chirp|speech|audio-preview)/i;

export function formatContextLabel(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '128K';
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

function normalizeRawModel(
  modelKey: string,
  raw: ModelsDevRawModel
): ModelsDevNormalizedModel | null {
  const id = (raw.id ?? modelKey).trim();
  if (!id || NON_CHAT_MODEL_RE.test(id)) return null;
  if (raw.status === 'deprecated') return null;

  const outputMods = raw.modalities?.output;
  if (Array.isArray(outputMods) && outputMods.length > 0 && !outputMods.includes('text')) {
    return null;
  }

  const inputMods = raw.modalities?.input ?? [];
  const contextWindowTokens =
    raw.limit?.context ?? raw.limit?.input ?? raw.context ?? 128_000;
  const outputTokens = raw.limit?.output ?? raw.max_output ?? 8_192;
  const vision =
    inputMods.includes('image') ||
    inputMods.includes('video') ||
    Boolean(raw.attachment);
  const tools = raw.tool_call !== false;
  const reasoning = Boolean(raw.reasoning);

  return {
    id,
    name: (raw.name ?? id).trim() || id,
    releaseDate: raw.release_date ?? '',
    contextWindowTokens,
    outputTokens,
    vision,
    tools,
    reasoning,
  };
}

/**
 * Parses raw `https://models.dev/api.json` payload into a compact, sorted snapshot
 * suitable for local disk caching.
 */
import { createLinkedAbortController, readResponseTextBounded } from '../shared/http.js';

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_MODELS_DEV_BYTES = 16 * 1024 * 1024;

export function parseModelsDevCatalog(
  raw: ModelsDevRawCatalog,
  fetchedAt = new Date().toISOString()
): ModelsDevSnapshot {
  const providers: Record<string, ModelsDevNormalizedProvider> = Object.create(null);

  for (const [providerKey, pVal] of Object.entries(raw)) {
    if (UNSAFE_OBJECT_KEYS.has(providerKey)) continue;
    if (!pVal || typeof pVal !== 'object' || !pVal.models) continue;
    const normalizedModels: ModelsDevNormalizedModel[] = [];
    for (const [mKey, mVal] of Object.entries(pVal.models)) {
      if (UNSAFE_OBJECT_KEYS.has(mKey)) continue;
      if (!mVal || typeof mVal !== 'object') continue;
      const item = normalizeRawModel(mKey, mVal);
      if (item) normalizedModels.push(item);
    }
    if (normalizedModels.length === 0) continue;

    normalizedModels.sort((a, b) => {
      if (a.releaseDate !== b.releaseDate) {
        return b.releaseDate.localeCompare(a.releaseDate);
      }
      return a.id.localeCompare(b.id);
    });

    providers[providerKey] = {
      id: pVal.id ?? providerKey,
      name: pVal.name ?? providerKey,
      api: pVal.api,
      models: normalizedModels,
    };
  }

  return { fetchedAt, providers };
}

/**
 * Fetches the latest community-maintained model catalog from `https://models.dev/api.json`.
 */
export async function fetchModelsDevCatalog(
  fetchImpl: FetchLike = fetch,
  timeoutMs = 8000,
  externalSignal?: AbortSignal
): Promise<ModelsDevSnapshot> {
  const linked = createLinkedAbortController(externalSignal, timeoutMs);
  try {
    const res = await fetchImpl(MODELS_DEV_API_URL, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: linked.signal,
    });
    if (!res.ok) {
      throw new Error(`models.dev 请求失败 (HTTP ${res.status})`);
    }
    const text = await readResponseTextBounded(res, MAX_MODELS_DEV_BYTES, linked.signal);
    const json = JSON.parse(text) as ModelsDevRawCatalog;
    return parseModelsDevCatalog(json);
  } finally {
    linked.cleanup();
  }
}

const HOST_TO_MODELS_DEV_KEY: Array<[RegExp, string]> = [
  [/api\.openai\.com/i, 'openai'],
  [/api\.anthropic\.com/i, 'anthropic'],
  [/generativelanguage\.googleapis\.com/i, 'google'],
  [/api\.deepseek\.com/i, 'deepseek'],
  [/openrouter\.ai/i, 'openrouter'],
  [/siliconflow/i, 'siliconflow'],
  [/moonshot/i, 'moonshotai'],
  [/dashscope\.aliyuncs\.com/i, 'alibaba'],
  [/api\.groq\.com/i, 'groq'],
  [/bigmodel\.cn/i, 'zhipuai'],
  [/volces\.com|volcengine/i, 'volcengine'],
  [/minimax/i, 'minimax'],
  [/stepfun/i, 'stepfun'],
  [/hunyuan/i, 'hunyuan'],
  [/api\.x\.ai/i, 'xai'],
  [/api\.mistral\.ai/i, 'mistral'],
  [/api\.together\.xyz/i, 'togetherai'],
  [/api\.fireworks\.ai/i, 'fireworks-ai'],
  [/api\.perplexity\.ai/i, 'perplexity'],
  [/api\.cerebras\.ai/i, 'cerebras'],
  [/integrate\.api\.nvidia\.com/i, 'nvidia'],
];

const NAME_TO_MODELS_DEV_KEY: Array<[RegExp, string]> = [
  [/^openai$/i, 'openai'],
  [/anthropic|claude/i, 'anthropic'],
  [/google|gemini/i, 'google'],
  [/deepseek/i, 'deepseek'],
  [/openrouter/i, 'openrouter'],
  [/siliconflow|硅基/i, 'siliconflow'],
  [/moonshot|kimi|月之暗面/i, 'moonshotai'],
  [/dashscope|alibaba|百炼|通义|qwen/i, 'alibaba'],
  [/groq/i, 'groq'],
  [/zhipu|智谱|glm/i, 'zhipuai'],
  [/volc|火山|doubao|豆包|bytedance/i, 'volcengine'],
  [/minimax/i, 'minimax'],
  [/stepfun|阶跃/i, 'stepfun'],
  [/hunyuan|混元/i, 'hunyuan'],
  [/\bxai\b|grok/i, 'xai'],
  [/mistral/i, 'mistral'],
  [/together/i, 'togetherai'],
  [/fireworks/i, 'fireworks-ai'],
  [/perplexity/i, 'perplexity'],
  [/cerebras/i, 'cerebras'],
  [/nvidia/i, 'nvidia'],
];

/**
 * Default built-in providers shown out of the box in Settings → 模型提供方.
 * Shared as the single source of truth between Electron Main storage and renderer seed state.
 */
export const DEFAULT_BUILTIN_PROVIDERS: ProviderConfig[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    protocol: 'openai-chat-compat',
    authMode: 'api_key',
    baseUrl: 'https://api.deepseek.com/v1',
    enabled: true,
    hasStoredSecret: false,
  },
  {
    id: 'openai',
    name: 'OpenAI',
    protocol: 'openai-responses',
    authMode: 'api_key',
    baseUrl: 'https://api.openai.com/v1',
    enabled: true,
    hasStoredSecret: false,
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    protocol: 'anthropic-messages',
    authMode: 'api_key',
    baseUrl: 'https://api.anthropic.com',
    enabled: true,
    hasStoredSecret: false,
  },
  {
    id: 'google',
    name: 'Google Gemini',
    protocol: 'google-gemini',
    authMode: 'api_key',
    baseUrl: 'https://generativelanguage.googleapis.com',
    enabled: true,
    hasStoredSecret: false,
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    protocol: 'openai-chat-compat',
    authMode: 'api_key',
    baseUrl: 'https://openrouter.ai/api/v1',
    enabled: true,
    hasStoredSecret: false,
  },
  {
    id: 'siliconflow',
    name: 'SiliconFlow',
    protocol: 'openai-chat-compat',
    authMode: 'api_key',
    baseUrl: 'https://api.siliconflow.cn/v1',
    enabled: true,
    hasStoredSecret: false,
  },
  {
    id: 'moonshot',
    name: 'Moonshot',
    protocol: 'openai-chat-compat',
    authMode: 'api_key',
    baseUrl: 'https://api.moonshot.cn/v1',
    enabled: true,
    hasStoredSecret: false,
  },
  {
    id: 'dashscope',
    name: 'DashScope',
    protocol: 'openai-chat-compat',
    authMode: 'api_key',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    enabled: true,
    hasStoredSecret: false,
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    protocol: 'openai-chat-compat',
    authMode: 'api_key',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    enabled: true,
    hasStoredSecret: false,
  },
  {
    id: 'volcengine',
    name: '火山引擎',
    protocol: 'openai-chat-compat',
    authMode: 'api_key',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    enabled: true,
    hasStoredSecret: false,
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    protocol: 'openai-chat-compat',
    authMode: 'api_key',
    baseUrl: 'https://api.minimax.chat/v1',
    enabled: true,
    hasStoredSecret: false,
  },
  {
    id: 'groq',
    name: 'Groq',
    protocol: 'openai-chat-compat',
    authMode: 'api_key',
    baseUrl: 'https://api.groq.com/openai/v1',
    enabled: true,
    hasStoredSecret: false,
  },
  {
    id: 'xai',
    name: 'xAI',
    protocol: 'openai-chat-compat',
    authMode: 'api_key',
    baseUrl: 'https://api.x.ai/v1',
    enabled: true,
    hasStoredSecret: false,
  },
  {
    id: 'mistral',
    name: 'Mistral',
    protocol: 'openai-chat-compat',
    authMode: 'api_key',
    baseUrl: 'https://api.mistral.ai/v1',
    enabled: true,
    hasStoredSecret: false,
  },
  {
    id: 'ollama',
    name: 'Ollama',
    protocol: 'openai-chat-compat',
    authMode: 'none',
    baseUrl: 'http://127.0.0.1:11434/v1',
    enabled: true,
    hasStoredSecret: false,
  },
];

/**
 * Resolves the `models.dev` provider key corresponding to a Quiet Agent provider config.
 */
export function resolveModelsDevProviderKey(
  provider: Pick<ProviderConfig, 'id' | 'name' | 'baseUrl'>,
  snapshot?: ModelsDevSnapshot | null
): string | null {
  const candidates: string[] = [];

  if (provider.id === 'openai' || provider.id === 'anthropic' || provider.id === 'google' || provider.id === 'deepseek') {
    candidates.push(provider.id);
  }
  if (provider.baseUrl) {
    for (const [re, key] of HOST_TO_MODELS_DEV_KEY) {
      if (re.test(provider.baseUrl)) {
        candidates.push(key);
      }
    }
  }
  if (provider.name) {
    for (const [re, key] of NAME_TO_MODELS_DEV_KEY) {
      if (re.test(provider.name)) {
        candidates.push(key);
      }
    }
  }

  for (const key of candidates) {
    if (!snapshot || snapshot.providers[key]) {
      return key;
    }
  }
  // Fallback aliases in models.dev (e.g. alibaba-cn, zhipuai-coding-plan, etc.)
  if (snapshot) {
    for (const key of candidates) {
      const fuzzy = Object.keys(snapshot.providers).find(
        (k) => k === key || k.startsWith(`${key}-`) || k.includes(key)
      );
      if (fuzzy) return fuzzy;
    }
  }
  return candidates[0] ?? null;
}

function inferThinkingMeta(
  protocol: ProviderProtocol,
  modelId: string,
  reasoning: boolean
): {
  thinkingStyle: ModelCapabilities['thinkingStyle'];
  supportedEfforts: ThinkingEffort[];
  defaultEffort: ThinkingEffort | null;
} {
  if (!reasoning) {
    return {
      thinkingStyle: 'none',
      supportedEfforts: [],
      defaultEffort: null,
    };
  }
  switch (protocol) {
    case 'openai-responses':
      return {
        thinkingStyle: 'openai_reasoning_effort',
        supportedEfforts: ['auto', 'none', 'low', 'medium', 'high'],
        defaultEffort: 'auto',
      };
    case 'anthropic-messages': {
      const isLegacy = /claude-3-7|claude-sonnet-4-0|claude-opus-4-0/i.test(modelId);
      return {
        thinkingStyle: isLegacy ? 'anthropic_budget_tokens' : 'anthropic_adaptive_effort',
        supportedEfforts: ['auto', 'low', 'medium', 'high'],
        defaultEffort: 'auto',
      };
    }
    case 'google-gemini': {
      const isBudget = /gemini-2\.5/i.test(modelId);
      return {
        thinkingStyle: isBudget ? 'gemini_thinking_budget' : 'gemini_thinking_level',
        supportedEfforts: ['auto', 'none', 'low', 'medium', 'high'],
        defaultEffort: 'auto',
      };
    }
    case 'openai-chat-compat':
      return {
        thinkingStyle: 'deepseek_reasoning_content',
        supportedEfforts: ['auto', 'none', 'low', 'medium', 'high'],
        defaultEffort: 'auto',
      };
    default:
      return {
        thinkingStyle: 'none',
        supportedEfforts: [],
        defaultEffort: null,
      };
  }
}

function summarizeCapabilities(m: Pick<ModelsDevNormalizedModel, 'reasoning' | 'vision' | 'tools'>): string {
  const parts: string[] = [];
  if (m.reasoning) parts.push('深度思考');
  if (m.vision) parts.push('视觉');
  if (m.tools) parts.push('工具调用');
  return parts.length > 0 ? parts.join(' · ') : '通用对话';
}

export function convertModelsDevEntry(
  entry: ModelsDevNormalizedModel,
  provider: Pick<ProviderConfig, 'id' | 'protocol'>,
  source: ModelDefinition['source'] = 'models.dev'
): ModelDefinition {
  const thinking = inferThinkingMeta(provider.protocol, entry.id, entry.reasoning);
  return {
    id: entry.id,
    providerId: provider.id,
    protocol: provider.protocol,
    displayName: entry.name,
    contextWindowTokens: entry.contextWindowTokens,
    contextLabel: formatContextLabel(entry.contextWindowTokens),
    defaultEffort: thinking.defaultEffort,
    supportedEfforts: thinking.supportedEfforts,
    capabilitiesSummary: summarizeCapabilities(entry),
    capabilities: {
      vision: entry.vision,
      tools: entry.tools,
      reasoning: entry.reasoning,
      promptCaching:
        provider.protocol === 'anthropic-messages' ||
        provider.protocol === 'openai-responses' ||
        provider.protocol === 'google-gemini' ||
        provider.id === 'deepseek',
      nativeCompaction: provider.protocol === 'openai-responses',
      thinkingStyle: thinking.thinkingStyle,
    },
    source,
  };
}

/**
 * Builds preset `ModelDefinition[]` for a given provider from a cached `models.dev` snapshot.
 */
export function buildPresetModelsFromModelsDev(
  provider: Pick<ProviderConfig, 'id' | 'name' | 'baseUrl' | 'protocol'>,
  snapshot: ModelsDevSnapshot,
  maxModels = 24
): ModelDefinition[] {
  const key = resolveModelsDevProviderKey(provider, snapshot);
  if (!key) return [];
  const pEntry = snapshot.providers[key];
  if (!pEntry) return [];
  return pEntry.models
    .slice(0, maxModels)
    .map((m) => convertModelsDevEntry(m, provider, 'models.dev'));
}

interface SnapshotModelIndex {
  byProvider: Map<string, Map<string, ModelsDevNormalizedModel>>;
  byRawModelId: Map<string, ModelsDevNormalizedModel>;
}

const snapshotIndexCache = new WeakMap<ModelsDevSnapshot, SnapshotModelIndex>();

function getSnapshotIndex(snapshot: ModelsDevSnapshot): SnapshotModelIndex {
  let idx = snapshotIndexCache.get(snapshot);
  if (idx) return idx;
  const byProvider = new Map<string, Map<string, ModelsDevNormalizedModel>>();
  const byRawModelId = new Map<string, ModelsDevNormalizedModel>();
  for (const [providerKey, provider] of Object.entries(snapshot.providers)) {
    const pMap = new Map<string, ModelsDevNormalizedModel>();
    for (const m of provider.models) {
      if (!pMap.has(m.id)) pMap.set(m.id, m);
      if (!byRawModelId.has(m.id)) byRawModelId.set(m.id, m);
    }
    byProvider.set(providerKey, pMap);
  }
  idx = { byProvider, byRawModelId };
  snapshotIndexCache.set(snapshot, idx);
  return idx;
}

function findModelInSnapshot(
  modelId: string,
  providerKey: string | null,
  snapshot: ModelsDevSnapshot
): ModelsDevNormalizedModel | null {
  const stripped = modelId.includes('/') ? modelId.split('/').pop()! : modelId;
  const index = getSnapshotIndex(snapshot);

  if (providerKey) {
    const pMap = index.byProvider.get(providerKey);
    if (pMap) {
      const exact = pMap.get(modelId) ?? (stripped !== modelId ? pMap.get(stripped) : undefined);
      if (exact) return exact;
    }
  }

  return (
    index.byRawModelId.get(modelId) ??
    (stripped !== modelId ? index.byRawModelId.get(stripped) : undefined) ??
    null
  );
}

/**
 * Enriches a model returned by a provider's `/models` endpoint (which often only includes IDs)
 * with authoritative context window, display name, and capability flags from `models.dev`.
 */
export function enrichModelWithModelsDev(
  model: ModelDefinition,
  provider: Pick<ProviderConfig, 'id' | 'name' | 'baseUrl' | 'protocol'>,
  snapshot: ModelsDevSnapshot | null
): ModelDefinition {
  if (!snapshot) return model;
  const providerKey = resolveModelsDevProviderKey(provider, snapshot);
  const meta = findModelInSnapshot(model.id, providerKey, snapshot);
  if (!meta) return model;

  const thinking = inferThinkingMeta(provider.protocol, model.id, meta.reasoning);
  return {
    ...model,
    displayName: meta.name || model.displayName,
    contextWindowTokens: meta.contextWindowTokens,
    contextLabel: formatContextLabel(meta.contextWindowTokens),
    defaultEffort: model.defaultEffort !== undefined ? model.defaultEffort : thinking.defaultEffort,
    supportedEfforts: thinking.supportedEfforts,
    capabilitiesSummary: summarizeCapabilities(meta),
    capabilities: {
      ...model.capabilities,
      vision: meta.vision,
      tools: meta.tools,
      reasoning: meta.reasoning,
      thinkingStyle: thinking.thinkingStyle,
    },
  };
}

export const CURATED_PROVIDER_PRESETS: ModelsDevProviderPreset[] = [
  {
    id: 'aihubmix',
    label: 'AiHubMix',
    name: 'AiHubMix',
    baseUrl: 'https://aihubmix.com/v1',
    protocol: 'openai-chat-compat',
  },
  {
    id: '302ai',
    label: '302.AI',
    name: '302.AI',
    baseUrl: 'https://api.302.ai/v1',
    protocol: 'openai-chat-compat',
  },
  {
    id: 'perplexity',
    modelsDevKey: 'perplexity',
    label: 'Perplexity',
    name: 'Perplexity',
    baseUrl: 'https://api.perplexity.ai',
    protocol: 'openai-chat-compat',
  },
  {
    id: 'cerebras',
    modelsDevKey: 'cerebras',
    label: 'Cerebras',
    name: 'Cerebras',
    baseUrl: 'https://api.cerebras.ai/v1',
    protocol: 'openai-chat-compat',
  },
  {
    id: 'nvidia',
    modelsDevKey: 'nvidia',
    label: 'NVIDIA NIM',
    name: 'NVIDIA',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    protocol: 'openai-chat-compat',
  },
  {
    id: 'stepfun',
    modelsDevKey: 'stepfun',
    label: '阶跃星辰',
    name: 'StepFun',
    baseUrl: 'https://api.stepfun.com/v1',
    protocol: 'openai-chat-compat',
  },
  {
    id: 'hunyuan',
    modelsDevKey: 'hunyuan',
    label: '腾讯混元',
    name: '腾讯混元',
    baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    protocol: 'openai-chat-compat',
  },
  {
    id: 'cohere',
    modelsDevKey: 'cohere',
    label: 'Cohere',
    name: 'Cohere',
    baseUrl: 'https://api.cohere.ai/compatibility/v1',
    protocol: 'openai-chat-compat',
  },
  {
    id: 'github',
    label: 'GitHub Models',
    name: 'GitHub Models',
    baseUrl: 'https://models.inference.ai.azure.com',
    protocol: 'openai-chat-compat',
  },
  {
    id: 'custom',
    label: '自定义端点',
    name: '',
    baseUrl: '',
    protocol: 'openai-chat-compat',
  },
];

/**
 * Merges live endpoint URLs and model counts from `models.dev` into the curated quick-add presets.
 */
export function buildProviderPresetsFromModelsDev(
  snapshot: ModelsDevSnapshot | null
): ModelsDevProviderPreset[] {
  if (!snapshot) return CURATED_PROVIDER_PRESETS;
  return CURATED_PROVIDER_PRESETS.map((preset) => {
    if (!preset.modelsDevKey) return preset;
    const entry = snapshot.providers[preset.modelsDevKey];
    if (!entry) return preset;
    return {
      ...preset,
      baseUrl: entry.api?.trim() || preset.baseUrl,
      modelCount: entry.models.length,
    };
  });
}
