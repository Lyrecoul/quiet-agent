/**
 * Web Search API provider protocol & configuration types.
 * Provider implementations reference Rikkahub's `search` module across 18 REST search/scrape APIs.
 */

export type SearchProviderType =
  | 'tavily'
  | 'exa'
  | 'brave'
  | 'serper'
  | 'firecrawl'
  | 'jina'
  | 'perplexity'
  | 'bocha'
  | 'zhipu'
  | 'deepseek'
  | 'kimi'
  | 'doubao'
  | 'metaso'
  | 'searxng'
  | 'linkup'
  | 'ollama'
  | 'grok'
  | 'tinyfish';

export type TavilySearchDepth = 'basic' | 'advanced';
export type DoubaoSearchMode = 'custom' | 'global';
export type LinkUpSearchDepth = 'standard' | 'deep';

export interface SearchProviderOptions {
  /** Tavily (`basic` | `advanced`) or LinkUp (`standard` | `deep`). */
  depth?: string;
  /** Tavily: let Tavily synthesize an answer summary alongside search results. */
  includeAnswer?: boolean;
  /** Doubao: `custom` (`web_search`) or `global` (`global_search`). */
  mode?: DoubaoSearchMode;
  /** SearXNG: base instance URL (e.g. `https://searx.example.com`). */
  url?: string;
  /** SearXNG: comma-separated engine list (optional). */
  engines?: string;
  /** SearXNG: language code such as `zh-CN` or `en` (optional). */
  language?: string;
  /** SearXNG: optional HTTP Basic Auth username. */
  username?: string;
  /** Perplexity: optional max_tokens budget across all results. */
  maxTokens?: number;
  /** Perplexity: optional max_tokens_per_page limit. */
  maxTokensPerPage?: number;
  /** Jina: search endpoint URL (default `https://s.jina.ai/`). */
  searchUrl?: string;
  /** Jina: scrape/reader endpoint URL (default `https://r.jina.ai/`). */
  scrapeUrl?: string;
  /** Bocha: whether to request long-form summaries. */
  summary?: boolean;
  /** Grok: model ID (default `grok-4-1-fast-non-reasoning`). */
  model?: string;
  /** Grok: Responses endpoint URL (default `https://api.x.ai/v1/responses`). */
  customUrl?: string;
  /** Grok: system prompt for the grounded search call. */
  systemPrompt?: string;
  /** Kimi: API base URL (`https://api.moonshot.cn/v1` or `https://api.moonshot.ai/v1`). */
  baseUrl?: string;
}

export interface SearchProviderConfig {
  id: string;
  type: SearchProviderType;
  name: string;
  enabled: boolean;
  requiresApiKey: boolean;
  supportsScrape: boolean;
  /** Never exposes raw API key to renderer; indicates whether keychain holds a key (or no key needed). */
  hasStoredSecret: boolean;
  /** For SearXNG optional HTTP Basic Auth password stored in OS keychain. */
  hasStoredPassword?: boolean;
  options: SearchProviderOptions;
  lastTestedAt?: string;
  lastLatencyMs?: number;
}

export interface SearchProviderCredentials {
  apiKey?: string;
  password?: string;
}

export interface SearchCommonOptions {
  /** Maximum number of results requested per search call (1–20, default 8). */
  resultSize: number;
  /** Whether to mount `scrape_web` when the active provider supports page fetching. */
  enableScrape: boolean;
}

export interface WebSearchSettings {
  /** Master composer toggle for mounting web search tools during runs. */
  enabled: boolean;
  /** Active search provider config ID (e.g. `tavily`, `exa`, `bocha`, `searxng`). */
  activeProviderId: string;
  commonOptions: SearchCommonOptions;
}

export interface SearchResultItem {
  title: string;
  url: string;
  text: string;
  publishedDate?: string;
  highlights?: string[];
}

export interface SearchResult {
  answer?: string;
  items: SearchResultItem[];
  images?: string[];
  /** Local ISO timestamp when results were retrieved; not a publication date. */
  retrievedAt?: string;
}

export interface ScrapedResultMetadata {
  title?: string;
  description?: string;
  language?: string;
  publishedDate?: string;
}

export interface ScrapedResultUrl {
  url: string;
  content: string;
  metadata?: ScrapedResultMetadata;
}

export interface ScrapedResult {
  urls: ScrapedResultUrl[];
  retrievedAt?: string;
}

export interface SearchTestResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  result?: SearchResult;
}

export interface SearchProviderMeta {
  type: SearchProviderType;
  name: string;
  tagline: string;
  docsUrl: string;
  docsLabel: string;
  requiresApiKey: boolean;
  supportsScrape: boolean;
  defaultOptions: SearchProviderOptions;
}

export const DEFAULT_KIMI_SEARCH_BASE_URL = 'https://api.moonshot.cn/v1';
export const GLOBAL_KIMI_SEARCH_BASE_URL = 'https://api.moonshot.ai/v1';
export const DEFAULT_JINA_SEARCH_URL = 'https://s.jina.ai/';
export const DEFAULT_JINA_SCRAPE_URL = 'https://r.jina.ai/';
export const DEFAULT_GROK_SEARCH_URL = 'https://api.x.ai/v1/responses';
export const DEFAULT_GROK_SEARCH_MODEL = 'grok-4-1-fast-non-reasoning';
export const DEFAULT_GROK_SYSTEM_PROMPT =
  "You are a helpful search assistant. Search the web to find accurate and up-to-date information for the user's query. Provide a comprehensive answer with citations.";

export const SEARCH_PROVIDER_ORDER: readonly SearchProviderType[] = [
  'tavily',
  'exa',
  'brave',
  'serper',
  'firecrawl',
  'jina',
  'perplexity',
  'bocha',
  'zhipu',
  'deepseek',
  'kimi',
  'doubao',
  'metaso',
  'searxng',
  'linkup',
  'ollama',
  'grok',
  'tinyfish',
];

export const SEARCH_PROVIDER_META: Record<SearchProviderType, SearchProviderMeta> = {
  tavily: {
    type: 'tavily',
    name: 'Tavily',
    tagline: 'AI 原生搜索与网页提取，支持 general / news / finance 主题',
    docsUrl: 'https://app.tavily.com/home',
    docsLabel: '获取 Tavily API Key',
    requiresApiKey: true,
    supportsScrape: true,
    defaultOptions: { depth: 'advanced', includeAnswer: true },
  },
  exa: {
    type: 'exa',
    name: 'Exa',
    tagline: '神经语义搜索与高质量全文抓取，支持日期与域名过滤',
    docsUrl: 'https://dashboard.exa.ai/api-keys',
    docsLabel: '获取 Exa API Key',
    requiresApiKey: true,
    supportsScrape: true,
    defaultOptions: {},
  },
  brave: {
    type: 'brave',
    name: 'Brave Search',
    tagline: '独立索引的隐私优先网页搜索 API',
    docsUrl: 'https://api.search.brave.com/',
    docsLabel: '获取 Brave Search API Key',
    requiresApiKey: true,
    supportsScrape: false,
    defaultOptions: {},
  },
  serper: {
    type: 'serper',
    name: 'Serper',
    tagline: '高速低延迟的 Google 搜索结果与知识图谱 API',
    docsUrl: 'https://serper.dev/api-keys',
    docsLabel: '获取 Serper API Key',
    requiresApiKey: true,
    supportsScrape: false,
    defaultOptions: {},
  },
  firecrawl: {
    type: 'firecrawl',
    name: 'Firecrawl',
    tagline: 'v2 网页搜索与 Markdown 正文抓取，支持 GitHub / Research 分类',
    docsUrl: 'https://docs.firecrawl.dev/features/search',
    docsLabel: '获取 Firecrawl API Key',
    requiresApiKey: true,
    supportsScrape: true,
    defaultOptions: {},
  },
  jina: {
    type: 'jina',
    name: 'Jina',
    tagline: 'Jina Search 与 Reader Markdown 网页解析，支持自定义端点',
    docsUrl: 'https://jina.ai/',
    docsLabel: '获取 Jina API Key',
    requiresApiKey: true,
    supportsScrape: true,
    defaultOptions: {
      searchUrl: DEFAULT_JINA_SEARCH_URL,
      scrapeUrl: DEFAULT_JINA_SCRAPE_URL,
    },
  },
  perplexity: {
    type: 'perplexity',
    name: 'Perplexity',
    tagline: '面向大模型的结构化实时搜索 API，支持 Token 预算控制',
    docsUrl: 'https://www.perplexity.ai/settings/api',
    docsLabel: '获取 Perplexity API Key',
    requiresApiKey: true,
    supportsScrape: false,
    defaultOptions: {},
  },
  bocha: {
    type: 'bocha',
    name: '博查 Bocha',
    tagline: '面向中文互联网优化的高相关性 AI 联网搜索与长摘要',
    docsUrl: 'https://open.bochaai.com/',
    docsLabel: '获取博查 API Key',
    requiresApiKey: true,
    supportsScrape: false,
    defaultOptions: { summary: true },
  },
  zhipu: {
    type: 'zhipu',
    name: '智谱 Web Search',
    tagline: '智谱 BigModel 官方标准联网搜索接口',
    docsUrl: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys',
    docsLabel: '获取智谱 API Key',
    requiresApiKey: true,
    supportsScrape: false,
    defaultOptions: {},
  },
  deepseek: {
    type: 'deepseek',
    name: 'DeepSeek Search',
    tagline: 'DeepSeek 官方搜索与网页抓取工具，支持 site: / after: 检索语法',
    docsUrl: 'https://platform.deepseek.com/api_keys',
    docsLabel: '获取 DeepSeek API Key',
    requiresApiKey: true,
    supportsScrape: true,
    defaultOptions: {},
  },
  kimi: {
    type: 'kimi',
    name: 'Kimi Search',
    tagline: 'Moonshot 官方增强检索与 Markdown 抓取，支持站点与时间窗口过滤',
    docsUrl: 'https://platform.kimi.com/console/api-keys',
    docsLabel: '获取 Kimi API Key',
    requiresApiKey: true,
    supportsScrape: true,
    defaultOptions: { baseUrl: DEFAULT_KIMI_SEARCH_BASE_URL },
  },
  doubao: {
    type: 'doubao',
    name: '豆包搜索',
    tagline: '火山引擎联网搜索 API，支持标准（Custom）与全网（Global）模式',
    docsUrl: 'https://console.volcengine.com/search-infinity/api-key',
    docsLabel: '获取豆包搜索 API Key',
    requiresApiKey: true,
    supportsScrape: false,
    defaultOptions: { mode: 'custom' },
  },
  metaso: {
    type: 'metaso',
    name: '秘塔搜索',
    tagline: '中文深度检索与无广告网页索引 API',
    docsUrl: 'https://metaso.cn/',
    docsLabel: '访问秘塔搜索开放平台',
    requiresApiKey: true,
    supportsScrape: false,
    defaultOptions: {},
  },
  searxng: {
    type: 'searxng',
    name: 'SearXNG',
    tagline: '开源自托管元搜索引擎，无需第三方 API Key，支持 Basic Auth',
    docsUrl: 'https://docs.searxng.org/',
    docsLabel: '查看 SearXNG 文档',
    requiresApiKey: false,
    supportsScrape: false,
    defaultOptions: { url: '', engines: '', language: '', username: '' },
  },
  linkup: {
    type: 'linkup',
    name: 'LinkUp',
    tagline: '带来源引用的高精度 AI 搜索与网页抓取（Standard / Deep）',
    docsUrl: 'https://www.linkup.so/',
    docsLabel: '获取 LinkUp API Key',
    requiresApiKey: true,
    supportsScrape: true,
    defaultOptions: { depth: 'standard' },
  },
  ollama: {
    type: 'ollama',
    name: 'Ollama Search',
    tagline: 'Ollama 云端 Web Search 与 Web Fetch 官方 API',
    docsUrl: 'https://ollama.com/settings/keys',
    docsLabel: '获取 Ollama API Key',
    requiresApiKey: true,
    supportsScrape: true,
    defaultOptions: {},
  },
  grok: {
    type: 'grok',
    name: 'Grok Search',
    tagline: '基于 xAI Responses API 的全网 + X 实时检索与综合回答',
    docsUrl: 'https://console.x.ai/',
    docsLabel: '获取 xAI API Key',
    requiresApiKey: true,
    supportsScrape: false,
    defaultOptions: {
      model: DEFAULT_GROK_SEARCH_MODEL,
      customUrl: DEFAULT_GROK_SEARCH_URL,
      systemPrompt: DEFAULT_GROK_SYSTEM_PROMPT,
    },
  },
  tinyfish: {
    type: 'tinyfish',
    name: 'Tinyfish',
    tagline: '面向 Agent 的意图感知搜索与 Markdown 抓取 API',
    docsUrl: 'https://agent.tinyfish.ai/api-keys',
    docsLabel: '获取 Tinyfish API Key',
    requiresApiKey: true,
    supportsScrape: true,
    defaultOptions: {},
  },
};

export const DEFAULT_SEARCH_COMMON_OPTIONS: SearchCommonOptions = {
  resultSize: 8,
  enableScrape: true,
};

export const DEFAULT_WEB_SEARCH_SETTINGS: WebSearchSettings = {
  enabled: false,
  activeProviderId: 'tavily',
  commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
};

export const DEFAULT_BUILTIN_SEARCH_PROVIDERS: SearchProviderConfig[] = SEARCH_PROVIDER_ORDER.map(
  (type) => {
    const meta = SEARCH_PROVIDER_META[type];
    return {
      id: type,
      type,
      name: meta.name,
      enabled: true,
      requiresApiKey: meta.requiresApiKey,
      supportsScrape: meta.supportsScrape,
      hasStoredSecret: !meta.requiresApiKey,
      options: { ...meta.defaultOptions },
    };
  }
);

/**
 * Returns true if the search provider has all required credentials/URL configured and can execute searches.
 */
export function isSearchProviderReady(config: SearchProviderConfig | undefined | null): boolean {
  if (!config || !config.enabled) return false;
  if (config.type === 'searxng') {
    return Boolean(config.options.url?.trim());
  }
  if (!config.requiresApiKey) return true;
  return config.hasStoredSecret;
}
