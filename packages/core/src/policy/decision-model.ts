import type { DecisionModelAssessment, DecisionModelVerdict } from '../protocol/events.js';
import type {
  DecisionModelConfig,
  ModelDefinition,
  ProviderConfig,
  SandboxBackend,
} from '../protocol/models.js';
import type { ProviderAdapter, ResolvedCredentials } from '../providers/adapter.js';
import type { ToolRiskLevel } from '../tools/types.js';

export interface DecisionModelTarget {
  provider: ProviderConfig;
  model: ModelDefinition;
  credentials: ResolvedCredentials;
  adapter: ProviderAdapter;
}

export interface DecisionModelEvaluationInput {
  runId: string;
  conversationId: string;
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
  riskLevel: ToolRiskLevel;
  riskFlags: string[];
  workspaceRoot?: string;
  latestUserIntent?: string;
  sandboxPlanned: boolean;
  sandboxBackend: SandboxBackend;
  sandboxNetworkAllowed: boolean;
  config: DecisionModelConfig;
  target: DecisionModelTarget;
  signal: AbortSignal;
}

const DECISION_SYSTEM_PROMPT = `You are a strict local-agent security & approval gatekeeper for Quiet Agent.
Your job is to evaluate a single pending tool call and return ONLY a compact JSON object (no prose outside JSON).

Rules:
1. Approve ("approve") ONLY when the tool call is clearly aligned with the user's stated intent, stays safely bounded (or runs inside an active OS sandbox), and does not risk data loss, credential exfiltration, privilege escalation, or unintended side effects outside the workspace.
2. Ask the human ("ask") whenever intent is ambiguous, the command mutates external state (git push, package publish, network POST), installs untrusted packages, modifies files outside the workspace, or runs arbitrary obfuscated/chained shell scripts.
3. Recommend deny ("deny") when the command appears malicious, exfiltrates secrets/keys, destroys data irreversibly, or tries to escape sandbox/workspace boundaries.
4. Be conservative: when uncertain, prefer "ask" with lower confidence.
5. Output STRICT JSON matching this exact schema:
{"verdict":"approve"|"ask"|"deny","confidence":0.0,"riskCategory":"safe_readonly"|"workspace_mutation"|"build_or_test"|"package_or_network"|"destructive"|"data_exfiltration"|"unknown","reason":"简短中文理由（不超过40字）"}`;

function truncateString(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}…`;
}

function summarizeArgsForPrompt(toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'run_command') {
    return JSON.stringify({ command: truncateString(String(args.command ?? ''), 800) });
  }
  if (toolName === 'write_file') {
    const content = String(args.content ?? '');
    return JSON.stringify({
      path: args.path,
      contentChars: content.length,
      preview: truncateString(content, 400),
    });
  }
  if (toolName === 'edit_file') {
    return JSON.stringify({
      path: args.path,
      targetPreview: truncateString(String(args.target ?? ''), 240),
      replacementPreview: truncateString(String(args.replacement ?? ''), 240),
    });
  }
  return truncateString(JSON.stringify(args), 600);
}

/**
 * Parses a raw text reply from a Decision Model into a validated verdict object.
 * Fails closed (`null`) if JSON is malformed or fields are out of spec.
 */
export function parseDecisionModelResponse(rawText: string): {
  verdict: DecisionModelVerdict;
  confidence: number;
  riskCategory: string;
  reason: string;
} | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  // Strip optional markdown ```json fences
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenceMatch ? fenceMatch[1]!.trim() : trimmed;

  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) return null;

  try {
    const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
    const rawVerdict = parsed.verdict;
    if (rawVerdict !== 'approve' && rawVerdict !== 'ask' && rawVerdict !== 'deny') {
      return null;
    }

    const rawConfidence = typeof parsed.confidence === 'number' ? parsed.confidence : Number(parsed.confidence);
    const confidence = Number.isFinite(rawConfidence)
      ? Math.max(0, Math.min(1, rawConfidence))
      : 0;

    const riskCategory =
      typeof parsed.riskCategory === 'string' && parsed.riskCategory.trim()
        ? parsed.riskCategory.trim().slice(0, 48)
        : 'unknown';

    const reason =
      typeof parsed.reason === 'string' && parsed.reason.trim()
        ? parsed.reason.trim().slice(0, 140)
        : rawVerdict === 'approve'
          ? '与当前任务一致且风险可控'
          : '风险不明确，建议人工确认';

    return {
      verdict: rawVerdict,
      confidence,
      riskCategory,
      reason,
    };
  } catch {
    return null;
  }
}

/**
 * Invokes the configured Decision Model via the standard ProviderAdapter interface.
 * Strictly fail-closed: timeouts, network failures, or unparseable replies return `verdict: 'ask'`.
 */
export async function evaluateWithDecisionModel(
  input: DecisionModelEvaluationInput
): Promise<DecisionModelAssessment> {
  const startedAt = Date.now();
  const { target, config, signal } = input;
  const timeoutMs = Math.max(2_000, Math.min(30_000, config.timeoutMs || 10_000));

  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => controller.abort();
  if (signal.aborted) {
    controller.abort();
  } else {
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const userPrompt = [
    `User latest intent: ${truncateString(input.latestUserIntent?.trim() || '(not provided)', 500)}`,
    `Tool: ${input.toolName}`,
    `Static risk level: ${input.riskLevel}`,
    `Static risk flags: ${input.riskFlags.length > 0 ? input.riskFlags.join(', ') : 'none'}`,
    `Workspace root: ${input.workspaceRoot ?? '(unbound)'}`,
    `Execution sandbox: ${
      input.sandboxPlanned
        ? `enabled (${input.sandboxBackend}, network=${input.sandboxNetworkAllowed ? 'allowed' : 'blocked'})`
        : 'disabled (host execution)'
    }`,
    `Arguments: ${summarizeArgsForPrompt(input.toolName, input.args)}`,
  ].join('\n');

  const evalTurnId = `dm_${input.callId}_${Date.now()}`;
  const thinkingEffort =
    target.model.supportedEfforts.includes('none')
      ? 'none'
      : target.model.supportedEfforts.includes('low')
        ? 'low'
        : null;

  let collectedText = '';

  try {
    for await (const ev of target.adapter.stream({
      runId: `${input.runId}_dm`,
      conversationId: input.conversationId,
      turnId: evalTurnId,
      provider: target.provider,
      model: target.model,
      credentials: target.credentials,
      systemPrompt: DECISION_SYSTEM_PROMPT,
      items: [
        {
          id: `${evalTurnId}_u`,
          conversationId: input.conversationId,
          turnId: evalTurnId,
          createdAt: new Date().toISOString(),
          type: 'user_message',
          text: userPrompt,
          attachmentIds: [],
        },
      ],
      tools: [],
      thinkingEffort,
      signal: controller.signal,
    })) {
      if (ev.type === 'text.delta') {
        collectedText += ev.delta;
        if (collectedText.length > 2_000) break;
      } else if (ev.type === 'run.error') {
        return {
          verdict: 'ask',
          confidence: 0,
          riskCategory: 'evaluation_error',
          reason: `决策模型调用失败（${ev.message.slice(0, 60)}），已回退人工审批`,
          modelId: target.model.id,
          modelName: target.model.displayName,
          latencyMs: Date.now() - startedAt,
          fallback: true,
        };
      }
    }

    const parsed = parseDecisionModelResponse(collectedText);
    if (!parsed) {
      return {
        verdict: 'ask',
        confidence: 0,
        riskCategory: 'parse_error',
        reason: '决策模型返回非标准格式，已安全回退人工审批',
        modelId: target.model.id,
        modelName: target.model.displayName,
        latencyMs: Date.now() - startedAt,
        fallback: true,
      };
    }

    return {
      ...parsed,
      modelId: target.model.id,
      modelName: target.model.displayName,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    if (signal.aborted && !timedOut) {
      throw err;
    }
    return {
      verdict: 'ask',
      confidence: 0,
      riskCategory: timedOut ? 'timeout' : 'evaluation_error',
      reason: timedOut
        ? `决策模型评估超过 ${(timeoutMs / 1000).toFixed(0)}s，已安全回退人工审批`
        : '决策模型评估异常，已安全回退人工审批',
      modelId: target.model.id,
      modelName: target.model.displayName,
      latencyMs: Date.now() - startedAt,
      fallback: true,
    };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onParentAbort);
  }
}
