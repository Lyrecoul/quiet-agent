export type SkillSourceType =
  | 'builtin'
  | 'local'
  | 'url'
  | 'github'
  | 'manual'
  | 'workspace';

export type SkillActivationMode = 'on_demand' | 'always';

export interface SkillUserState {
  enabled: boolean;
  activationMode: SkillActivationMode;
}

export interface SkillRecord {
  /** Stable ID (`managed:<slug>` or `workspace:<slug>`). */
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
  scope: 'managed' | 'workspace';
  sourceType: SkillSourceType;
  /** Original URL, GitHub URL, or local directory/file path for updates. */
  sourceLocation?: string;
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
