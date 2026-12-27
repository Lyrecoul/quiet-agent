import { describe, expect, it } from 'vitest';
import {
  buildPresetModelsFromModelsDev,
  enrichModelWithModelsDev,
  fetchModelsDevCatalog,
  parseModelsDevCatalog,
  resolveModelsDevProviderKey,
  type ModelsDevRawCatalog,
} from './models-dev.js';
import type { ModelDefinition, ProviderConfig } from '../protocol/models.js';

const SAMPLE_RAW_CATALOG: ModelsDevRawCatalog = {
  openai: {
    id: 'openai',
    name: 'OpenAI',
    api: 'https://api.openai.com/v1',
    models: {
      'gpt-5.2': {
        id: 'gpt-5.2',
        name: 'GPT-5.2',
        release_date: '2026-03-01',
        reasoning: true,
        tool_call: true,
        limit: { context: 400_000, output: 32_768 },
        modalities: { input: ['text', 'image'], output: ['text'] },
      },
      'text-embedding-3-large': {
        id: 'text-embedding-3-large',
        name: 'Embedding 3 Large',
        release_date: '2024-01-25',
        limit: { context: 8192 },
      },
      'gpt-4o-deprecated': {
        id: 'gpt-4o-deprecated',
        name: 'GPT-4o Old',
        status: 'deprecated',
        release_date: '2024-05-13',
      },
    },
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    api: 'https://api.deepseek.com',
    models: {
      'deepseek-reasoner': {
        id: 'deepseek-reasoner',
        name: 'DeepSeek Reasoner',
        release_date: '2026-02-10',
        reasoning: true,
        tool_call: true,
        limit: { context: 128_000, output: 16_384 },
        modalities: { input: ['text'], output: ['text'] },
      },
    },
  },
};

describe('models.dev catalog integration', () => {
  it('parses catalog, filters embeddings/deprecated, and sorts newest first', () => {
    const snapshot = parseModelsDevCatalog(SAMPLE_RAW_CATALOG, '2026-12-05T00:00:00Z');
    expect(snapshot.providers.openai?.models.map((m) => m.id)).toEqual(['gpt-5.2']);
    expect(snapshot.providers.openai?.models[0]?.vision).toBe(true);
    expect(snapshot.providers.openai?.models[0]?.reasoning).toBe(true);
    expect(snapshot.providers.openai?.models[0]?.contextWindowTokens).toBe(400_000);
  });

  it('builds preset ModelDefinitions and enriches bare cloud /models responses', async () => {
    const mockFetch = async () =>
      new Response(JSON.stringify(SAMPLE_RAW_CATALOG), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const snapshot = await fetchModelsDevCatalog(mockFetch as typeof fetch);

    const openaiProvider: ProviderConfig = {
      id: 'openai',
      name: 'OpenAI',
      protocol: 'openai-responses',
      authMode: 'api_key',
      baseUrl: 'https://api.openai.com/v1',
      enabled: true,
      hasStoredSecret: false,
    };

    const presets = buildPresetModelsFromModelsDev(openaiProvider, snapshot);
    expect(presets).toHaveLength(1);
    expect(presets[0]?.contextLabel).toBe('400K');
    expect(presets[0]?.source).toBe('models.dev');

    const bareRemoteModel: ModelDefinition = {
      id: 'deepseek-reasoner',
      providerId: 'custom_or',
      protocol: 'openai-chat-compat',
      displayName: 'deepseek-reasoner',
      contextWindowTokens: 64_000,
      contextLabel: '64K',
      defaultEffort: null,
      supportedEfforts: [],
      capabilitiesSummary: '通用对话',
      capabilities: { vision: false, tools: true, reasoning: false, promptCaching: false },
      source: 'remote',
    };

    const enriched = enrichModelWithModelsDev(
      bareRemoteModel,
      {
        id: 'custom_or',
        name: 'OpenRouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        protocol: 'openai-chat-compat',
      },
      snapshot
    );
    expect(enriched.displayName).toBe('DeepSeek Reasoner');
    expect(enriched.contextWindowTokens).toBe(128_000);
    expect(enriched.contextLabel).toBe('128K');
    expect(enriched.capabilities.reasoning).toBe(true);
  });

  it('resolves provider keys by host and name', () => {
    expect(
      resolveModelsDevProviderKey({
        id: 'custom_1',
        name: '硅基流动',
        baseUrl: 'https://api.siliconflow.cn/v1',
      })
    ).toBe('siliconflow');
    expect(
      resolveModelsDevProviderKey({
        id: 'custom_2',
        name: '阿里云百炼',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      })
    ).toBe('alibaba');
  });

  it('ignores prototype-pollution keys during catalog parsing', () => {
    const evil = JSON.parse(
      '{"__proto__":{"id":"bad","models":{"m":{"id":"m","name":"Bad"}}},"constructor":{"id":"bad","models":{"m":{"id":"m","name":"Bad"}}}}'
    ) as ModelsDevRawCatalog;
    const snapshot = parseModelsDevCatalog(evil, '2026-12-05T00:00:00Z');
    expect(Object.keys(snapshot.providers)).toEqual([]);
    expect(({} as Record<string, unknown>).id).toBeUndefined();
  });
});
