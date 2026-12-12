import type { RunEvent } from '../protocol/events.js';
import type {
  ProviderAdapter,
  ProviderConnectionTestResult,
  ProviderStreamRequest,
} from './adapter.js';

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      },
      { once: true }
    );
  });
}

/**
 * Recorded/synthetic fixture adapter enabling full streaming, thinking timeline,
 * tool call, artifact upsert, and abort testing with ZERO API keys or subscriptions.
 */
export class FixtureProviderAdapter implements ProviderAdapter {
  readonly protocol = 'fixture' as const;

  async testConnection(): Promise<ProviderConnectionTestResult> {
    return {
      ok: true,
      latencyMs: 12,
      message: '本地回放夹具就绪（无需 API Key）',
      discoveredModelCount: 1,
    };
  }

  async *stream(request: ProviderStreamRequest): AsyncIterable<RunEvent> {
    const { runId, conversationId, turnId, model, signal } = request;
    const now = new Date().toISOString();

    yield {
      type: 'run.started',
      runId,
      conversationId,
      turnId,
      modelId: model.id,
      timestamp: now,
    };

    const reasoningItemId = `${turnId}_reasoning_1`;
    yield {
      type: 'item.added',
      runId,
      item: {
        id: reasoningItemId,
        conversationId,
        turnId,
        createdAt: now,
        type: 'reasoning',
        text: '',
        status: 'streaming',
      },
    };

    const thoughtChunks = [
      '检查本地工作区结构与 tokens.css 设计变量…',
      '已确认采用 OpenAI Responses / Open Responses 的 Item 化事件流协议。',
    ];
    for (const delta of thoughtChunks) {
      await delay(260, signal);
      yield { type: 'reasoning.delta', runId, itemId: reasoningItemId, delta };
    }
    yield { type: 'reasoning.completed', runId, itemId: reasoningItemId, durationMs: 540 };

    if (request.tools.some((t) => t.name === 'read_file')) {
      const toolItemId = `${turnId}_tool_1`;
      const callId = `${turnId}_call_read_tokens`;
      yield {
        type: 'item.added',
        runId,
        item: {
          id: toolItemId,
          conversationId,
          turnId,
          createdAt: new Date().toISOString(),
          type: 'tool_call',
          callId,
          toolName: 'read_file',
          argumentsJson: '{"path":"apps/desktop/src/renderer/styles/tokens.css"}',
          status: 'running',
          summaryLabel: '读取 tokens.css',
        },
      };
      yield {
        type: 'tool_call.started',
        runId,
        itemId: toolItemId,
        callId,
        toolName: 'read_file',
        summaryLabel: '正在读取 tokens.css…',
      };
      await delay(320, signal);
      yield {
        type: 'tool_call.completed',
        runId,
        itemId: toolItemId,
        callId,
        durationMs: 320,
        outputPreview: '已载入 6 套纸面主题与渐进羽化变量（390 行）',
      };
    }

    const msgItemId = `${turnId}_assistant_1`;
    yield {
      type: 'item.added',
      runId,
      item: {
        id: msgItemId,
        conversationId,
        turnId,
        createdAt: new Date().toISOString(),
        type: 'assistant_message',
        text: '',
        status: 'streaming',
        modelId: model.id,
      },
    };

    const replyChunks = [
      '已进入 **Quiet Agent 本地桌面端工程骨架**。\n\n',
      '当前回复由 `@quiet-agent/core` 内置的 **SSE Fixture 回放适配器** 驱动，这意味着即使尚未填入任何 API Key，你也可以完整验证：\n\n',
      '- **Item 化流式事件协议**：与 OpenAI Responses / Open Responses 生命周期一致；\n',
      '- **低噪音思考与工具时间线**：自动收拢，不刷卡片；\n',
      '- **阅读者优先滚动纪律**：流式输出全程不劫持滚动位置。\n\n',
      '接下来接入真实 Provider 适配器后，在「设置 → 模型提供方」填入 API Key 即可无缝切换。',
    ];

    for (const delta of replyChunks) {
      await delay(110, signal);
      yield { type: 'text.delta', runId, itemId: msgItemId, delta };
    }

    yield {
      type: 'usage.updated',
      runId,
      usage: {
        modelContextWindow: model.contextWindowTokens,
        systemAndToolsTokens: 2850,
        historyTokens: 1640,
        attachmentsTokens: 0,
        cacheHitRatio: 0.72,
      },
    };

    yield {
      type: 'run.completed',
      runId,
      conversationId,
      finishReason: 'stop',
    };
  }
}
