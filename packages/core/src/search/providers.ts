import type { LocalToolDefinition, ToolJsonSchema } from '../tools/types.js';
import {
  DEFAULT_GROK_SEARCH_MODEL,
  DEFAULT_GROK_SEARCH_URL,
  DEFAULT_GROK_SYSTEM_PROMPT,
  DEFAULT_JINA_SCRAPE_URL,
  DEFAULT_JINA_SEARCH_URL,
  DEFAULT_KIMI_SEARCH_BASE_URL,
  SEARCH_PROVIDER_META,
  type DoubaoSearchMode,
  type ScrapedResult,
  type SearchCommonOptions,
  type SearchProviderConfig,
  type SearchProviderCredentials,
  type SearchResult,
  type SearchResultItem,
  type SearchTestResult,
} from './types.js';

const SEARCH_QUERY_DESCRIPTION =
  'Concise search keywords, not a full sentence. Write them in the language the best sources on the topic ' +
  'are written in: usually English for technology, science and international topics; the local language ' +
  'for region-specific topics such as local news, policies, communities or products. ' +
  'Keep proper nouns, product names and error messages verbatim.';

const EXA_MAX_EVIDENCE_TEXT_CHARS = 8_000;
const EXA_MAX_EVIDENCE_HIGHLIGHT_CHARS = 1_200;
const MAX_SCRAPE_OUTPUT_CHARS = 24_000;
const MAX_SEARCH_OUTPUT_CHARS = 24_000;
const DEFAULT_SEARCH_TIMEOUT_MS = 30_000;

export type SearchFetchImpl = typeof fetch;

function clampInt(value: number, min: number, max: number): number {
  const n = Math.floor(Number.isFinite(value) ? value : min);
  return Math.max(min, Math.min(max, n));
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((item) => item.length > 0);
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  return [];
}

function asOptionalInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function requireQuery(args: Record<string, unknown>): string {
  const query = asNonEmptyString(args.query);
  if (!query) {
    throw new Error('缺少搜索关键词（query）');
  }
  return query;
}

import { assertSafePublicHttpUrl, readResponseTextBounded } from '../shared/http.js';

const MAX_SEARCH_RESPONSE_BYTES = 8 * 1024 * 1024;

function requireUrl(args: Record<string, unknown>): string {
  const url = asNonEmptyString(args.url);
  if (!url) {
    throw new Error('缺少网页链接（url）');
  }
  const parsed = assertSafePublicHttpUrl(url, { allowLocalhost: false });
  return parsed.toString();
}

function requireApiKey(config: SearchProviderConfig, credentials: SearchProviderCredentials): string {
  const raw = credentials.apiKey?.trim();
  if (!raw) {
    throw new Error(`尚未配置 ${config.name} 的 API Key`);
  }
  // Support comma- or newline-separated keys gracefully (matching Rikkahub KeyRoulette convention)
  const keys = raw
    .split(/[\n,]/)
    .map((k) => k.trim())
    .filter(Boolean);
  return keys[0] ?? raw;
}

function extractReadableHttpError(providerName: string, status: number, bodyText: string): string {
  const trimmed = bodyText.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: { message?: string; code?: string } | string;
        message?: string;
        detail?: string;
        msg?: string;
      };
      const errObj = typeof parsed.error === 'object' && parsed.error !== null ? parsed.error : undefined;
      const msg =
        (typeof parsed.error === 'string' ? parsed.error : errObj?.message) ??
        parsed.message ??
        parsed.detail ??
        parsed.msg;
      if (msg && msg.trim()) {
        return `${providerName} 请求失败 (HTTP ${status}): ${msg.trim()}`;
      }
    } catch {
      // fall through to raw snippet
    }
    return `${providerName} 请求失败 (HTTP ${status}): ${trimmed.slice(0, 240)}`;
  }
  return `${providerName} 请求失败 (HTTP ${status})`;
}

async function fetchJsonWithTimeout<T>(
  fetchImpl: SearchFetchImpl,
  url: string,
  init: RequestInit,
  providerName: string,
  externalSignal?: AbortSignal
): Promise<T> {
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), DEFAULT_SEARCH_TIMEOUT_MS);

  const onExternalAbort = () => timeoutController.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      throw new DOMException('Aborted', 'AbortError');
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const res = await fetchImpl(url, {
      ...init,
      signal: timeoutController.signal,
    });
    const rawText = await readResponseTextBounded(
      res,
      MAX_SEARCH_RESPONSE_BYTES,
      timeoutController.signal
    );
    if (!res.ok) {
      throw new Error(extractReadableHttpError(providerName, res.status, rawText));
    }
    try {
      return JSON.parse(rawText) as T;
    } catch {
      throw new Error(`${providerName} 返回了无法解析的 JSON 响应`);
    }
  } catch (err) {
    if (externalSignal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (timeoutController.signal.aborted) {
      throw new Error(`${providerName} 请求超时（>${Math.round(DEFAULT_SEARCH_TIMEOUT_MS / 1000)}s）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

function encodeBasicAuth(username: string, password: string): string {
  const raw = `${username}:${password}`;
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(raw, 'utf-8').toString('base64');
  }
  return btoa(unescape(encodeURIComponent(raw)));
}

/**
 * Returns the provider-specific JSON Schema for `search_web`, matching Rikkahub's schemas.
 */
export function getSearchToolParameters(config: SearchProviderConfig): ToolJsonSchema {
  switch (config.type) {
    case 'tavily':
      return {
        type: 'object',
        properties: {
          query: { type: 'string', description: SEARCH_QUERY_DESCRIPTION },
          topic: {
            type: 'string',
            description: 'Search topic (one of `general`, `news`, `finance`).',
            enum: ['general', 'news', 'finance'],
          },
        },
        required: ['query'],
      };

    case 'exa':
      return {
        type: 'object',
        properties: {
          query: { type: 'string', description: SEARCH_QUERY_DESCRIPTION },
          type: {
            type: 'string',
            description:
              'Search type: fast (quick results), auto (default, balanced), deep (synthesized answer with citations).',
            enum: ['fast', 'auto', 'deep'],
          },
          startPublishedDate: {
            type: 'string',
            description: 'Optional ISO-8601 publication date lower bound; results published after this date.',
          },
          endPublishedDate: {
            type: 'string',
            description: 'Optional ISO-8601 publication date upper bound; results published before this date.',
          },
          includeDomains: {
            type: 'array',
            description: 'Optional list of domains to include.',
            items: { type: 'string' },
          },
          excludeDomains: {
            type: 'array',
            description: 'Optional list of domains to exclude.',
            items: { type: 'string' },
          },
          maxAgeHours: {
            type: 'integer',
            description:
              'Optional maximum age in hours (-1 to 720) for fetched page content; use only when freshness matters.',
          },
        },
        required: ['query'],
      };

    case 'firecrawl':
      return {
        type: 'object',
        properties: {
          query: { type: 'string', description: SEARCH_QUERY_DESCRIPTION },
          sources: {
            type: 'array',
            description: 'Optional list of sources: `web`, `news` (default `web`).',
            items: { type: 'string' },
          },
          categories: {
            type: 'array',
            description: 'Optional list of categories: `github`, `research`. Leave empty for no filtering.',
            items: { type: 'string' },
          },
        },
        required: ['query'],
      };

    case 'deepseek':
      return {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              `${SEARCH_QUERY_DESCRIPTION} 1-128 characters. Supports operators: site:, -site:, -keyword, "exact phrase", lang:zh,en, after:2025-01-01, before:2026-06-01.`,
          },
        },
        required: ['query'],
      };

    case 'kimi':
      return {
        type: 'object',
        properties: {
          query: { type: 'string', description: SEARCH_QUERY_DESCRIPTION },
          sites: {
            type: 'array',
            description: 'Optional domains to restrict results to (OR), at most 5, e.g. `github.com`.',
            items: { type: 'string' },
          },
          start_date: {
            type: 'string',
            description: 'Optional lower bound of result date. Format: YYYY, YYYY-MM or YYYY-MM-DD.',
          },
          end_date: {
            type: 'string',
            description: 'Optional upper bound of result date. Format: YYYY, YYYY-MM or YYYY-MM-DD.',
          },
        },
        required: ['query'],
      };

    case 'grok':
      return {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'The question to ask, can be a natural language question.',
          },
        },
        required: ['query'],
      };

    case 'tinyfish':
      return {
        type: 'object',
        properties: {
          query: { type: 'string', description: SEARCH_QUERY_DESCRIPTION },
          purpose: {
            type: 'string',
            description:
              'Optional goal the results will be used for, e.g. "Find an open-source PDF parser in Python". Improves relevance.',
          },
        },
        required: ['query'],
      };

    default:
      return {
        type: 'object',
        properties: {
          query: { type: 'string', description: SEARCH_QUERY_DESCRIPTION },
        },
        required: ['query'],
      };
  }
}

/**
 * Returns the JSON Schema for `scrape_web` if the provider supports page scraping, or `null` otherwise.
 */
export function getScrapeToolParameters(config: SearchProviderConfig): ToolJsonSchema | null {
  switch (config.type) {
    case 'tavily':
    case 'jina':
    case 'deepseek':
    case 'kimi':
    case 'linkup':
    case 'ollama':
    case 'tinyfish':
      return {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL to scrape for detailed page content.' },
        },
        required: ['url'],
      };

    case 'exa':
      return {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL to scrape for detailed page content.' },
          maxAgeHours: {
            type: 'integer',
            description: 'Optional maximum age in hours (-1 to 720) for fetched page content.',
          },
        },
        required: ['url'],
      };

    case 'firecrawl':
      return {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL to scrape for detailed page content.' },
          onlyMainContent: {
            type: 'boolean',
            description: 'Whether to only scrape main content (default true).',
          },
        },
        required: ['url'],
      };

    default:
      return null;
  }
}

/**
 * Builds the active `search_web` (and optional `scrape_web`) tool definitions to mount into the Agent loop.
 */
export function buildWebSearchTools(
  config: SearchProviderConfig,
  commonOptions: SearchCommonOptions,
  todayIsoDate = new Date().toISOString().slice(0, 10)
): LocalToolDefinition[] {
  const scrapeParams = commonOptions.enableScrape ? getScrapeToolParameters(config) : null;
  const tools: LocalToolDefinition[] = [
    {
      name: 'search_web',
      description: [
        `Search the web via ${config.name} for up-to-date or specific information.`,
        'Use this when the user asks for recent news, current facts, documentation, or verification.',
        'Do not treat result order as proof of freshness. Inspect each result title, URL, publication date, and snippet before making a current claim.',
        scrapeParams
          ? 'If snippets are insufficient or a claim needs verification, run another focused search or call scrape_web on the primary source.'
          : 'Generate focused keywords and run multiple searches if needed.',
        `Today is ${todayIsoDate}.`,
        'When citing search results in your answer, include standard Markdown links `[Source Title](url)` so the user can verify primary sources.',
      ].join(' '),
      defaultRisk: 'read',
      concurrency: 'shared',
      parameters: getSearchToolParameters(config),
    },
  ];

  if (scrapeParams) {
    tools.push({
      name: 'scrape_web',
      description:
        `Scrape a specific URL via ${config.name} for detailed Markdown/text page content. ` +
        'Use this when the user requests content from a specific page, when search snippets are insufficient, ' +
        'or when a current claim needs verification against a primary source.',
      defaultRisk: 'read',
      concurrency: 'shared',
      parameters: scrapeParams,
    });
  }

  return tools;
}

export interface ExecuteWebSearchParams {
  config: SearchProviderConfig;
  credentials: SearchProviderCredentials;
  commonOptions: SearchCommonOptions;
  args: Record<string, unknown>;
  signal?: AbortSignal;
  fetchImpl?: SearchFetchImpl;
}

/**
 * Executes a web search against any of the 18 Rikkahub-referenced search API providers.
 */
export async function executeWebSearch(params: ExecuteWebSearchParams): Promise<SearchResult> {
  const { config, credentials, commonOptions, args, signal } = params;
  const fetchImpl = params.fetchImpl ?? fetch;
  const resultSize = clampInt(commonOptions.resultSize || 8, 1, 50);
  const retrievedAt = new Date().toISOString();

  switch (config.type) {
    case 'tavily': {
      const query = requireQuery(args);
      const topic = asNonEmptyString(args.topic) ?? 'general';
      if (topic !== 'general' && topic !== 'news' && topic !== 'finance') {
        throw new Error('Tavily topic 必须是 general、news 或 finance 之一');
      }
      const apiKey = requireApiKey(config, credentials);
      const includeAnswer = config.options.includeAnswer ?? true;
      const body = {
        query,
        max_results: clampInt(resultSize, 1, 20),
        search_depth: asNonEmptyString(config.options.depth) ?? 'advanced',
        topic,
        include_answer: includeAnswer ? 'advanced' : false,
        include_images: true,
      };
      const data = await fetchJsonWithTimeout<{
        answer?: string;
        images?: Array<string | { url?: string }>;
        results?: Array<{ title?: string; url?: string; content?: string; published_date?: string }>;
      }>(
        fetchImpl,
        'https://api.tavily.com/search',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
        config.name,
        signal
      );

      const images = (data.images ?? [])
        .map((img) => (typeof img === 'string' ? img : img?.url ?? ''))
        .filter(Boolean);

      return {
        answer: asNonEmptyString(data.answer),
        items: (data.results ?? []).map((item) => ({
          title: item.title ?? item.url ?? '',
          url: item.url ?? '',
          text: item.content ?? '',
          publishedDate: asNonEmptyString(item.published_date),
        })),
        images: images.length > 0 ? images : undefined,
        retrievedAt,
      };
    }

    case 'exa': {
      const query = requireQuery(args);
      const apiKey = requireApiKey(config, credentials);
      const startPublishedDate = asNonEmptyString(args.startPublishedDate);
      const endPublishedDate = asNonEmptyString(args.endPublishedDate);
      const includeDomains = asStringList(args.includeDomains);
      const excludeDomains = asStringList(args.excludeDomains);
      const rawMaxAge = asOptionalInt(args.maxAgeHours);
      const maxAgeHours =
        rawMaxAge !== undefined && rawMaxAge >= -1 && rawMaxAge <= 720 ? rawMaxAge : undefined;

      const hasEvidenceOptions = Boolean(
        startPublishedDate ||
          endPublishedDate ||
          includeDomains.length > 0 ||
          excludeDomains.length > 0 ||
          maxAgeHours !== undefined
      );

      const contents: Record<string, unknown> = hasEvidenceOptions
        ? {
            text: { maxCharacters: EXA_MAX_EVIDENCE_TEXT_CHARS },
            highlights: { maxCharacters: EXA_MAX_EVIDENCE_HIGHLIGHT_CHARS },
          }
        : { text: true };
      if (maxAgeHours !== undefined) {
        contents.maxAgeHours = maxAgeHours;
      }

      const body: Record<string, unknown> = {
        query,
        numResults: clampInt(resultSize, 1, 20),
        type: asNonEmptyString(args.type) ?? 'auto',
        contents,
      };
      if (startPublishedDate) body.startPublishedDate = startPublishedDate;
      if (endPublishedDate) body.endPublishedDate = endPublishedDate;
      if (includeDomains.length > 0) body.includeDomains = includeDomains;
      if (excludeDomains.length > 0) body.excludeDomains = excludeDomains;

      const data = await fetchJsonWithTimeout<{
        output?: { content?: string };
        results?: Array<{
          title?: string;
          url?: string;
          text?: string;
          publishedDate?: string;
          image?: string;
          highlights?: string[];
        }>;
      }>(
        fetchImpl,
        'https://api.exa.ai/search',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
        config.name,
        signal
      );

      const images = (data.results ?? [])
        .map((r) => asNonEmptyString(r.image))
        .filter((u): u is string => Boolean(u));

      return {
        answer: asNonEmptyString(data.output?.content),
        items: (data.results ?? []).map((r) => ({
          title: r.title ?? r.url ?? '',
          url: r.url ?? '',
          text: r.text ?? '',
          publishedDate: asNonEmptyString(r.publishedDate),
          highlights: r.highlights && r.highlights.length > 0 ? r.highlights : undefined,
        })),
        images: images.length > 0 ? images : undefined,
        retrievedAt,
      };
    }

    case 'brave': {
      const query = requireQuery(args);
      const apiKey = requireApiKey(config, credentials);
      const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${clampInt(resultSize, 1, 20)}`;
      const data = await fetchJsonWithTimeout<{
        web?: { results?: Array<{ title?: string; url?: string; description?: string; age?: string }> };
      }>(
        fetchImpl,
        url,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'X-Subscription-Token': apiKey,
          },
        },
        config.name,
        signal
      );

      return {
        items: (data.web?.results ?? []).map((r) => ({
          title: r.title ?? r.url ?? '',
          url: r.url ?? '',
          text: r.description ?? '',
          publishedDate: asNonEmptyString(r.age),
        })),
        retrievedAt,
      };
    }

    case 'serper': {
      const query = requireQuery(args);
      const apiKey = requireApiKey(config, credentials);
      const data = await fetchJsonWithTimeout<{
        answerBox?: { answer?: string; snippet?: string };
        knowledgeGraph?: { description?: string };
        organic?: Array<{ title?: string; link?: string; snippet?: string; date?: string }>;
      }>(
        fetchImpl,
        'https://google.serper.dev/search',
        {
          method: 'POST',
          headers: {
            'X-API-KEY': apiKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ q: query, num: clampInt(resultSize, 1, 20) }),
        },
        config.name,
        signal
      );

      const answer =
        asNonEmptyString(data.answerBox?.answer) ??
        asNonEmptyString(data.answerBox?.snippet) ??
        asNonEmptyString(data.knowledgeGraph?.description);

      return {
        answer,
        items: (data.organic ?? []).map((r) => ({
          title: r.title ?? r.link ?? '',
          url: r.link ?? '',
          text: r.snippet ?? '',
          publishedDate: asNonEmptyString(r.date),
        })),
        retrievedAt,
      };
    }

    case 'firecrawl': {
      const query = requireQuery(args);
      const apiKey = requireApiKey(config, credentials);
      const sources = asStringList(args.sources);
      const categories = asStringList(args.categories);

      const body: Record<string, unknown> = {
        query,
        limit: clampInt(resultSize, 1, 20),
      };
      if (sources.length > 0) body.sources = sources;
      if (categories.length > 0) body.categories = categories;

      const data = await fetchJsonWithTimeout<{
        data?: {
          web?: Array<{ title?: string; url?: string; description?: string }>;
          news?: Array<{ title?: string; url?: string; snippet?: string; date?: string }>;
        };
      }>(
        fetchImpl,
        'https://api.firecrawl.dev/v2/search',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
        config.name,
        signal
      );

      const items: SearchResultItem[] = [];
      for (const item of data.data?.web ?? []) {
        items.push({
          title: item.title ?? item.url ?? '',
          url: item.url ?? '',
          text: item.description ?? '',
        });
      }
      for (const item of data.data?.news ?? []) {
        items.push({
          title: item.title ?? item.url ?? '',
          url: item.url ?? '',
          text: item.snippet ?? '',
          publishedDate: asNonEmptyString(item.date),
        });
      }

      return { items, retrievedAt };
    }

    case 'jina': {
      const query = requireQuery(args);
      const apiKey = requireApiKey(config, credentials);
      const searchUrl = asNonEmptyString(config.options.searchUrl) ?? DEFAULT_JINA_SEARCH_URL;
      const data = await fetchJsonWithTimeout<{
        data?: Array<{ title?: string; url?: string; description?: string; content?: string }>;
      }>(
        fetchImpl,
        searchUrl,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ q: query }),
        },
        config.name,
        signal
      );

      return {
        items: (data.data ?? []).slice(0, resultSize).map((item) => ({
          title: item.title ?? item.url ?? '',
          url: item.url ?? '',
          text: item.description || item.content || '',
        })),
        retrievedAt,
      };
    }

    case 'perplexity': {
      const query = requireQuery(args);
      const apiKey = requireApiKey(config, credentials);
      const body: Record<string, unknown> = {
        query,
        max_results: clampInt(resultSize, 1, 20),
      };
      if (config.options.maxTokens && config.options.maxTokens > 0) {
        body.max_tokens = config.options.maxTokens;
      }
      if (config.options.maxTokensPerPage && config.options.maxTokensPerPage > 0) {
        body.max_tokens_per_page = config.options.maxTokensPerPage;
      }

      const data = await fetchJsonWithTimeout<{
        answer?: string;
        results?: Array<{ title?: string; url?: string; snippet?: string; text?: string; date?: string }>;
      }>(
        fetchImpl,
        'https://api.perplexity.ai/search',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
        config.name,
        signal
      );

      return {
        answer: asNonEmptyString(data.answer),
        items: (data.results ?? [])
          .filter((r) => Boolean(r.title?.trim() && r.url?.trim()))
          .slice(0, resultSize)
          .map((r) => ({
            title: r.title!,
            url: r.url!,
            text: r.snippet ?? r.text ?? '',
            publishedDate: asNonEmptyString(r.date),
          })),
        retrievedAt,
      };
    }

    case 'bocha': {
      const query = requireQuery(args);
      const apiKey = requireApiKey(config, credentials);
      const data = await fetchJsonWithTimeout<{
        code?: number;
        msg?: string;
        data?: {
          webPages?: {
            value?: Array<{
              name?: string;
              url?: string;
              snippet?: string;
              summary?: string;
              dateLastCrawled?: string;
            }>;
          };
        };
      }>(
        fetchImpl,
        'https://api.bochaai.com/v1/web-search',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            query,
            summary: config.options.summary ?? true,
            count: clampInt(resultSize, 1, 20),
          }),
        },
        config.name,
        signal
      );

      if (data.code !== undefined && data.code !== 200) {
        throw new Error(`博查 API 错误: ${data.msg ?? `code ${data.code}`}`);
      }

      return {
        items: (data.data?.webPages?.value ?? []).map((item) => ({
          title: item.name ?? item.url ?? '',
          url: item.url ?? '',
          text: asNonEmptyString(item.summary) ?? item.snippet ?? '',
          publishedDate: asNonEmptyString(item.dateLastCrawled),
        })),
        retrievedAt,
      };
    }

    case 'zhipu': {
      const query = requireQuery(args);
      const apiKey = requireApiKey(config, credentials);
      const data = await fetchJsonWithTimeout<{
        search_result?: Array<{
          title?: string;
          link?: string;
          content?: string;
          publish_date?: string;
        }>;
      }>(
        fetchImpl,
        'https://open.bigmodel.cn/api/paas/v4/web_search',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            search_query: query,
            search_engine: 'search_std',
            count: clampInt(resultSize, 1, 20),
          }),
        },
        config.name,
        signal
      );

      return {
        items: (data.search_result ?? []).map((item) => ({
          title: item.title ?? item.link ?? '',
          url: item.link ?? '',
          text: item.content ?? '',
          publishedDate: asNonEmptyString(item.publish_date),
        })),
        retrievedAt,
      };
    }

    case 'deepseek': {
      const query = requireQuery(args);
      const apiKey = requireApiKey(config, credentials);
      const data = await fetchJsonWithTimeout<{
        results?: Array<{
          title?: string;
          url?: string;
          snippet?: string;
          summary?: string;
          date?: string;
        }>;
      }>(
        fetchImpl,
        'https://api.deepseek.com/v1/tools/search',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            query,
            count: clampInt(resultSize, 1, 50),
          }),
        },
        config.name,
        signal
      );

      return {
        items: (data.results ?? []).map((r) => ({
          title: r.title ?? r.url ?? '',
          url: r.url ?? '',
          text: asNonEmptyString(r.summary) ?? r.snippet ?? '',
          publishedDate: asNonEmptyString(r.date),
        })),
        retrievedAt,
      };
    }

    case 'kimi': {
      const query = requireQuery(args);
      const apiKey = requireApiKey(config, credentials);
      const baseUrl = (asNonEmptyString(config.options.baseUrl) ?? DEFAULT_KIMI_SEARCH_BASE_URL).replace(
        /\/+$/,
        ''
      );
      const sites = asStringList(args.sites).slice(0, 5);
      const startDate = asNonEmptyString(args.start_date);
      const endDate = asNonEmptyString(args.end_date);

      const body: Record<string, unknown> = {
        text_query: query,
        limit: clampInt(resultSize, 1, 20),
      };
      if (sites.length > 0) body.sites = sites;
      if (startDate || endDate) {
        body.time_window = {
          ...(startDate ? { start: startDate } : {}),
          ...(endDate ? { end: endDate } : {}),
        };
      }

      const data = await fetchJsonWithTimeout<{
        search_results?: Array<{
          title?: string;
          url?: string;
          snippet?: string;
          date?: string;
          chunks?: Array<{ text?: string; score?: number }>;
        }>;
      }>(
        fetchImpl,
        `${baseUrl}/tools/search_pro`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
        config.name,
        signal
      );

      return {
        items: (data.search_results ?? []).map((r) => {
          const chunks = [...(r.chunks ?? [])]
            .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
            .map((c) => c.text?.trim() ?? '')
            .filter(Boolean);
          const snippet = r.snippet?.trim() ?? '';
          const useChunkAsText = !snippet && chunks.length > 0;
          const highlights = useChunkAsText ? chunks.slice(1) : chunks;
          return {
            title: r.title ?? r.url ?? '',
            url: r.url ?? '',
            text: useChunkAsText ? chunks[0]! : snippet,
            publishedDate: asNonEmptyString(r.date),
            highlights: highlights.length > 0 ? highlights : undefined,
          };
        }),
        retrievedAt,
      };
    }

    case 'doubao': {
      const query = requireQuery(args);
      const apiKey = requireApiKey(config, credentials);
      const mode: DoubaoSearchMode = config.options.mode === 'global' ? 'global' : 'custom';
      const endpoint = mode === 'global' ? 'global_search' : 'web_search';
      const body =
        mode === 'global'
          ? {
              Query: query,
              DocCount: clampInt(resultSize, 1, 20),
              MaxSnippetLength: 300,
              MaxImageCountPerDoc: 1,
            }
          : {
              Query: query,
              SearchType: 'web',
              Count: clampInt(resultSize, 1, 50),
              QueryControl: { QueryRewrite: false },
            };

      const data = await fetchJsonWithTimeout<{
        ResponseMetadata?: { Error?: { Code?: string; Message?: string } };
        Result?: {
          ErrorCode?: number;
          ErrorMsg?: string;
          Documents?: Array<{
            Url?: string;
            Title?: string;
            Snippet?: Array<{ Text?: string; Image?: { ImageUrl?: string } }>;
          }>;
          WebResults?: Array<{
            Title?: string;
            Url?: string;
            Snippet?: string;
            Summary?: string;
          }>;
        };
      }>(
        fetchImpl,
        `https://open.feedcoopapi.com/search_api/${endpoint}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
        config.name,
        signal
      );

      if (data.ResponseMetadata?.Error) {
        throw new Error(
          data.ResponseMetadata.Error.Message ??
            data.ResponseMetadata.Error.Code ??
            '豆包搜索 API 返回错误'
        );
      }
      if (!data.Result) {
        throw new Error('豆包搜索响应缺少 Result 字段');
      }

      if (mode === 'global') {
        if (data.Result.ErrorCode && data.Result.ErrorCode !== 0) {
          throw new Error(data.Result.ErrorMsg ?? `豆包搜索 API 错误 #${data.Result.ErrorCode}`);
        }
        const docs = data.Result.Documents ?? [];
        const imageSet = new Set<string>();
        const items: SearchResultItem[] = docs.map((doc) => {
          const texts: string[] = [];
          for (const s of doc.Snippet ?? []) {
            if (s.Text?.trim()) texts.push(s.Text.trim());
            if (s.Image?.ImageUrl?.trim()) imageSet.add(s.Image.ImageUrl.trim());
          }
          return {
            title: doc.Title ?? doc.Url ?? '',
            url: doc.Url ?? '',
            text: texts.join('\n'),
          };
        });
        return {
          items,
          images: imageSet.size > 0 ? Array.from(imageSet) : undefined,
          retrievedAt,
        };
      }

      return {
        items: (data.Result.WebResults ?? []).map((item) => ({
          title: item.Title ?? item.Url ?? '',
          url: item.Url ?? '',
          text: asNonEmptyString(item.Summary) ?? item.Snippet ?? '',
        })),
        retrievedAt,
      };
    }

    case 'metaso': {
      const query = requireQuery(args);
      const apiKey = requireApiKey(config, credentials);
      const data = await fetchJsonWithTimeout<{
        webpages?: Array<{
          title?: string;
          link?: string;
          snippet?: string;
          summary?: string;
          date?: string;
        }>;
      }>(
        fetchImpl,
        'https://metaso.cn/api/v1/search',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            q: query,
            scope: 'webpage',
            size: clampInt(resultSize, 1, 20),
            includeSummary: false,
          }),
        },
        config.name,
        signal
      );

      return {
        items: (data.webpages ?? []).map((item) => ({
          title: item.title ?? item.link ?? '',
          url: item.link ?? '',
          text: item.snippet ?? item.summary ?? '',
          publishedDate: asNonEmptyString(item.date),
        })),
        retrievedAt,
      };
    }

    case 'searxng': {
      const query = requireQuery(args);
      const rawBase = asNonEmptyString(config.options.url);
      if (!rawBase) {
        throw new Error('请先配置 SearXNG 实例地址（URL）');
      }
      const url = new URL(`${rawBase.replace(/\/+$/, '')}/search`);
      url.searchParams.set('q', query);
      url.searchParams.set('format', 'json');
      if (asNonEmptyString(config.options.engines)) {
        url.searchParams.set('engines', config.options.engines!.trim());
      }
      if (asNonEmptyString(config.options.language)) {
        url.searchParams.set('language', config.options.language!.trim());
      }

      const headers: Record<string, string> = { Accept: 'application/json' };
      const username = asNonEmptyString(config.options.username);
      const password = asNonEmptyString(credentials.password);
      if (username && password) {
        headers.Authorization = `Basic ${encodeBasicAuth(username, password)}`;
      }

      const data = await fetchJsonWithTimeout<{
        results?: Array<{ url?: string; title?: string; content?: string; publishedDate?: string }>;
      }>(fetchImpl, url.toString(), { method: 'GET', headers }, config.name, signal);

      return {
        items: (data.results ?? []).slice(0, resultSize).map((item) => ({
          title: item.title ?? item.url ?? '',
          url: item.url ?? '',
          text: item.content ?? '',
          publishedDate: asNonEmptyString(item.publishedDate),
        })),
        retrievedAt,
      };
    }

    case 'linkup': {
      const query = requireQuery(args);
      const apiKey = requireApiKey(config, credentials);
      const data = await fetchJsonWithTimeout<{
        answer?: string;
        sources?: Array<{ name?: string; url?: string; snippet?: string }>;
      }>(
        fetchImpl,
        'https://api.linkup.so/v1/search',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            q: query,
            depth: asNonEmptyString(config.options.depth) ?? 'standard',
            outputType: 'sourcedAnswer',
            includeImages: 'false',
          }),
        },
        config.name,
        signal
      );

      return {
        answer: asNonEmptyString(data.answer),
        items: (data.sources ?? []).slice(0, resultSize).map((s) => ({
          title: s.name ?? s.url ?? '',
          url: s.url ?? '',
          text: s.snippet ?? '',
        })),
        retrievedAt,
      };
    }

    case 'ollama': {
      const query = requireQuery(args);
      const apiKey = requireApiKey(config, credentials);
      const data = await fetchJsonWithTimeout<{
        results?: Array<{ title?: string; url?: string; content?: string }>;
      }>(
        fetchImpl,
        'https://ollama.com/api/web_search',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            query,
            max_results: clampInt(resultSize, 5, 10),
          }),
        },
        config.name,
        signal
      );

      return {
        items: (data.results ?? []).map((r) => ({
          title: r.title ?? r.url ?? '',
          url: r.url ?? '',
          text: r.content ?? '',
        })),
        retrievedAt,
      };
    }

    case 'grok': {
      const query = requireQuery(args);
      const apiKey = requireApiKey(config, credentials);
      const endpoint = asNonEmptyString(config.options.customUrl) ?? DEFAULT_GROK_SEARCH_URL;
      const model = asNonEmptyString(config.options.model) ?? DEFAULT_GROK_SEARCH_MODEL;
      const systemPrompt =
        asNonEmptyString(config.options.systemPrompt) ?? DEFAULT_GROK_SYSTEM_PROMPT;

      const data = await fetchJsonWithTimeout<{
        output?: Array<{
          type?: string;
          role?: string;
          content?: Array<{
            type?: string;
            text?: string;
            annotations?: Array<{ type?: string; url?: string; title?: string }>;
          }>;
        }>;
      }>(
        fetchImpl,
        endpoint,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            input: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: query },
            ],
            tools: [{ type: 'web_search' }, { type: 'x_search' }],
            store: false,
          }),
        },
        config.name,
        signal
      );

      const messageOutput = (data.output ?? []).find(
        (item) => item.type === 'message' && item.role === 'assistant'
      );
      const textContent = messageOutput?.content?.find((c) => c.type === 'output_text');
      const seenUrls = new Set<string>();
      const items: SearchResultItem[] = [];
      for (const ann of textContent?.annotations ?? []) {
        if (ann.type === 'url_citation' && ann.url?.trim() && !seenUrls.has(ann.url.trim())) {
          seenUrls.add(ann.url.trim());
          items.push({
            title: asNonEmptyString(ann.title) ?? ann.url.trim(),
            url: ann.url.trim(),
            text: '',
          });
          if (items.length >= resultSize) break;
        }
      }

      return {
        answer: asNonEmptyString(textContent?.text),
        items,
        retrievedAt,
      };
    }

    case 'tinyfish': {
      const query = requireQuery(args);
      const apiKey = requireApiKey(config, credentials);
      const purpose = asNonEmptyString(args.purpose);
      const url = new URL('https://api.search.tinyfish.ai');
      url.searchParams.set('query', query);
      if (purpose) url.searchParams.set('purpose', purpose);

      const data = await fetchJsonWithTimeout<{
        results?: Array<{ title?: string; url?: string; snippet?: string }>;
      }>(
        fetchImpl,
        url.toString(),
        {
          method: 'GET',
          headers: {
            'X-API-Key': apiKey,
          },
        },
        config.name,
        signal
      );

      return {
        items: (data.results ?? []).slice(0, resultSize).map((r) => ({
          title: r.title ?? r.url ?? '',
          url: r.url ?? '',
          text: r.snippet ?? '',
        })),
        retrievedAt,
      };
    }
  }
}

/**
 * Executes page scraping for providers that support `scrape_web`.
 */
export async function executeWebScrape(params: ExecuteWebSearchParams): Promise<ScrapedResult> {
  const { config, credentials, args, signal } = params;
  const fetchImpl = params.fetchImpl ?? fetch;
  const targetUrl = requireUrl(args);
  const retrievedAt = new Date().toISOString();

  switch (config.type) {
    case 'tavily': {
      const apiKey = requireApiKey(config, credentials);
      const data = await fetchJsonWithTimeout<{
        results?: Array<{ url?: string; raw_content?: string }>;
      }>(
        fetchImpl,
        'https://api.tavily.com/extract',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ urls: [targetUrl] }),
        },
        config.name,
        signal
      );
      return {
        urls: (data.results ?? []).map((r) => ({
          url: r.url ?? targetUrl,
          content: r.raw_content ?? '',
        })),
        retrievedAt,
      };
    }

    case 'exa': {
      const apiKey = requireApiKey(config, credentials);
      const rawMaxAge = asOptionalInt(args.maxAgeHours);
      const body: Record<string, unknown> = {
        urls: [targetUrl],
        text: { maxCharacters: EXA_MAX_EVIDENCE_TEXT_CHARS },
      };
      if (rawMaxAge !== undefined && rawMaxAge >= -1 && rawMaxAge <= 720) {
        body.maxAgeHours = rawMaxAge;
      }

      const data = await fetchJsonWithTimeout<{
        results?: Array<{ url?: string; title?: string; text?: string; publishedDate?: string }>;
      }>(
        fetchImpl,
        'https://api.exa.ai/contents',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
        config.name,
        signal
      );
      return {
        urls: (data.results ?? []).map((r) => ({
          url: r.url ?? targetUrl,
          content: r.text ?? '',
          metadata: {
            title: asNonEmptyString(r.title),
            publishedDate: asNonEmptyString(r.publishedDate),
          },
        })),
        retrievedAt,
      };
    }

    case 'firecrawl': {
      const apiKey = requireApiKey(config, credentials);
      const onlyMainContent = args.onlyMainContent !== false;
      const data = await fetchJsonWithTimeout<{
        success?: boolean;
        data?: { markdown?: string; metadata?: { title?: string; description?: string } };
      }>(
        fetchImpl,
        'https://api.firecrawl.dev/v2/scrape',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            url: targetUrl,
            onlyMainContent,
            maxAge: 172_800_000,
            parsers: [],
            formats: ['markdown'],
          }),
        },
        config.name,
        signal
      );
      if (data.success === false) {
        throw new Error('Firecrawl 网页抓取返回失败状态');
      }
      return {
        urls: [
          {
            url: targetUrl,
            content: data.data?.markdown ?? '',
            metadata: data.data?.metadata
              ? {
                  title: asNonEmptyString(data.data.metadata.title),
                  description: asNonEmptyString(data.data.metadata.description),
                }
              : undefined,
          },
        ],
        retrievedAt,
      };
    }

    case 'jina': {
      const apiKey = requireApiKey(config, credentials);
      const scrapeUrl = asNonEmptyString(config.options.scrapeUrl) ?? DEFAULT_JINA_SCRAPE_URL;
      const data = await fetchJsonWithTimeout<{
        data?: {
          url?: string;
          title?: string;
          description?: string;
          content?: string;
          publishedTime?: string;
        };
      }>(
        fetchImpl,
        scrapeUrl,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'X-Return-Format': 'markdown',
          },
          body: JSON.stringify({ url: targetUrl }),
        },
        config.name,
        signal
      );
      return {
        urls: [
          {
            url: data.data?.url ?? targetUrl,
            content: data.data?.content ?? '',
            metadata: {
              title: asNonEmptyString(data.data?.title),
              description: asNonEmptyString(data.data?.description),
              publishedDate: asNonEmptyString(data.data?.publishedTime),
            },
          },
        ],
        retrievedAt,
      };
    }

    case 'deepseek': {
      const apiKey = requireApiKey(config, credentials);
      const data = await fetchJsonWithTimeout<{
        title?: string;
        content?: string;
      }>(
        fetchImpl,
        'https://api.deepseek.com/v1/tools/fetch',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ url: targetUrl }),
        },
        config.name,
        signal
      );
      return {
        urls: [
          {
            url: targetUrl,
            content: data.content ?? '',
            metadata: asNonEmptyString(data.title) ? { title: data.title!.trim() } : undefined,
          },
        ],
        retrievedAt,
      };
    }

    case 'kimi': {
      const apiKey = requireApiKey(config, credentials);
      const baseUrl = (asNonEmptyString(config.options.baseUrl) ?? DEFAULT_KIMI_SEARCH_BASE_URL).replace(
        /\/+$/,
        ''
      );
      const data = await fetchJsonWithTimeout<{
        url?: string;
        markdown?: string;
        title?: string;
      }>(
        fetchImpl,
        `${baseUrl}/tools/fetch`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ url: targetUrl }),
        },
        config.name,
        signal
      );
      return {
        urls: [
          {
            url: asNonEmptyString(data.url) ?? targetUrl,
            content: data.markdown ?? '',
            metadata: asNonEmptyString(data.title) ? { title: data.title!.trim() } : undefined,
          },
        ],
        retrievedAt,
      };
    }

    case 'linkup': {
      const apiKey = requireApiKey(config, credentials);
      const data = await fetchJsonWithTimeout<{ markdown?: string }>(
        fetchImpl,
        'https://api.linkup.so/v1/fetch',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            url: targetUrl,
            includeRawHtml: false,
            renderJs: false,
            extractImages: false,
          }),
        },
        config.name,
        signal
      );
      return {
        urls: [{ url: targetUrl, content: data.markdown ?? '' }],
        retrievedAt,
      };
    }

    case 'ollama': {
      const apiKey = requireApiKey(config, credentials);
      const data = await fetchJsonWithTimeout<{ title?: string; content?: string }>(
        fetchImpl,
        'https://ollama.com/api/web_fetch',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ url: targetUrl }),
        },
        config.name,
        signal
      );
      return {
        urls: [
          {
            url: targetUrl,
            content: data.content ?? '',
            metadata: asNonEmptyString(data.title) ? { title: data.title!.trim() } : undefined,
          },
        ],
        retrievedAt,
      };
    }

    case 'tinyfish': {
      const apiKey = requireApiKey(config, credentials);
      const data = await fetchJsonWithTimeout<{
        results?: Array<{
          url?: string;
          title?: string;
          description?: string;
          language?: string;
          text?: string;
        }>;
      }>(
        fetchImpl,
        'https://api.fetch.tinyfish.ai',
        {
          method: 'POST',
          headers: {
            'X-API-Key': apiKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ urls: [targetUrl], format: 'markdown' }),
        },
        config.name,
        signal
      );
      return {
        urls: (data.results ?? []).map((r) => ({
          url: r.url ?? targetUrl,
          content: r.text ?? '',
          metadata: {
            title: asNonEmptyString(r.title),
            description: asNonEmptyString(r.description),
            language: asNonEmptyString(r.language),
          },
        })),
        retrievedAt,
      };
    }

    default:
      throw new Error(`${SEARCH_PROVIDER_META[config.type]?.name ?? config.name} 暂不支持网页抓取（scrape_web）`);
  }
}

/**
 * Runs a connectivity & search smoke test for the Settings UI.
 */
export async function testSearchProvider(params: {
  config: SearchProviderConfig;
  credentials: SearchProviderCredentials;
  commonOptions: SearchCommonOptions;
  query?: string;
  signal?: AbortSignal;
  fetchImpl?: SearchFetchImpl;
}): Promise<SearchTestResult> {
  const start = Date.now();
  const query = params.query?.trim() || 'Quiet Agent TypeScript';
  try {
    const result = await executeWebSearch({
      config: params.config,
      credentials: params.credentials,
      commonOptions: {
        ...params.commonOptions,
        resultSize: Math.min(params.commonOptions.resultSize || 5, 5),
      },
      args: { query },
      signal: params.signal,
      fetchImpl: params.fetchImpl,
    });
    const latencyMs = Date.now() - start;
    const count = result.items.length;
    return {
      ok: true,
      latencyMs,
      message:
        count > 0
          ? `连接正常 · 返回 ${count} 条结果（${latencyMs}ms）`
          : result.answer
            ? `连接正常 · 返回综合回答（${latencyMs}ms）`
            : `连接正常 · 暂无匹配结果（${latencyMs}ms）`,
      result,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Serializes a `SearchResult` into a structured, context-safe valid JSON payload for the LLM and UI.
 * Caps individual item text fields rather than slicing mid-JSON so consumers can always `JSON.parse()`.
 */
export function formatSearchResultForModel(result: SearchResult): string {
  const itemCount = Math.max(1, result.items.length);
  const perItemTextBudget = Math.max(400, Math.floor((MAX_SEARCH_OUTPUT_CHARS - 3_000) / itemCount));
  const capText = (text: string, limit: number) =>
    text.length > limit ? `${text.slice(0, limit)}…` : text;

  const payload = {
    retrievedAt: result.retrievedAt ?? new Date().toISOString(),
    ...(result.answer ? { answer: capText(result.answer, 4_000) } : {}),
    items: result.items.map((item, idx) => ({
      index: idx + 1,
      title: item.title,
      url: item.url,
      ...(item.publishedDate ? { publishedDate: item.publishedDate } : {}),
      ...(item.highlights && item.highlights.length > 0
        ? { highlights: item.highlights.slice(0, 4).map((h) => capText(h, 400)) }
        : {}),
      text: capText(item.text, perItemTextBudget),
    })),
    ...(result.images && result.images.length > 0 ? { images: result.images.slice(0, 6) } : {}),
  };

  return JSON.stringify(payload, null, 2);
}

/**
 * Serializes a `ScrapedResult` into a structured, context-safe valid JSON payload for the LLM and UI.
 */
export function formatScrapedResultForModel(result: ScrapedResult): string {
  const urlCount = Math.max(1, result.urls.length);
  const perUrlBudget = Math.max(1_000, Math.floor((MAX_SCRAPE_OUTPUT_CHARS - 1_500) / urlCount));
  const capContent = (text: string) =>
    text.length > perUrlBudget
      ? `${text.slice(0, perUrlBudget)}\n\n...[truncated ${text.length - perUrlBudget} chars]`
      : text;

  const payload = {
    retrievedAt: result.retrievedAt ?? new Date().toISOString(),
    urls: result.urls.map((u) => ({
      url: u.url,
      ...(u.metadata ? { metadata: u.metadata } : {}),
      content: capContent(u.content),
    })),
  };

  return JSON.stringify(payload, null, 2);
}
