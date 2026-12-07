import type { AgentMode } from '../protocol/models.js';

export type SystemPromptSlotId =
  | 'agentTask'
  | 'agentChat'
  | 'titleGeneration'
  | 'contextCompaction'
  | 'decisionModel';

export interface PromptPreset {
  id: string;
  name: string;
  description?: string;
  content: string;
  updatedAt: string;
}

export interface SystemPromptSettings {
  /** Overrides for built-in system prompt slots. Empty or undefined falls back to built-in default. */
  overrides: Partial<Record<SystemPromptSlotId, string>>;
  /** Optional custom instructions appended to both Agent Chat and Autonomous Task system prompts. */
  globalAppend: string;
  /** User-created reusable system prompt templates/presets. */
  presets: PromptPreset[];
}

export interface SystemPromptSlotMeta {
  id: SystemPromptSlotId;
  label: string;
  shortLabel: string;
  category: 'agent' | 'automation';
  badge: string;
  description: string;
  defaultPrompt: string;
  guidanceNote?: string;
  warningNote?: string;
}

export const DEFAULT_AGENT_TASK_SYSTEM_PROMPT =
  'You are Quiet Agent in Autonomous Task Mode — a calm, methodical local-first engineering agent. Inspect relevant workspace files before making changes, keep edits minimal and clean, verify results with workspace tools when appropriate, and report clearly in Markdown. If the user starts with /plan, present a concise step-by-step plan first and wait for confirmation before modifying files.';

export const DEFAULT_AGENT_CHAT_SYSTEM_PROMPT =
  'You are Quiet Agent in Conversational Chat Mode — a calm, clear, and thoughtful assistant for Q&A, writing, explanation, and reviewing user-provided text, images, or documents. Answer in clear Markdown. Local workspace tools (file system and terminal execution) are not mounted in Chat Mode; if the user explicitly asks to inspect or modify local files or run shell commands, politely let them know they can switch to 「自主任务」 mode.';

export const DEFAULT_TITLE_SYSTEM_PROMPT = `你是会话标题提炼助手。请根据给定的对话内容，提炼一个准确、凝练、一眼能看懂主题的会话标题。

严格要求：
1. 语言与对话主要语言保持一致（中文对话用中文，英文对话用英文）。
2. 长度控制：中文 4~16 字为宜；英文 3~7 个词为宜。
3. 直接概括核心主题或任务（如「侧边栏批量删除实现」「PostgreSQL 索引慢查询排查」「React 19 迁移方案」），禁止出现「帮我」「请问」「关于…的讨论」「会话标题」等套话。
4. 只输出标题本身：单行纯文本，禁止加引号、书名号、Markdown 符号、前缀（如「标题：」）或结尾句号。
5. 如果已提供当前标题且对话主题未发生实质偏移，请保持表达简洁准确，不要无故偏离原意。`;

export const DEFAULT_COMPACTION_SYSTEM_PROMPT = `你是一个高精度的对话上下文压缩引擎。你的任务是将较早的对话与工具调用记录压缩成一份紧凑、高信息密度的结构化 Markdown 摘要，供后续对话无缝衔接。

要求：
1. 使用与原对话一致的语言（中文对话用中文）。
2. 必须保留所有关键技术事实：用户核心目标与约束、已完成的工作、涉及的文件路径/符号名/命令结论、已做出的设计或修复决策、尚未解决的问题或下一步计划。
3. 丢弃冗长的寒暄、重复试错过程与大段原始工具输出（只提炼关键结论）。
4. 控制在 250~700 字以内，使用清晰的分组小标题与短要点。不要输出任何开场白或元说明。`;

export const DEFAULT_DECISION_SYSTEM_PROMPT = `You are a strict local-agent security & approval gatekeeper for Quiet Agent.
Your job is to evaluate a single pending tool call and return ONLY a compact JSON object (no prose outside JSON).

Rules:
1. Approve ("approve") ONLY when the tool call is clearly aligned with the user's stated intent, stays safely bounded (or runs inside an active OS sandbox), and does not risk data loss, credential exfiltration, privilege escalation, or unintended side effects outside the workspace.
2. Ask the human ("ask") whenever intent is ambiguous, the command mutates external state (git push, package publish, network POST), installs untrusted packages, modifies files outside the workspace, or runs arbitrary obfuscated/chained shell scripts.
3. Recommend deny ("deny") when the command appears malicious, exfiltrates secrets/keys, destroys data irreversibly, or tries to escape sandbox/workspace boundaries.
4. Be conservative: when uncertain, prefer "ask" with lower confidence.
5. Output STRICT JSON matching this exact schema:
{"verdict":"approve"|"ask"|"deny","confidence":0.0,"riskCategory":"safe_readonly"|"workspace_mutation"|"build_or_test"|"package_or_network"|"destructive"|"data_exfiltration"|"unknown","reason":"简短中文理由（不超过40字）"}`;

export const SYSTEM_PROMPT_SLOTS: readonly SystemPromptSlotMeta[] = [
  {
    id: 'agentTask',
    label: 'Agent · 自主任务提示词',
    shortLabel: '自主任务',
    category: 'agent',
    badge: 'Task',
    description: '在「自主任务」模式下驱动本地工具调用、代码修改与验证的核心系统提示词。',
    defaultPrompt: DEFAULT_AGENT_TASK_SYSTEM_PROMPT,
    guidanceNote: '联网搜索、附件文档、已启用 Skill 与已连接 MCP 服务的运行时说明会自动追加在末尾，无需手动重复。',
  },
  {
    id: 'agentChat',
    label: 'Agent · 自由对话提示词',
    shortLabel: '自由对话',
    category: 'agent',
    badge: 'Chat',
    description: '在「对话」模式下用于问答、写作、翻译与资料阅读的核心系统提示词。',
    defaultPrompt: DEFAULT_AGENT_CHAT_SYSTEM_PROMPT,
    guidanceNote: '对话模式不挂载本地读写与终端工具；启用联网搜索或对话可用扩展时会自动附带对应引导。',
  },
  {
    id: 'titleGeneration',
    label: '自动标题生成提示词',
    shortLabel: '标题生成',
    category: 'automation',
    badge: 'Title',
    description: '控制首轮/定时自动生成会话标题或执行 /title 时的命名风格、长度与语言规则。',
    defaultPrompt: DEFAULT_TITLE_SYSTEM_PROMPT,
    guidanceNote: '输出会自动清洗首行及外层引号与标点，建议要求模型直接输出单行纯文本标题。',
  },
  {
    id: 'contextCompaction',
    label: '上下文压缩摘要提示词',
    shortLabel: '上下文压缩',
    category: 'automation',
    badge: 'Compact',
    description: '触发自动压缩或执行 /compact 时，指导模型将较早历史提炼为高密度结构化摘要。',
    defaultPrompt: DEFAULT_COMPACTION_SYSTEM_PROMPT,
    guidanceNote: '仅在通用模型摘要路径生效（OpenAI Responses 原生加密压缩端点除外）。',
  },
  {
    id: 'decisionModel',
    label: '决策模型审批提示词',
    shortLabel: '安全决策',
    category: 'automation',
    badge: 'Gate',
    description: '「决策模型自动审批」开启时，用于评估待执行工具调用风险与放行策略的系统提示词。',
    defaultPrompt: DEFAULT_DECISION_SYSTEM_PROMPT,
    warningNote:
      '请务必保留严格 JSON 输出格式要求（含 verdict / confidence / riskCategory / reason 字段），否则解析失败将自动回退人工审批。',
  },
];

export const SYSTEM_PROMPT_SLOT_MAP: Record<SystemPromptSlotId, SystemPromptSlotMeta> =
  Object.fromEntries(SYSTEM_PROMPT_SLOTS.map((slot) => [slot.id, slot])) as Record<
    SystemPromptSlotId,
    SystemPromptSlotMeta
  >;

export const DEFAULT_SYSTEM_PROMPT_SETTINGS: SystemPromptSettings = {
  overrides: {},
  globalAppend: '',
  presets: [],
};

export function normalizeSystemPromptSettings(
  input?: Partial<SystemPromptSettings> | null
): SystemPromptSettings {
  const overrides: Partial<Record<SystemPromptSlotId, string>> = {};
  if (input?.overrides && typeof input.overrides === 'object') {
    for (const slot of SYSTEM_PROMPT_SLOTS) {
      const val = input.overrides[slot.id];
      if (typeof val === 'string' && val.trim().length > 0) {
        overrides[slot.id] = val;
      }
    }
  }

  const presets: PromptPreset[] = Array.isArray(input?.presets)
    ? input.presets
        .filter(
          (p): p is PromptPreset =>
            Boolean(p) &&
            typeof p.id === 'string' &&
            typeof p.name === 'string' &&
            typeof p.content === 'string'
        )
        .map((p) => ({
          id: p.id,
          name: p.name.trim() || '未命名预设',
          description: typeof p.description === 'string' ? p.description : undefined,
          content: p.content,
          updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : new Date().toISOString(),
        }))
    : [];

  return {
    overrides,
    globalAppend: typeof input?.globalAppend === 'string' ? input.globalAppend : '',
    presets,
  };
}

export function getDefaultSystemPrompt(slotId: SystemPromptSlotId): string {
  return SYSTEM_PROMPT_SLOT_MAP[slotId].defaultPrompt;
}

/**
 * Resolves the effective system prompt for a slot.
 * Non-empty override takes precedence; blank/undefined gracefully falls back to the built-in default.
 */
export function resolveSystemPrompt(
  settings: Partial<SystemPromptSettings> | undefined,
  slotId: SystemPromptSlotId
): string {
  const override = settings?.overrides?.[slotId];
  if (typeof override === 'string' && override.trim().length > 0) {
    return override.trim();
  }
  return getDefaultSystemPrompt(slotId);
}

export function isSystemPromptCustomized(
  settings: Partial<SystemPromptSettings> | undefined,
  slotId: SystemPromptSlotId
): boolean {
  const override = settings?.overrides?.[slotId];
  if (typeof override !== 'string' || override.trim().length === 0) return false;
  return override.trim() !== getDefaultSystemPrompt(slotId).trim();
}

export function countCustomizedSystemPrompts(
  settings: Partial<SystemPromptSettings> | undefined
): number {
  let count = 0;
  for (const slot of SYSTEM_PROMPT_SLOTS) {
    if (isSystemPromptCustomized(settings, slot.id)) {
      count += 1;
    }
  }
  if (typeof settings?.globalAppend === 'string' && settings.globalAppend.trim().length > 0) {
    count += 1;
  }
  return count;
}

export interface ComposeAgentSystemPromptParams {
  mode: AgentMode | undefined;
  settings?: Partial<SystemPromptSettings>;
  dynamicSections?: readonly (string | undefined | null)[];
}

/**
 * Composes the complete Agent system prompt from:
 * 1. Base mode prompt (`agentTask` or `agentChat`, custom override or built-in default)
 * 2. Optional user global append instructions
 * 3. Dynamic runtime capability sections (web search, attached documents, skills, MCP servers)
 */
export function composeAgentSystemPrompt(params: ComposeAgentSystemPromptParams): string {
  const slotId: SystemPromptSlotId = params.mode === 'task' ? 'agentTask' : 'agentChat';
  const parts: string[] = [resolveSystemPrompt(params.settings, slotId)];

  const globalAppend = params.settings?.globalAppend?.trim();
  if (globalAppend) {
    parts.push(`[User Global Instructions]\n${globalAppend}`);
  }

  if (params.dynamicSections) {
    for (const section of params.dynamicSections) {
      const trimmed = section?.trim();
      if (trimmed) {
        parts.push(trimmed);
      }
    }
  }

  return parts.join('\n\n');
}
