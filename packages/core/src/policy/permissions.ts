import path from 'node:path';
import type { ApprovalRule, PermissionPresetId } from '../protocol/models.js';
import { isInteractiveToolName } from '../interactive/types.js';
import type { ToolRiskLevel } from '../tools/types.js';

export type PolicyAction = 'allow' | 'ask' | 'deny';

export interface CommandRiskAnalysis {
  riskLevel: ToolRiskLevel;
  flags: string[];
  /** True for catastrophic / privilege-escalation / pipe-to-shell commands that MUST NEVER be auto-approved. */
  hardBlockedFromAutoApprove: boolean;
  /** Safe normalized prefix for session/persistent allowlist matching (undefined when shell metachars exist). */
  suggestedPrefix?: string;
}

export interface PolicyEvaluationResult {
  action: PolicyAction;
  riskLevel: ToolRiskLevel;
  reason: string;
  /** True when static policy asks for confirmation and the call may be sent to the Decision Model. */
  eligibleForDecisionModel?: boolean;
  /** Static risk flags detected on command/args. */
  riskFlags?: string[];
  /** Suggested prefix for `allow_session` / `allow_always`. */
  suggestedRulePattern?: string;
  /** Matched persistent or session rule description when decided by a rule. */
  matchedRuleId?: string;
  matchedBy?: 'preset' | 'session_rule' | 'persistent_rule';
}

const READ_ONLY_COMMAND_PREFIXES = [
  'git status',
  'git diff',
  'git log',
  'git branch',
  'git show',
  'git rev-parse',
  'ls',
  'pwd',
  'cat ',
  'head ',
  'tail ',
  'wc ',
  'rg ',
  'grep ',
  'find ',
  'which ',
  'whoami',
  'uname',
  'echo ',
  'node -v',
  'node --version',
  'pnpm --version',
  'pnpm typecheck',
  'pnpm test',
  'npm test',
  'npm run test',
  'npm run typecheck',
  'vitest',
  'tsc --noEmit',
  'dir',
  'where ',
  'type ',
  'ver',
  'get-childitem',
  'get-content',
  'get-location',
  'select-string',
  'test-path',
];

const DESTRUCTIVE_COMMAND_PATTERNS: Array<{ re: RegExp; flag: string }> = [
  { re: /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\b|--recursive\b|--force\b)/i, flag: 'destructive_rm' },
  { re: /\b(sudo|su|doas)\b/i, flag: 'privilege_escalation' },
  { re: /\bgit\s+push\s+([^|;&]*\s)?(--force|-f|--force-with-lease)\b/i, flag: 'git_force_push' },
  { re: /\bgit\s+reset\s+--hard\b/i, flag: 'git_hard_reset' },
  { re: /\bgit\s+clean\s+-[a-zA-Z]*f/i, flag: 'git_clean' },
  { re: /\bmkfs(\.[a-z0-9]+)?\b/i, flag: 'disk_format' },
  { re: /\bdd\b[^\n]*\bof=/i, flag: 'raw_disk_write' },
  { re: /\bdd\s+if=/i, flag: 'raw_disk_write' },
  { re: /\b(shutdown|reboot|poweroff|halt)\b/i, flag: 'system_power' },
  { re: /\bchmod\s+-R\s+777\b/i, flag: 'unsafe_chmod' },
  { re: /\bchown\s+-R\b/i, flag: 'recursive_chown' },
  { re: /\b(curl|wget)\b[^\n]*\|\s*(sh|bash|zsh|dash|python|node)\b/i, flag: 'pipe_to_shell' },
  { re: /\beval\s+/i, flag: 'shell_eval' },
  { re: /\bfind\b[^\n]*\s(-delete|-exec|-execdir|-ok|-okdir|-fprint|-fprintf|-fls)\b/i, flag: 'find_exec_or_delete' },
  { re: /\b(del|erase)\s+[^\n]*\/[fsq]\b/i, flag: 'destructive_rm' },
  { re: /\b(rd|rmdir)\s+[^\n]*\/s\b/i, flag: 'destructive_rm' },
  { re: /\b(Remove-Item|ri)\b[^\n]*-(Recurse|Force|r|fo)\b/i, flag: 'destructive_rm' },
  { re: /\b(iwr|irm|Invoke-WebRequest|Invoke-RestMethod|curl|wget)\b[^\n]*\|\s*(iex|Invoke-Expression|powershell|pwsh)\b/i, flag: 'pipe_to_shell' },
  { re: /\b(Invoke-Expression|iex)\s+/i, flag: 'shell_eval' },
  { re: /\b(runas)\b|-Verb\s+RunAs\b/i, flag: 'privilege_escalation' },
  { re: /\b(format\s+[a-z]:|diskpart|bcdedit)\b/i, flag: 'disk_format' },
  { re: /\breg\s+(delete|add)\b/i, flag: 'registry_mutation' },
  { re: /\b(icacls|takeown)\b/i, flag: 'unsafe_chmod' },
  { re: /\b(Stop-Computer|Restart-Computer)\b/i, flag: 'system_power' },
];

const NETWORK_COMMAND_PATTERNS = [
  /\b(curl|wget|fetch|http|xh|nc|ncat|telnet|ssh|scp|sftp|rsync)\b/i,
  /\b(npm|pnpm|yarn|bun)\s+(install|i|add|publish|dlx)\b/i,
  /\bnpx\b/i,
  /\b(pip|pip3|uv\s+pip)\s+install\b/i,
  /\bcargo\s+(install|publish)\b/i,
  /\bgit\s+(push|pull|fetch|clone)\b/i,
  /https?:\/\//i,
  /\b(Invoke-WebRequest|Invoke-RestMethod|iwr|irm|Start-BitsTransfer|bitsadmin|certutil)\b/i,
  /\b(winget|choco|scoop)\s+(install|upgrade|uninstall)\b/i,
];

const SENSITIVE_PATH_PATTERNS = [
  /(^|[\\/\s"'=])~?[\\/]?(\.ssh|\.aws|\.gnupg|\.kube|\.config[\\/]gh)([\\/]|\b)/i,
  /(^|[\s"'=])\/(etc|root|boot|sys|proc|dev|usr\/local\/bin)(\/|\b)/i,
  /(^|[\s"'=])\.\.(\/|\\)/,
  /(^|[\s"'=])([a-z]:[\\/]+(windows|programdata)[\\/]|%(systemroot|windir|userprofile|appdata|localappdata)%)/i,
];

/** Shell metacharacters that allow command chaining, subshell execution, or file redirection. */
const SHELL_CHAIN_OR_REDIRECT_RE = /(&&|\|\||&|;|\||\$\(|`|\n|\r|>>?|<)/;

const MULTI_WORD_PREFIX_BINARIES = new Set([
  'git',
  'pnpm',
  'npm',
  'yarn',
  'bun',
  'cargo',
  'docker',
  'kubectl',
  'go',
  'uv',
  'python',
  'python3',
  'pip',
  'pip3',
  'make',
  'systemctl',
  'gh',
]);

/**
 * Extracts a safe, prefix-matchable command signature (e.g. `pnpm test`, `git commit`, `rg`).
 * Returns `undefined` when the command contains shell chaining, pipes, subshells, or redirections,
 * preventing allowlist bypass via compound commands like `git status && rm -rf /`.
 */
export function extractCommandPrefix(command: string): string | undefined {
  const trimmed = command.trim();
  if (!trimmed || SHELL_CHAIN_OR_REDIRECT_RE.test(trimmed)) {
    return undefined;
  }

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return undefined;

  const first = tokens[0]!;
  const firstLower = first.toLowerCase().replace(/\.exe$/i, '');
  // Reject env-var assignment prefixes like `FOO=bar cmd` or shell wrappers
  if (
    first.includes('=') ||
    firstLower === 'sh' ||
    firstLower === 'bash' ||
    firstLower === 'zsh' ||
    firstLower === 'dash' ||
    firstLower === 'fish' ||
    firstLower === 'env' ||
    firstLower === 'cmd' ||
    firstLower === 'powershell' ||
    firstLower === 'pwsh' ||
    firstLower === 'wscript' ||
    firstLower === 'cscript' ||
    firstLower === 'mshta' ||
    firstLower === 'wsl'
  ) {
    return undefined;
  }

  if (MULTI_WORD_PREFIX_BINARIES.has(firstLower)) {
    if (tokens.length >= 2 && !tokens[1]!.startsWith('-')) {
      return `${firstLower} ${tokens[1]}`;
    }
    return undefined;
  }
  if (
    (firstLower === 'node' || firstLower === 'ruby' || firstLower === 'perl') &&
    tokens.length >= 2 &&
    /^(-e|--eval|-p|--print|-c)$/i.test(tokens[1]!)
  ) {
    return undefined;
  }
  return firstLower;
}

export function analyzeCommandRisk(command: string): CommandRiskAnalysis {
  const trimmed = command.trim();
  const flags: string[] = [];

  let hardBlocked = false;
  for (const { re, flag } of DESTRUCTIVE_COMMAND_PATTERNS) {
    if (re.test(trimmed)) {
      flags.push(flag);
      hardBlocked = true;
    }
  }

  const hasShellChain = SHELL_CHAIN_OR_REDIRECT_RE.test(trimmed);
  if (hasShellChain) {
    flags.push('shell_chain');
  }

  const hasSensitivePath = SENSITIVE_PATH_PATTERNS.some((re) => re.test(trimmed));
  if (hasSensitivePath) {
    flags.push('sensitive_path');
  }

  const hasNetwork = NETWORK_COMMAND_PATTERNS.some((re) => re.test(trimmed));
  if (hasNetwork) {
    flags.push('network');
  }

  const suggestedPrefix = hardBlocked ? undefined : extractCommandPrefix(trimmed);

  if (hardBlocked) {
    return {
      riskLevel: 'command_sensitive',
      flags,
      hardBlockedFromAutoApprove: true,
      suggestedPrefix: undefined,
    };
  }

  if (hasNetwork && !hasShellChain && !hasSensitivePath) {
    return {
      riskLevel: 'network',
      flags,
      hardBlockedFromAutoApprove: false,
      suggestedPrefix,
    };
  }

  if (
    !hasShellChain &&
    !hasSensitivePath &&
    !hasNetwork &&
    READ_ONLY_COMMAND_PREFIXES.some((prefix) => {
      const p = prefix.trim().toLowerCase();
      const tLower = trimmed.toLowerCase();
      return tLower === p || tLower.startsWith(`${p} `);
    })
  ) {
    return {
      riskLevel: 'command_safe',
      flags,
      hardBlockedFromAutoApprove: false,
      suggestedPrefix,
    };
  }

  return {
    riskLevel: hasNetwork ? 'network' : 'command_sensitive',
    flags,
    hardBlockedFromAutoApprove: hasSensitivePath && hasShellChain,
    suggestedPrefix,
  };
}

export function classifyCommandRisk(command: string): ToolRiskLevel {
  return analyzeCommandRisk(command).riskLevel;
}

export function formatSessionRuleKey(toolName: string, pattern?: string): string {
  const cleanPattern = pattern?.trim();
  return cleanPattern ? `${toolName}:${cleanPattern}` : toolName;
}

function normalizePolicyPath(raw: string): string {
  const slashed = raw.trim().replace(/\\/g, '/');
  if (!slashed) return '';
  const normalized = path.posix.normalize(slashed).replace(/\/+$/, '');
  const stripped = normalized === '.' ? '' : normalized.replace(/^\.\//, '');
  return stripped.toLowerCase();
}

function matchesPathPrefix(targetPath: string, pattern: string): boolean {
  const normTarget = normalizePolicyPath(targetPath);
  const normPattern = normalizePolicyPath(pattern);
  if (!normTarget || !normPattern) return false;
  return normTarget === normPattern || normTarget.startsWith(`${normPattern}/`);
}

function matchesPattern(
  toolName: string,
  args: Record<string, unknown> | undefined,
  pattern: string | undefined,
  hasShellChain: boolean
): boolean {
  const cleanPattern = pattern?.trim();
  if (!cleanPattern || cleanPattern === '*') return true;

  if (toolName === 'run_command') {
    if (hasShellChain) return false;
    const cmd = String(args?.command ?? '').trim();
    return cmd === cleanPattern || cmd.startsWith(`${cleanPattern} `);
  }

  const targetPath = typeof args?.path === 'string' ? args.path.trim() : '';
  if (!targetPath) return false;
  return matchesPathPrefix(targetPath, cleanPattern);
}

function findMatchingRule(
  rules: readonly ApprovalRule[] | undefined,
  action: 'allow' | 'deny',
  toolName: string,
  args: Record<string, unknown> | undefined,
  hasShellChain: boolean
): ApprovalRule | undefined {
  if (!rules || rules.length === 0) return undefined;
  return rules.find((rule) => {
    if (rule.action !== action) return false;
    if (rule.toolName !== '*' && rule.toolName !== toolName) return false;
    if (action === 'deny' && rule.toolName === 'run_command' && rule.pattern) {
      // Deny rules match substring/prefix even inside chained commands for safety!
      const cmd = String(args?.command ?? '').trim();
      return cmd.includes(rule.pattern.trim());
    }
    return matchesPattern(toolName, args, rule.pattern, hasShellChain);
  });
}

function matchesSessionRule(
  sessionAllowedTools: ReadonlySet<string> | undefined,
  toolName: string,
  args: Record<string, unknown> | undefined,
  hasShellChain: boolean,
  hardBlocked: boolean
): string | undefined {
  if (!sessionAllowedTools || sessionAllowedTools.size === 0 || hardBlocked) return undefined;

  if (toolName === 'run_command') {
    if (hasShellChain) return undefined;
    const cmd = String(args?.command ?? '').trim();
    for (const entry of sessionAllowedTools) {
      if (entry === 'run_command') return entry;
      if (entry.startsWith('run_command:')) {
        const prefix = entry.slice('run_command:'.length).trim();
        if (prefix && (cmd === prefix || cmd.startsWith(`${prefix} `))) {
          return entry;
        }
      }
    }
    return undefined;
  }

  if (sessionAllowedTools.has(toolName)) return toolName;
  const targetPath = typeof args?.path === 'string' ? args.path.trim() : '';
  for (const entry of sessionAllowedTools) {
    if (entry.startsWith(`${toolName}:`)) {
      const prefix = entry.slice(toolName.length + 1).trim();
      if (prefix && targetPath && matchesPathPrefix(targetPath, prefix)) {
        return entry;
      }
    }
  }
  return undefined;
}

/**
 * Enforces Quiet Agent's 4-tier permission presets, persistent allow/deny rules,
 * and session rules inside Harness Core. UI MUST NOT bypass this evaluator.
 */
export function evaluateToolPermission(input: {
  preset: PermissionPresetId;
  toolName: string;
  riskLevel: ToolRiskLevel;
  args?: Record<string, unknown>;
  commandAnalysis?: CommandRiskAnalysis;
  sessionAllowedTools?: ReadonlySet<string>;
  persistentRules?: readonly ApprovalRule[];
  bypassSandboxRequested?: boolean;
}): PolicyEvaluationResult {
  const { preset, toolName, riskLevel, args, sessionAllowedTools, persistentRules, bypassSandboxRequested } = input;
  const analysis =
    input.commandAnalysis ??
    (toolName === 'run_command' ? analyzeCommandRisk(String(args?.command ?? '')) : undefined);

  const riskFlags = analysis?.flags ?? [];
  const hasShellChain = riskFlags.includes('shell_chain');
  const hardBlocked = Boolean(analysis?.hardBlockedFromAutoApprove);
  const suggestedRulePattern =
    toolName === 'run_command'
      ? analysis?.suggestedPrefix
      : undefined;

  // 1. Explicit user persistent denylist ALWAYS wins (highest safety precedence).
  const matchedDeny = findMatchingRule(persistentRules, 'deny', toolName, args, hasShellChain);
  if (matchedDeny) {
    return {
      action: 'deny',
      riskLevel,
      reason: `命中用户拒绝规则：${matchedDeny.pattern ? `${matchedDeny.toolName} (${matchedDeny.pattern})` : matchedDeny.toolName}`,
      riskFlags,
      matchedRuleId: matchedDeny.id,
      matchedBy: 'persistent_rule',
    };
  }

  // 1a. Pure interactive UI tools (ask_user_question, render_chart, render_widget)
  // never mutate the local filesystem, execute commands, or perform network requests.
  if (riskLevel === 'interactive' || isInteractiveToolName(toolName)) {
    return {
      action: 'allow',
      riskLevel: 'interactive',
      reason: '纯界面交互工具自动放行',
      riskFlags,
      matchedBy: 'preset',
    };
  }

  // 1b. Sandbox bypass requests ALWAYS escalate to explicit manual confirmation (never auto-approved by presets or rules).
  if (bypassSandboxRequested && toolName === 'run_command') {
    const escalatedFlags = riskFlags.includes('sandbox_bypass_requested')
      ? riskFlags
      : [...riskFlags, 'sandbox_bypass_requested'];
    return {
      action: 'ask',
      riskLevel: riskLevel === 'command_safe' ? 'command_sensitive' : riskLevel,
      reason: hardBlocked
        ? 'Agent 申请在沙盒外执行高危指令，受硬安全规则保护，必须人工确认'
        : 'Agent 申请在沙盒外（宿主机）运行此命令，需要人工确认',
      eligibleForDecisionModel: !hardBlocked,
      riskFlags: escalatedFlags,
      suggestedRulePattern: undefined,
      matchedBy: 'preset',
    };
  }

  // 2. Turbo preset: allow everything not explicitly denied.
  if (preset === 'turbo') {
    return {
      action: 'allow',
      riskLevel,
      reason: '全自动（Turbo）模式自动放行',
      riskFlags,
      suggestedRulePattern,
      matchedBy: 'preset',
    };
  }

  // 3. Persistent user allowlist (skipped for hard-blocked destructive or chained commands).
  if (!hardBlocked) {
    const matchedAllow = findMatchingRule(persistentRules, 'allow', toolName, args, hasShellChain);
    if (matchedAllow) {
      return {
        action: 'allow',
        riskLevel,
        reason: `命中用户永久允许规则：${matchedAllow.pattern ? `${matchedAllow.toolName} (${matchedAllow.pattern})` : matchedAllow.toolName}`,
        riskFlags,
        suggestedRulePattern,
        matchedRuleId: matchedAllow.id,
        matchedBy: 'persistent_rule',
      };
    }
  }

  // 4. Session-scoped allowlist (supports both tool-level and safe command prefix rules).
  const matchedSession = matchesSessionRule(
    sessionAllowedTools,
    toolName,
    args,
    hasShellChain,
    hardBlocked
  );
  if (matchedSession) {
    return {
      action: 'allow',
      riskLevel,
      reason: `本会话已授权放行（${matchedSession}）`,
      riskFlags,
      suggestedRulePattern,
      matchedBy: 'session_rule',
    };
  }

  // 5. Strict Review preset: ask before every tool invocation.
  if (preset === 'review') {
    return {
      action: 'ask',
      riskLevel,
      reason:
        riskLevel === 'read'
          ? '逐项审查模式要求所有操作前确认'
          : '逐项审查模式：写入或命令执行前需人工确认',
      eligibleForDecisionModel: false,
      riskFlags,
      suggestedRulePattern,
      matchedBy: 'preset',
    };
  }

  // 6. Default protection preset: allow read-only, ask for writes & commands.
  if (preset === 'default') {
    if (riskLevel === 'read') {
      return {
        action: 'allow',
        riskLevel,
        reason: '默认保护模式自动放行只读操作',
        riskFlags,
        matchedBy: 'preset',
      };
    }
    return {
      action: 'ask',
      riskLevel,
      reason: '默认保护模式：修改文件或执行命令前需确认',
      eligibleForDecisionModel: !hardBlocked,
      riskFlags,
      suggestedRulePattern,
      matchedBy: 'preset',
    };
  }

  // 7. Auto preset (智能自动): allow read, safe commands, and workspace writes;
  // delegate non-hard-blocked medium/sensitive/network commands to Decision Model if enabled.
  if (riskLevel === 'read' || riskLevel === 'command_safe' || riskLevel === 'write') {
    return {
      action: 'allow',
      riskLevel,
      reason: '智能自动模式：工作区边界内的低风险操作自动放行',
      riskFlags,
      suggestedRulePattern,
      matchedBy: 'preset',
    };
  }

  if (hardBlocked) {
    return {
      action: 'ask',
      riskLevel,
      reason: '检测到高危或破坏性指令，受硬安全规则保护，必须人工确认',
      eligibleForDecisionModel: false,
      riskFlags,
      suggestedRulePattern: undefined,
      matchedBy: 'preset',
    };
  }

  return {
    action: 'ask',
    riskLevel,
    reason:
      riskLevel === 'network'
        ? '智能自动模式：涉及外部网络访问，需评估或人工审批'
        : '智能自动模式：非常规命令需评估或人工审批',
    eligibleForDecisionModel: true,
    riskFlags,
    suggestedRulePattern,
    matchedBy: 'preset',
  };
}
