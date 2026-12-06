import { describe, expect, it } from 'vitest';
import { LocalWorkspaceToolExecutor } from '../tools/executor.js';
import {
  buildWebSearchTools,
  executeWebScrape,
  executeWebSearch,
  formatScrapedResultForModel,
  formatSearchResultForModel,
  testSearchProvider,
  type SearchFetchImpl,
} from './providers.js';
import {
  DEFAULT_BUILTIN_SEARCH_PROVIDERS,
  DEFAULT_SEARCH_COMMON_OPTIONS,
  isSearchProviderReady,
  SEARCH_PROVIDER_META,
  SEARCH_PROVIDER_ORDER,
  type SearchProviderConfig,
  type SearchProviderType,
} from './types.js';

function makeConfig(
  type: SearchProviderType,
  overrides: Partial<SearchProviderConfig> = {}
): SearchProviderConfig {
  const base = DEFAULT_BUILTIN_SEARCH_PROVIDERS.find((p) => p.type === type)!;
  return {
    ...base,
    hasStoredSecret: true,
    ...overrides,
    options: {
      ...base.options,
      ...(overrides.options ?? {}),
    },
  };
}

function mockFetchJson(
  payload: unknown,
  onCall?: (url: string, init?: RequestInit) => void,
  status = 200
): SearchFetchImpl {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    onCall?.(url, init);
    return new Response(typeof payload === 'string' ? payload : JSON.stringify(payload), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as SearchFetchImpl;
}

describe('web search providers (Rikkahub catalog)', () => {
  it('exposes all 18 REST search providers with consistent metadata', () => {
    expect(SEARCH_PROVIDER_ORDER).toHaveLength(18);
    expect(DEFAULT_BUILTIN_SEARCH_PROVIDERS).toHaveLength(18);
    for (const type of SEARCH_PROVIDER_ORDER) {
      expect(SEARCH_PROVIDER_META[type]).toBeDefined();
    }
  });

  it('computes provider readiness accurately for API-key providers and SearXNG', () => {
    const tavilyUnconfigured = makeConfig('tavily', { hasStoredSecret: false });
    expect(isSearchProviderReady(tavilyUnconfigured)).toBe(false);
    expect(isSearchProviderReady(makeConfig('tavily', { hasStoredSecret: true }))).toBe(true);

    const searxEmpty = makeConfig('searxng', { options: { url: '' } });
    expect(isSearchProviderReady(searxEmpty)).toBe(false);
    const searxReady = makeConfig('searxng', { options: { url: 'https://searx.local' } });
    expect(isSearchProviderReady(searxReady)).toBe(true);
  });

  it('mounts search_web + scrape_web only when provider supports scrape and enableScrape is true', () => {
    const tavilyTools = buildWebSearchTools(makeConfig('tavily'), { resultSize: 8, enableScrape: true });
    expect(tavilyTools.map((t) => t.name)).toEqual(['search_web', 'scrape_web']);
    expect(tavilyTools[0]?.defaultRisk).toBe('read');

    const tavilyNoScrape = buildWebSearchTools(makeConfig('tavily'), { resultSize: 8, enableScrape: false });
    expect(tavilyNoScrape.map((t) => t.name)).toEqual(['search_web']);

    const braveTools = buildWebSearchTools(makeConfig('brave'), { resultSize: 8, enableScrape: true });
    expect(braveTools.map((t) => t.name)).toEqual(['search_web']);
  });

  it('Tavily search and extract match Rikkahub contract', async () => {
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};
    let capturedAuth = '';
    const fetchImpl = mockFetchJson(
      {
        answer: 'TypeScript 5.8 adds checked returns.',
        images: ['https://example.com/ts.png'],
        results: [{ title: 'TS 5.8', url: 'https://typescriptlang.org', content: 'Release notes' }],
      },
      (url, init) => {
        capturedUrl = url;
        capturedAuth = String((init?.headers as Record<string, string>)?.Authorization ?? '');
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      }
    );

    const res = await executeWebSearch({
      config: makeConfig('tavily', { options: { depth: 'advanced', includeAnswer: true } }),
      credentials: { apiKey: 'tvly-key-1,tvly-key-2' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { query: 'TypeScript 5.8', topic: 'news' },
      fetchImpl,
    });

    expect(capturedUrl).toBe('https://api.tavily.com/search');
    expect(capturedAuth).toBe('Bearer tvly-key-1');
    expect(capturedBody.topic).toBe('news');
    expect(capturedBody.include_answer).toBe('advanced');
    expect(res.answer).toBe('TypeScript 5.8 adds checked returns.');
    expect(res.items[0]?.url).toBe('https://typescriptlang.org');
    expect(res.images).toEqual(['https://example.com/ts.png']);

    const scrapeRes = await executeWebScrape({
      config: makeConfig('tavily'),
      credentials: { apiKey: 'tvly-key-1' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { url: 'https://typescriptlang.org' },
      fetchImpl: mockFetchJson({
        results: [{ url: 'https://typescriptlang.org', raw_content: '# Release notes' }],
      }),
    });
    expect(scrapeRes.urls[0]?.content).toBe('# Release notes');
  });

  it('Exa search sends evidence filters and maps highlights + contents scrape', async () => {
    let capturedBody: Record<string, unknown> = {};
    const res = await executeWebSearch({
      config: makeConfig('exa'),
      credentials: { apiKey: 'exa-key' },
      commonOptions: { resultSize: 5, enableScrape: true },
      args: {
        query: 'rust async',
        type: 'deep',
        includeDomains: ['rust-lang.org'],
        startPublishedDate: '2026-01-01',
        maxAgeHours: 24,
      },
      fetchImpl: mockFetchJson(
        {
          output: { content: 'Rust async summary' },
          results: [
            {
              title: 'Async Book',
              url: 'https://rust-lang.org/async',
              text: 'Detailed text',
              publishedDate: '2026-02-01',
              highlights: ['async fn'],
              image: 'https://rust-lang.org/logo.png',
            },
          ],
        },
        (_url, init) => {
          capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        }
      ),
    });

    expect(capturedBody.type).toBe('deep');
    expect(capturedBody.includeDomains).toEqual(['rust-lang.org']);
    expect((capturedBody.contents as Record<string, unknown>)?.maxAgeHours).toBe(24);
    expect(res.answer).toBe('Rust async summary');
    expect(res.items[0]?.highlights).toEqual(['async fn']);
    expect(res.items[0]?.publishedDate).toBe('2026-02-01');

    const scraped = await executeWebScrape({
      config: makeConfig('exa'),
      credentials: { apiKey: 'exa-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { url: 'https://rust-lang.org/async', maxAgeHours: 12 },
      fetchImpl: mockFetchJson({
        results: [{ url: 'https://rust-lang.org/async', title: 'Async Book', text: 'Full body' }],
      }),
    });
    expect(scraped.urls[0]?.metadata?.title).toBe('Async Book');
  });

  it('supports Brave, Serper, Perplexity, Bocha, Zhipu, Metaso', async () => {
    const brave = await executeWebSearch({
      config: makeConfig('brave'),
      credentials: { apiKey: 'brave-tok' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { query: 'vitest' },
      fetchImpl: mockFetchJson({
        web: { results: [{ title: 'Vitest', url: 'https://vitest.dev', description: 'Fast test runner' }] },
      }),
    });
    expect(brave.items[0]?.text).toBe('Fast test runner');

    const serper = await executeWebSearch({
      config: makeConfig('serper'),
      credentials: { apiKey: 'serper-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { query: 'capital of france' },
      fetchImpl: mockFetchJson({
        answerBox: { answer: 'Paris' },
        organic: [{ title: 'Paris', link: 'https://en.wikipedia.org/wiki/Paris', snippet: 'Capital city' }],
      }),
    });
    expect(serper.answer).toBe('Paris');
    expect(serper.items[0]?.url).toBe('https://en.wikipedia.org/wiki/Paris');

    const perplexity = await executeWebSearch({
      config: makeConfig('perplexity', { options: { maxTokens: 4000, maxTokensPerPage: 1000 } }),
      credentials: { apiKey: 'pplx-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { query: 'electron 36' },
      fetchImpl: mockFetchJson({
        answer: 'Electron 36 ships Chromium 136.',
        results: [{ title: 'Electron', url: 'https://electronjs.org', snippet: 'Release blog' }],
      }),
    });
    expect(perplexity.answer).toBe('Electron 36 ships Chromium 136.');

    const bocha = await executeWebSearch({
      config: makeConfig('bocha', { options: { summary: true } }),
      credentials: { apiKey: 'bocha-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { query: '桌面端框架' },
      fetchImpl: mockFetchJson({
        code: 200,
        data: {
          webPages: {
            value: [{ name: 'Electron', url: 'https://electronjs.org', snippet: 'short', summary: 'long summary' }],
          },
        },
      }),
    });
    expect(bocha.items[0]?.text).toBe('long summary');

    const zhipu = await executeWebSearch({
      config: makeConfig('zhipu'),
      credentials: { apiKey: 'zhipu-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { query: 'GLM' },
      fetchImpl: mockFetchJson({
        search_result: [{ title: 'BigModel', link: 'https://bigmodel.cn', content: '智谱开放平台' }],
      }),
    });
    expect(zhipu.items[0]?.title).toBe('BigModel');

    const metaso = await executeWebSearch({
      config: makeConfig('metaso'),
      credentials: { apiKey: 'metaso-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { query: '秘塔' },
      fetchImpl: mockFetchJson({
        webpages: [{ title: 'Metaso', link: 'https://metaso.cn', snippet: '无广告搜索', date: '2026-01-10' }],
      }),
    });
    expect(metaso.items[0]?.publishedDate).toBe('2026-01-10');
  });

  it('supports Firecrawl, Jina, DeepSeek, Kimi, LinkUp, Ollama, Tinyfish search & scrape', async () => {
    const firecrawl = await executeWebSearch({
      config: makeConfig('firecrawl'),
      credentials: { apiKey: 'fc-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { query: 'firecrawl', sources: ['web', 'news'], categories: ['github'] },
      fetchImpl: mockFetchJson({
        data: {
          web: [{ title: 'FC', url: 'https://firecrawl.dev', description: 'Crawler' }],
          news: [{ title: 'FC v2', url: 'https://firecrawl.dev/news', snippet: 'v2 launch', date: '2026-03-01' }],
        },
      }),
    });
    expect(firecrawl.items).toHaveLength(2);
    const fcScrape = await executeWebScrape({
      config: makeConfig('firecrawl'),
      credentials: { apiKey: 'fc-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { url: 'https://firecrawl.dev' },
      fetchImpl: mockFetchJson({ success: true, data: { markdown: '# Firecrawl' } }),
    });
    expect(fcScrape.urls[0]?.content).toBe('# Firecrawl');

    const jina = await executeWebSearch({
      config: makeConfig('jina'),
      credentials: { apiKey: 'jina-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { query: 'jina reader' },
      fetchImpl: mockFetchJson({
        data: [{ title: 'Jina', url: 'https://jina.ai', description: 'Reader API' }],
      }),
    });
    expect(jina.items[0]?.title).toBe('Jina');
    const jinaScrape = await executeWebScrape({
      config: makeConfig('jina'),
      credentials: { apiKey: 'jina-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { url: 'https://jina.ai' },
      fetchImpl: mockFetchJson({
        data: { url: 'https://jina.ai', title: 'Jina', content: 'Markdown content' },
      }),
    });
    expect(jinaScrape.urls[0]?.content).toBe('Markdown content');

    const ds = await executeWebSearch({
      config: makeConfig('deepseek'),
      credentials: { apiKey: 'ds-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { query: 'site:deepseek.com v4' },
      fetchImpl: mockFetchJson({
        results: [{ title: 'DeepSeek', url: 'https://deepseek.com', summary: 'Summary', date: '2026-05-01' }],
      }),
    });
    expect(ds.items[0]?.text).toBe('Summary');
    const dsScrape = await executeWebScrape({
      config: makeConfig('deepseek'),
      credentials: { apiKey: 'ds-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { url: 'https://deepseek.com' },
      fetchImpl: mockFetchJson({ title: 'DeepSeek', content: 'Page text' }),
    });
    expect(dsScrape.urls[0]?.metadata?.title).toBe('DeepSeek');

    let kimiUrl = '';
    const kimi = await executeWebSearch({
      config: makeConfig('kimi', { options: { baseUrl: 'https://api.moonshot.ai/v1' } }),
      credentials: { apiKey: 'kimi-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { query: 'kimi search', sites: ['github.com'], start_date: '2026-01-01' },
      fetchImpl: mockFetchJson(
        {
          search_results: [
            {
              title: 'Kimi Repo',
              url: 'https://github.com/moonshot',
              snippet: '',
              date: '2026-04-01',
              chunks: [
                { text: 'Low score chunk', score: 0.2 },
                { text: 'Top score chunk', score: 0.9 },
              ],
            },
          ],
        },
        (url) => {
          kimiUrl = url;
        }
      ),
    });
    expect(kimiUrl).toBe('https://api.moonshot.ai/v1/tools/search_pro');
    expect(kimi.items[0]?.text).toBe('Top score chunk');
    expect(kimi.items[0]?.highlights).toEqual(['Low score chunk']);

    const kimiScrape = await executeWebScrape({
      config: makeConfig('kimi'),
      credentials: { apiKey: 'kimi-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { url: 'https://github.com/moonshot' },
      fetchImpl: mockFetchJson({ url: 'https://github.com/moonshot', title: 'Moonshot', markdown: '# Hi' }),
    });
    expect(kimiScrape.urls[0]?.content).toBe('# Hi');

    const linkup = await executeWebSearch({
      config: makeConfig('linkup', { options: { depth: 'deep' } }),
      credentials: { apiKey: 'lu-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { query: 'linkup' },
      fetchImpl: mockFetchJson({
        answer: 'LinkUp answer',
        sources: [{ name: 'Source 1', url: 'https://linkup.so', snippet: 'Snippet' }],
      }),
    });
    expect(linkup.answer).toBe('LinkUp answer');
    const luScrape = await executeWebScrape({
      config: makeConfig('linkup'),
      credentials: { apiKey: 'lu-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { url: 'https://linkup.so' },
      fetchImpl: mockFetchJson({ markdown: '# LinkUp' }),
    });
    expect(luScrape.urls[0]?.content).toBe('# LinkUp');

    const ollama = await executeWebSearch({
      config: makeConfig('ollama'),
      credentials: { apiKey: 'ol-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { query: 'ollama' },
      fetchImpl: mockFetchJson({
        results: [{ title: 'Ollama', url: 'https://ollama.com', content: 'Run local LLMs' }],
      }),
    });
    expect(ollama.items[0]?.text).toBe('Run local LLMs');
    const olScrape = await executeWebScrape({
      config: makeConfig('ollama'),
      credentials: { apiKey: 'ol-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { url: 'https://ollama.com' },
      fetchImpl: mockFetchJson({ title: 'Ollama', content: 'Doc text' }),
    });
    expect(olScrape.urls[0]?.content).toBe('Doc text');

    const tinyfish = await executeWebSearch({
      config: makeConfig('tinyfish'),
      credentials: { apiKey: 'tf-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { query: 'pdf parser', purpose: 'Find python library' },
      fetchImpl: mockFetchJson({
        results: [{ title: 'pypdf', url: 'https://pypi.org/project/pypdf', snippet: 'Pure python PDF' }],
      }),
    });
    expect(tinyfish.items[0]?.title).toBe('pypdf');
    const tfScrape = await executeWebScrape({
      config: makeConfig('tinyfish'),
      credentials: { apiKey: 'tf-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { url: 'https://pypi.org/project/pypdf' },
      fetchImpl: mockFetchJson({
        results: [{ url: 'https://pypi.org/project/pypdf', title: 'pypdf', text: 'Markdown' }],
      }),
    });
    expect(tfScrape.urls[0]?.content).toBe('Markdown');
  });

  it('supports Doubao (custom & global), SearXNG (Basic Auth), and Grok Responses', async () => {
    const doubaoCustom = await executeWebSearch({
      config: makeConfig('doubao', { options: { mode: 'custom' } }),
      credentials: { apiKey: 'db-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { query: '火山引擎' },
      fetchImpl: mockFetchJson({
        Result: {
          WebResults: [{ Title: 'Volcengine', Url: 'https://volcengine.com', Summary: 'Cloud' }],
        },
      }),
    });
    expect(doubaoCustom.items[0]?.text).toBe('Cloud');

    const doubaoGlobal = await executeWebSearch({
      config: makeConfig('doubao', { options: { mode: 'global' } }),
      credentials: { apiKey: 'db-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { query: '火山引擎' },
      fetchImpl: mockFetchJson({
        Result: {
          Documents: [
            {
              Title: 'Global Doc',
              Url: 'https://example.com',
              Snippet: [{ Text: 'Part 1', Image: { ImageUrl: 'https://example.com/1.jpg' } }],
            },
          ],
        },
      }),
    });
    expect(doubaoGlobal.images).toEqual(['https://example.com/1.jpg']);

    let searxAuth = '';
    let searxUrl = '';
    const searx = await executeWebSearch({
      config: makeConfig('searxng', {
        options: {
          url: 'https://searx.example.com/',
          engines: 'google,bing',
          language: 'zh-CN',
          username: 'alice',
        },
      }),
      credentials: { password: 'secret' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { query: 'quiet agent' },
      fetchImpl: mockFetchJson(
        {
          results: [{ title: 'Quiet Agent', url: 'https://example.com/qa', content: 'Local notebook' }],
        },
        (url, init) => {
          searxUrl = url;
          searxAuth = String((init?.headers as Record<string, string>)?.Authorization ?? '');
        }
      ),
    });
    expect(searxUrl).toContain('https://searx.example.com/search?q=quiet+agent&format=json');
    expect(searxUrl).toContain('engines=google%2Cbing');
    expect(searxAuth).toBe(`Basic ${Buffer.from('alice:secret').toString('base64')}`);
    expect(searx.items[0]?.title).toBe('Quiet Agent');

    const grok = await executeWebSearch({
      config: makeConfig('grok'),
      credentials: { apiKey: 'xai-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      args: { query: 'What happened today?' },
      fetchImpl: mockFetchJson({
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [
              {
                type: 'output_text',
                text: 'Latest summary',
                annotations: [
                  { type: 'url_citation', url: 'https://x.com/post/1', title: 'X Post' },
                  { type: 'url_citation', url: 'https://x.com/post/1', title: 'Duplicate' },
                ],
              },
            ],
          },
        ],
      }),
    });
    expect(grok.answer).toBe('Latest summary');
    expect(grok.items).toHaveLength(1);
    expect(grok.items[0]?.title).toBe('X Post');
  });

  it('formats search/scrape outputs and reports readable HTTP errors on testSearchProvider', async () => {
    const failTest = await testSearchProvider({
      config: makeConfig('tavily'),
      credentials: { apiKey: 'bad-key' },
      commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
      query: 'hello',
      fetchImpl: mockFetchJson({ error: { message: 'Invalid API key' } }, undefined, 401),
    });
    expect(failTest.ok).toBe(false);
    expect(failTest.message).toContain('HTTP 401');
    expect(failTest.message).toContain('Invalid API key');

    const formatted = formatSearchResultForModel({
      answer: 'Summary',
      items: [{ title: 'A', url: 'https://a.com', text: 'Body' }],
    });
    expect(formatted).toContain('"index": 1');
    expect(formatted).toContain('"answer": "Summary"');

    const scrapedFmt = formatScrapedResultForModel({
      urls: [{ url: 'https://a.com', content: 'Hello world' }],
    });
    expect(scrapedFmt).toContain('Hello world');
  });

  it('LocalWorkspaceToolExecutor runs search_web & scrape_web without a bound workspaceRoot', async () => {
    const executor = new LocalWorkspaceToolExecutor();
    const ac = new AbortController();
    const searchOut = await executor.execute(
      'search_web',
      { query: 'quiet agent' },
      {
        conversationId: 'conv-1',
        signal: ac.signal,
        webSearch: {
          config: makeConfig('tavily'),
          credentials: { apiKey: 'tvly-test' },
          commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
          fetchImpl: mockFetchJson({
            results: [{ title: 'Result 1', url: 'https://example.com', content: 'Snippet 1' }],
          }),
        },
      }
    );
    expect(searchOut.isError).toBe(false);
    expect(searchOut.summaryLabel).toContain('联网搜索');
    expect(searchOut.outputText).toContain('Snippet 1');

    const scrapeOut = await executor.execute(
      'scrape_web',
      { url: 'https://example.com/page' },
      {
        conversationId: 'conv-1',
        signal: ac.signal,
        webSearch: {
          config: makeConfig('tavily'),
          credentials: { apiKey: 'tvly-test' },
          commonOptions: DEFAULT_SEARCH_COMMON_OPTIONS,
          fetchImpl: mockFetchJson({
            results: [{ url: 'https://example.com/page', raw_content: '# Full Page' }],
          }),
        },
      }
    );
    expect(scrapeOut.isError).toBe(false);
    expect(scrapeOut.summaryLabel).toBe('抓取网页 example.com');
    expect(scrapeOut.outputText).toContain('# Full Page');
  });
});
