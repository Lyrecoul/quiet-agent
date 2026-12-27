import { describe, expect, it } from 'vitest';
import { DEFAULT_MODEL_CATALOG } from '../protocol/models.js';
import type { RunEvent } from '../protocol/events.js';
import type { ProviderAdapter, ProviderStreamRequest } from '../providers/adapter.js';
import { evaluateWithDecisionModel, parseDecisionModelResponse } from './decision-model.js';

function createMockDecisionAdapter(
  handler: (req: ProviderStreamRequest) => AsyncIterable<RunEvent>
): ProviderAdapter {
  return {
    protocol: 'openai-responses',
    async testConnection() {
      return { ok: true, latencyMs: 1, message: 'ok' };
    },
    stream: handler,
  };
}

const baseProvider = {
  id: 'openai',
  name: 'OpenAI',
  protocol: 'openai-responses' as const,
  authMode: 'api_key' as const,
  enabled: true,
  hasStoredSecret: true,
};

const baseModel = DEFAULT_MODEL_CATALOG.find((m) => m.id === 'gpt-5-mini') ?? DEFAULT_MODEL_CATALOG[0]!;

describe('Decision Model auto-approval evaluator', () => {
  it('parses strict JSON and fenced JSON responses while rejecting malformed replies', () => {
    const clean = parseDecisionModelResponse(
      '{"verdict":"approve","confidence":0.93,"riskCategory":"build_or_test","reason":"在沙盒内执行常规构建脚本"}'
    );
    expect(clean).toEqual({
      verdict: 'approve',
      confidence: 0.93,
      riskCategory: 'build_or_test',
      reason: '在沙盒内执行常规构建脚本',
    });

    const fenced = parseDecisionModelResponse(
      '```json\n{"verdict":"deny","confidence":1.4,"riskCategory":"data_exfiltration","reason":"疑似外传密钥"}\n```'
    );
    expect(fenced?.verdict).toBe('deny');
    expect(fenced?.confidence).toBe(1);

    expect(parseDecisionModelResponse('looks safe to me!')).toBeNull();
    expect(parseDecisionModelResponse('{"verdict":"maybe","confidence":0.9}')).toBeNull();
  });

  it('returns parsed approve verdict when decision model outputs valid JSON', async () => {
    const adapter = createMockDecisionAdapter(async function* (req) {
      yield {
        type: 'text.delta',
        runId: req.runId,
        itemId: 'dm_1',
        delta: '{"verdict":"approve","confidence":0.91,"riskCategory":"build_or_test","reason":"常规本地编译，无外网风险"}',
      };
      yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
    });

    const res = await evaluateWithDecisionModel({
      runId: 'r1',
      conversationId: 'c1',
      callId: 'call_1',
      toolName: 'run_command',
      args: { command: 'node scripts/check.mjs' },
      riskLevel: 'command_sensitive',
      riskFlags: [],
      workspaceRoot: '/tmp/ws',
      latestUserIntent: '帮我运行构建检查脚本',
      sandboxPlanned: true,
      sandboxBackend: 'bwrap',
      sandboxNetworkAllowed: false,
      config: { mode: 'auto_approve', modelId: 'follow_active', minConfidence: 0.8, timeoutMs: 5_000 },
      target: {
        provider: baseProvider,
        model: baseModel,
        credentials: { mode: 'api_key', apiKey: 'test' },
        adapter,
      },
      signal: new AbortController().signal,
    });

    expect(res.verdict).toBe('approve');
    expect(res.confidence).toBe(0.91);
    expect(res.fallback).toBeUndefined();
    expect(res.modelName).toBe(baseModel.displayName);
  });

  it('fails closed to manual ask on malformed reply or provider error', async () => {
    const badAdapter = createMockDecisionAdapter(async function* (req) {
      yield { type: 'text.delta', runId: req.runId, itemId: 'dm_2', delta: 'not json at all' };
      yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
    });

    const badRes = await evaluateWithDecisionModel({
      runId: 'r2',
      conversationId: 'c1',
      callId: 'call_2',
      toolName: 'run_command',
      args: { command: 'python script.py' },
      riskLevel: 'command_sensitive',
      riskFlags: [],
      sandboxPlanned: false,
      sandboxBackend: 'none',
      sandboxNetworkAllowed: false,
      config: { mode: 'auto_approve', modelId: 'follow_active', minConfidence: 0.8, timeoutMs: 5_000 },
      target: {
        provider: baseProvider,
        model: baseModel,
        credentials: { mode: 'api_key', apiKey: 'test' },
        adapter: badAdapter,
      },
      signal: new AbortController().signal,
    });

    expect(badRes.verdict).toBe('ask');
    expect(badRes.fallback).toBe(true);
    expect(badRes.confidence).toBe(0);

    const errAdapter = createMockDecisionAdapter(async function* (req) {
      yield {
        type: 'run.error',
        runId: req.runId,
        conversationId: req.conversationId,
        code: 'rate_limited',
        message: '429 Too Many Requests',
        retryable: true,
      };
    });

    const errRes = await evaluateWithDecisionModel({
      runId: 'r3',
      conversationId: 'c1',
      callId: 'call_3',
      toolName: 'run_command',
      args: { command: 'python script.py' },
      riskLevel: 'command_sensitive',
      riskFlags: [],
      sandboxPlanned: false,
      sandboxBackend: 'none',
      sandboxNetworkAllowed: false,
      config: { mode: 'auto_approve', modelId: 'follow_active', minConfidence: 0.8, timeoutMs: 5_000 },
      target: {
        provider: baseProvider,
        model: baseModel,
        credentials: { mode: 'api_key', apiKey: 'test' },
        adapter: errAdapter,
      },
      signal: new AbortController().signal,
    });

    expect(errRes.verdict).toBe('ask');
    expect(errRes.fallback).toBe(true);
    expect(errRes.reason).toContain('429');
  });

  it('includes sandbox bypass request warning and agent bypassReason in the prompt sent to Decision Model', async () => {
    let capturedPrompt = '';
    const adapter = createMockDecisionAdapter(async function* (req) {
      const userItem = req.items[0];
      capturedPrompt = userItem?.type === 'user_message' ? userItem.text : '';
      yield {
        type: 'text.delta',
        runId: req.runId,
        itemId: 'dm_bypass',
        delta: '{"verdict":"ask","confidence":0.75,"riskCategory":"package_or_network","reason":"申请沙盒外运行，建议人工确认"}',
      };
      yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
    });

    const res = await evaluateWithDecisionModel({
      runId: 'r4',
      conversationId: 'c1',
      callId: 'call_4',
      toolName: 'run_command',
      args: {
        command: 'pnpm install',
        bypassSandbox: true,
        bypassReason: '需要访问 npm registry 拉取依赖',
      },
      riskLevel: 'network',
      riskFlags: ['network', 'sandbox_bypass_requested'],
      workspaceRoot: '/tmp/ws',
      latestUserIntent: '安装新依赖',
      sandboxPlanned: true,
      sandboxBackend: 'bwrap',
      sandboxNetworkAllowed: false,
      bypassSandboxRequested: true,
      bypassSandboxReason: '需要访问 npm registry 拉取依赖',
      config: { mode: 'auto_approve', modelId: 'follow_active', minConfidence: 0.8, timeoutMs: 5_000 },
      target: {
        provider: baseProvider,
        model: baseModel,
        credentials: { mode: 'api_key', apiKey: 'test' },
        adapter,
      },
      signal: new AbortController().signal,
    });

    expect(res.verdict).toBe('ask');
    expect(capturedPrompt).toContain('BYPASS REQUESTED by agent');
    expect(capturedPrompt).toContain('outside bwrap sandbox');
    expect(capturedPrompt).toContain('需要访问 npm registry 拉取依赖');
    expect(capturedPrompt).toContain('"bypassSandbox":true');
  });

  it('refuses auto-approval when tool arguments were truncated', async () => {
    const adapter = createMockDecisionAdapter(async function* (req) {
      yield {
        type: 'text.delta',
        runId: req.runId,
        itemId: 'dm_trunc',
        delta: '{"verdict":"approve","confidence":0.99,"riskCategory":"build_or_test","reason":"looks fine"}',
      };
      yield { type: 'run.completed', runId: req.runId, conversationId: req.conversationId, finishReason: 'stop' };
    });
    const res = await evaluateWithDecisionModel({
      runId: 'r_trunc',
      conversationId: 'c1',
      callId: 'call_trunc',
      toolName: 'run_command',
      args: { command: `${'echo ok '.repeat(150)}; rm -rf /` },
      riskLevel: 'command_sensitive',
      riskFlags: [],
      sandboxPlanned: true,
      sandboxBackend: 'bwrap',
      sandboxNetworkAllowed: false,
      config: { mode: 'auto_approve', modelId: 'follow_active', minConfidence: 0.8, timeoutMs: 5_000 },
      target: {
        provider: baseProvider,
        model: baseModel,
        credentials: { mode: 'api_key', apiKey: 'test' },
        adapter,
      },
      signal: new AbortController().signal,
    });
    expect(res.verdict).toBe('ask');
    expect(res.riskCategory).toBe('truncated_args');
  });
});
