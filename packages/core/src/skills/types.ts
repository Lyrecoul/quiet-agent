export type SkillScope = 'workspace' | 'managed' | 'user';

export type SkillSourceType =
  | 'builtin'
  | 'local'
  | 'url'
  | 'github'
  | 'manual'
  | 'user'
  | 'workspace';

export type SkillActivationMode = 'on_demand' | 'always';

export interface SkillUserState {
  enabled: boolean;
  activationMode: SkillActivationMode;
}

export interface CustomSkillDirEntry {
  path: string;
  enabled: boolean;
}

export interface SkillsSettings {
  /** Whether to auto-discover skills from `~/.agents/skills/`. Default true. */
  discoverUserGlobalDirs: boolean;
  /** Whether to also scan `~/.claude/skills/` and `~/.codex/skills/`. Default true. */
  discoverThirdPartyAgentDirs: boolean;
  /** Additional user-configured directories to scan for skills. */
  customScanDirs: CustomSkillDirEntry[];
}

export const DEFAULT_SKILLS_SETTINGS: SkillsSettings = {
  discoverUserGlobalDirs: true,
  discoverThirdPartyAgentDirs: true,
  customScanDirs: [],
};

/**
 * Normalizes persisted/partial `SkillsSettings` into a clean, deduplicated config object.
 */
export function normalizeSkillsSettings(raw?: Partial<SkillsSettings> | null): SkillsSettings {
  const discoverUserGlobalDirs =
    typeof raw?.discoverUserGlobalDirs === 'boolean'
      ? raw.discoverUserGlobalDirs
      : DEFAULT_SKILLS_SETTINGS.discoverUserGlobalDirs;
  const discoverThirdPartyAgentDirs =
    typeof raw?.discoverThirdPartyAgentDirs === 'boolean'
      ? raw.discoverThirdPartyAgentDirs
      : DEFAULT_SKILLS_SETTINGS.discoverThirdPartyAgentDirs;

  const customScanDirs: CustomSkillDirEntry[] = [];
  const seenPaths = new Set<string>();
  if (Array.isArray(raw?.customScanDirs)) {
    for (const item of raw.customScanDirs) {
      if (!item || typeof item.path !== 'string') continue;
      const cleanPath = item.path.trim();
      if (!cleanPath || seenPaths.has(cleanPath)) continue;
      seenPaths.add(cleanPath);
      customScanDirs.push({
        path: cleanPath,
        enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
      });
    }
  }

  return {
    discoverUserGlobalDirs,
    discoverThirdPartyAgentDirs,
    customScanDirs,
  };
}

export interface SkillScanRootInfo {
  path: string;
  displayPath: string;
  scope: SkillScope;
  kind: 'managed' | 'user_agents' | 'user_claude' | 'user_codex' | 'custom' | 'workspace';
  label: string;
  enabled: boolean;
  exists: boolean;
  skillCount: number;
}

export interface SkillRecord {
  /** Stable ID (`workspace:<slug>`, `managed:<slug>`, or `user:<slug>`). */
  id: string;
  /** Slash-safe lowercase slug (`^[a-z0-9][a-z0-9-_]{0,63}$`). */
  slug: string;
  name: string;
  description: string;
  version?: string;
  author?: string;
  tags: string[];
  /** Markdown body with frontmatter stripped. */
  instructions: string;
  /** Full raw SKILL.md content including frontmatter. */
  rawMarkdown: string;
  /** Relative paths of companion files inside the skill directory (e.g. `references/checklist.md`). */
  companionFiles: string[];
  scope: SkillScope;
  sourceType: SkillSourceType;
  /** Original URL, GitHub URL, or local directory/file path for updates. */
  sourceLocation?: string;
  /** Absolute scan root directory from which this skill was discovered. */
  sourceRoot?: string;
  /** Human-readable source label (e.g. `~/.agents/skills`, `工作区 .agents/skills`). */
  sourceLabel?: string;
  /** Absolute directory containing `SKILL.md`. */
  installDir: string;
  enabled: boolean;
  activationMode: SkillActivationMode;
  contentHash: string;
  installedAt: string;
  updatedAt: string;
  templateId?: string;
  readOnly?: boolean;
}

export interface SkillTemplateDefinition {
  id: string;
  slug: string;
  name: string;
  description: string;
  version: string;
  tags: string[];
  rawMarkdown: string;
}

export type InstallSkillInput =
  | {
      kind: 'url';
      url: string;
      slugOverride?: string;
    }
  | {
      kind: 'local';
      localPath: string;
      slugOverride?: string;
    }
  | {
      kind: 'manual';
      slug: string;
      name: string;
      description: string;
      tags?: string[];
      instructions: string;
    }
  | {
      kind: 'template';
      templateId: string;
    };

export interface SkillInstallResult {
  ok: boolean;
  skill?: SkillRecord;
  skills?: SkillRecord[];
  installedCount?: number;
  message: string;
}

export interface SkillUpdateResult {
  skillId: string;
  slug: string;
  status: 'updated' | 'up_to_date' | 'skipped' | 'error';
  message: string;
  skill?: SkillRecord;
}

export interface SkillUpdateAllResult {
  results: SkillUpdateResult[];
  updatedCount: number;
  checkedCount: number;
}

export interface SkillRemoveResult {
  ok: boolean;
  message: string;
}
