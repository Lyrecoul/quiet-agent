import type { PermissionPresetId } from '../protocol/models.js';
import type { ToolRiskLevel } from '../tools/types.js';

export type PolicyAction = 'allow' | 'ask';

export interface PolicyEvaluationResult {
  action: PolicyAction;
  riskLevel: ToolRiskLevel;
  reason: string;
}

const READ_ONLY_COMMAND_PREFIXES = [
  'git status',
  'git diff',
  'git log',
  'git branch',
  'ls',
  'pwd',
  'cat ',
  'rg ',
  'grep ',
  'find ',
  'pnpm typecheck',
  'pnpm test',
  'npm test',
];

const DESTRUCTIVE_COMMAND_PATTERNS = [
  /\brm\s+-rf\b/i,
  /\bsudo\b/i,
  /\bgit\s+push\s+--force\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
  /\bcurl\b.*\|\s*(sh|bash)/i,
];

export function classifyCommandRisk(command: string): ToolRiskLevel {
  const trimmed = command.trim();
  if (DESTRUCTIVE_COMMAND_PATTERNS.some((re) => re.test(trimmed))) {
    return 'command_sensitive';
  }
  if (READ_ONLY_COMMAND_PREFIXES.some((prefix) => trimmed === prefix.trim() || trimmed.startsWith(prefix))) {
    return 'command_safe';
  }
  return 'command_sensitive';
}

/**
 * Enforces Quiet Agent's 4-tier permission presets inside Harness Core.
 * UI MUST NOT bypass this evaluator.
 */
export function evaluateToolPermission(input: {
  preset: PermissionPresetId;
  toolName: string;
  riskLevel: ToolRiskLevel;
  sessionAllowedTools?: ReadonlySet<string>;
}): PolicyEvaluationResult {
  const { preset, toolName, riskLevel, sessionAllowedTools } = input;

  if (preset === 'turbo') {
    return { action: 'allow', riskLevel, reason: '全自动（Turbo）模式自动放行' };
  }

  if (sessionAllowedTools?.has(toolName) && riskLevel !== 'command_sensitive') {
    return { action: 'allow', riskLevel, reason: '本会话已授权放行该工具' };
  }

  if (preset === 'review') {
    if (riskLevel === 'read') {
      return { action: 'ask', riskLevel, reason: '逐项审查模式要求所有操作前确认' };
    }
    return { action: 'ask', riskLevel, reason: '逐项审查模式：写入或命令执行前需人工确认' };
  }

  if (preset === 'default') {
    if (riskLevel === 'read') {
      return { action: 'allow', riskLevel, reason: '默认保护模式自动放行只读操作' };
    }
    return { action: 'ask', riskLevel, reason: '默认保护模式：修改文件或执行命令前需确认' };
  }

  // preset === 'auto' (智能自动)
  if (riskLevel === 'read' || riskLevel === 'command_safe' || riskLevel === 'write') {
    return { action: 'allow', riskLevel, reason: '智能自动模式：工作区边界内的低风险操作自动放行' };
  }

  return { action: 'ask', riskLevel, reason: '智能自动模式：高风险或外部命令仍需人工审批' };
}
