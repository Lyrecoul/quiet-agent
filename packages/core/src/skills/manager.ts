import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { assertSafePublicHttpUrl, fetchTextWithTimeout } from '../shared/http.js';

const MAX_REMOTE_SKILL_BYTES = 2 * 1024 * 1024;
const MAX_SKILL_TOOL_FILE_BYTES = 5 * 1024 * 1024;
import {
  parseGitHubSkillUrl,
  parseSkillMarkdown,
  sanitizeSkillSlug,
  serializeSkillMarkdown,
} from './parser.js';
import { CURATED_SKILL_TEMPLATES } from './templates.js';
import {
  normalizeSkillsSettings,
  type InstallSkillInput,
  type SkillInstallResult,
  type SkillRecord,
  type SkillRemoveResult,
  type SkillScanRootInfo,
  type SkillScope,
  type SkillSourceType,
  type SkillsSettings,
  type SkillUpdateAllResult,
  type SkillUpdateResult,
  type SkillUserState,
} from './types.js';

export type SkillFetchImpl = typeof fetch;

interface StoredSkillMeta {
  slug: string;
  sourceType: SkillSourceType;
  sourceLocation?: string;
  templateId?: string;
  installedAt: string;
  updatedAt: string;
  contentHash: string;
}

const META_FILE_NAME = '.quiet-skill-meta.json';
const IGNORED_COPY_ENTRIES = new Set(['.git', 'node_modules', '.DS_Store', META_FILE_NAME]);
const MAX_COMPANION_FILE_BYTES = 512_000;
const MAX_REMOTE_COMPANION_FILES = 16;

function sleepSyncMs(delayMs: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
  } catch {
    const end = Date.now() + delayMs;
    while (Date.now() < end) {
      // Fallback busy wait when SharedArrayBuffer is unavailable
    }
  }
}

function renameSyncWithRetry(src: string, dst: string, maxAttempts = 5): void {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      renameSync(src, dst);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!retryable || attempt >= maxAttempts) {
        throw err;
      }
      sleepSyncMs(25 * attempt);
    }
  }
}

function atomicWriteJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  renameSyncWithRetry(tmp, filePath);
}

function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, 'utf-8')) as T;
  } catch {
    return fallback;
  }
}

function findSkillMarkdownFile(dir: string): string | null {
  const candidates = ['SKILL.md', 'skill.md'];
  for (const name of candidates) {
    const full = join(dir, name);
    if (existsSync(full) && statSync(full).isFile()) {
      return full;
    }
  }
  return null;
}

function isPathInsideRoot(canonicalRoot: string, target: string): boolean {
  const normalizeForCompare = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rootCmp = normalizeForCompare(canonicalRoot);
  const rootPrefix = rootCmp.endsWith(sep) ? rootCmp : `${rootCmp}${sep}`;
  const targetCmp = normalizeForCompare(target);
  return targetCmp === rootCmp || targetCmp.startsWith(rootPrefix);
}

function isDirectoryFollowingSymlinks(parentDir: string, ent: Dirent): boolean {
  if (ent.isDirectory()) return true;
  if (ent.isSymbolicLink()) {
    try {
      return statSync(join(parentDir, ent.name)).isDirectory();
    } catch {
      return false;
    }
  }
  return false;
}

function listCompanionFiles(skillDir: string): string[] {
  if (!existsSync(skillDir)) return [];
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(skillDir);
  } catch {
    canonicalRoot = resolve(skillDir);
  }

  const results: string[] = [];
  const visitedDirs = new Set<string>([canonicalRoot]);

  const walk = (dir: string, depth: number) => {
    if (depth > 4 || results.length >= 60) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (IGNORED_COPY_ENTRIES.has(ent.name)) continue;
      if (ent.name.startsWith('.')) continue;
      const full = join(dir, ent.name);

      if (ent.isSymbolicLink()) {
        try {
          const realTarget = realpathSync(full);
          if (!isPathInsideRoot(canonicalRoot, realTarget)) continue;
          const st = statSync(realTarget);
          if (st.isDirectory()) {
            if (!visitedDirs.has(realTarget)) {
              visitedDirs.add(realTarget);
              walk(full, depth + 1);
            }
          } else if (st.isFile()) {
            const rel = relative(skillDir, full).replace(/\\/g, '/');
            if (rel.toLowerCase() !== 'skill.md') {
              results.push(rel);
            }
          }
        } catch {
          // Ignore broken or inaccessible symlinks
        }
        continue;
      }

      if (ent.isDirectory()) {
        let dirReal = full;
        try {
          dirReal = realpathSync(full);
        } catch {
          // Keep logical path if realpath fails
        }
        if (!visitedDirs.has(dirReal)) {
          visitedDirs.add(dirReal);
          walk(full, depth + 1);
        }
      } else if (ent.isFile()) {
        const rel = relative(skillDir, full).replace(/\\/g, '/');
        if (rel.toLowerCase() === 'skill.md') continue;
        results.push(rel);
      }
    }
  };

  walk(skillDir, 0);
  return results.sort();
}

function computeDirectoryHash(rawSkillMd: string, companionMap: Map<string, string | Buffer>): string {
  const hash = createHash('sha256');
  hash.update('SKILL.md\0');
  hash.update(rawSkillMd);
  const sortedKeys = Array.from(companionMap.keys()).sort();
  for (const key of sortedKeys) {
    hash.update(`\0FILE:${key}\0`);
    hash.update(companionMap.get(key)!);
  }
  return hash.digest('hex').slice(0, 16);
}

function computeInstalledSkillHash(skillDir: string, rawSkillMd: string, companionFiles: string[]): string {
  const map = new Map<string, string | Buffer>();
  for (const rel of companionFiles) {
    try {
      const full = join(skillDir, rel);
      const st = statSync(full);
      if (st.size <= MAX_COMPANION_FILE_BYTES) {
        map.set(rel, readFileSync(full));
      }
    } catch {
      // skip unreadable file
    }
  }
  return computeDirectoryHash(rawSkillMd, map);
}

function isSafeRelativePath(relPath: string): boolean {
  const clean = relPath.replace(/\\/g, '/').trim();
  if (!clean || clean.startsWith('/') || /^[a-zA-Z]:/.test(clean) || clean.includes('..')) return false;
  return !clean.split('/').some((seg) => seg === '..' || seg === '');
}

function resolveInsideSkillDir(skillDir: string, rawRelPath: string, depth = 0): string {
  if (depth > 16) {
    throw new Error(`符号链接层级过深：拒绝访问 "${rawRelPath}"`);
  }
  const canonicalRoot = existsSync(skillDir) ? realpathSync(skillDir) : resolve(skillDir);
  const candidate = resolve(canonicalRoot, rawRelPath);
  const isInside = (target: string) => isPathInsideRoot(canonicalRoot, target);

  if (!isInside(candidate)) {
    throw new Error(`路径越界：拒绝读取 Skill 目录外部文件 "${rawRelPath}"`);
  }

  const rel = relative(canonicalRoot, candidate);
  if (rel && rel !== '.') {
    const parts = rel.split(sep).filter(Boolean);
    let current = canonicalRoot;
    for (let idx = 0; idx < parts.length; idx++) {
      current = resolve(current, parts[idx]!);
      let st;
      try {
        st = lstatSync(current);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') break;
        throw err;
      }
      if (st.isSymbolicLink()) {
        let resolvedLinkTarget: string;
        try {
          resolvedLinkTarget = realpathSync(current);
        } catch {
          const linkTarget = readlinkSync(current);
          const parentReal = realpathSync(dirname(current));
          resolvedLinkTarget = resolve(parentReal, linkTarget);
        }
        if (!isInside(resolvedLinkTarget)) {
          throw new Error(`符号链接越界：拒绝读取 Skill 目录外部文件 "${rawRelPath}"`);
        }
        const remaining = parts.slice(idx + 1).join(sep);
        const nextPath = remaining ? resolve(resolvedLinkTarget, remaining) : resolvedLinkTarget;
        return resolveInsideSkillDir(canonicalRoot, relative(canonicalRoot, nextPath), depth + 1);
      }
    }
  }

  if (existsSync(candidate)) {
    const realTarget = realpathSync(candidate);
    if (!isInside(realTarget)) {
      throw new Error(`符号链接越界：拒绝读取 Skill 目录外部文件 "${rawRelPath}"`);
    }
    return realTarget;
  }
  return candidate;
}

interface RemoteSkillBundle {
  slugHint: string;
  sourceType: 'url' | 'github';
  rawMarkdown: string;
  companions: Map<string, string>;
}

interface GitHubContentEntry {
  type: 'file' | 'dir' | string;
  name: string;
  path: string;
  download_url?: string | null;
  size?: number;
}

const SCOPE_PRIORITY: Record<SkillScope, number> = {
  workspace: 0,
  managed: 1,
  user: 2,
};

function expandHomePath(rawPath: string, homeDir: string | null): string {
  const trimmed = rawPath.trim();
  if (homeDir && (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\'))) {
    const sub = trimmed.slice(2);
    return resolve(sub ? join(homeDir, sub) : homeDir);
  }
  return resolve(trimmed);
}

function formatDisplayPath(absPath: string, homeDir: string | null): string {
  if (!homeDir) return absPath;
  const homeAbs = resolve(homeDir);
  const cmp = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const normHome = cmp(homeAbs);
  const normAbs = cmp(absPath);
  if (normAbs === normHome) return '~';
  const prefix = normHome.endsWith(sep) ? normHome : `${normHome}${sep}`;
  if (normAbs.startsWith(prefix)) {
    const tail = absPath.slice(homeAbs.length).replace(/^[\\/]+/, '').replace(/\\/g, '/');
    return tail ? `~/${tail}` : '~';
  }
  return absPath;
}

interface ConfiguredSkillRoot {
  path: string;
  displayPath: string;
  scope: SkillScope;
  kind: SkillScanRootInfo['kind'];
  label: string;
  enabled: boolean;
}

/**
 * Pure Node.js local-first Agent Skills manager (zero Electron imports).
 * Handles discovery (workspace + managed + user global shared directories),
 * installation (templates / URL / GitHub / local / manual),
 * hash-based updates, inline SKILL.md editing, and safe `use_skill` tool execution.
 */
export class LocalSkillsManager {
  private readonly managedDir: string;
  private readonly statePath: string;
  private readonly fetchImpl: SkillFetchImpl;
  private readonly homeDir: string | null;
  private readonly getDiscoverySettings?: () => SkillsSettings;
  private readonly discoverySettings?: SkillsSettings;
  private stateMap: Record<string, SkillUserState>;

  constructor(options: {
    managedDir: string;
    statePath: string;
    fetchImpl?: SkillFetchImpl;
    /** Home directory for resolving `~/.agents/skills`, etc. Pass `null` to disable home dir discovery. Defaults to `os.homedir()`. */
    homeDir?: string | null;
    getDiscoverySettings?: () => SkillsSettings;
    discoverySettings?: SkillsSettings;
  }) {
    this.managedDir = options.managedDir;
    this.statePath = options.statePath;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.homeDir = options.homeDir === undefined ? homedir() : options.homeDir;
    this.getDiscoverySettings = options.getDiscoverySettings;
    this.discoverySettings = options.discoverySettings;
    mkdirSync(this.managedDir, { recursive: true });
    this.stateMap = readJsonSafe<Record<string, SkillUserState>>(this.statePath, {});
  }

  private resolveDiscoverySettings(): SkillsSettings {
    return normalizeSkillsSettings(this.getDiscoverySettings?.() ?? this.discoverySettings);
  }

  private resolveConfiguredRoots(workspaceRoot?: string): ConfiguredSkillRoot[] {
    const cfg = this.resolveDiscoverySettings();
    const roots: ConfiguredSkillRoot[] = [];
    const seenPaths = new Set<string>();
    const addRoot = (root: ConfiguredSkillRoot) => {
      const abs = resolve(root.path);
      const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
      if (seenPaths.has(key)) return;
      seenPaths.add(key);
      roots.push({ ...root, path: abs });
    };

    // 1. Workspace-level skills (highest priority)
    if (workspaceRoot && existsSync(workspaceRoot)) {
      const workspaceRoots: Array<{ sub: string[]; label: string }> = [
        { sub: ['.quiet-agent', 'skills'], label: '工作区 .quiet-agent/skills' },
        { sub: ['.agents', 'skills'], label: '工作区 .agents/skills' },
        { sub: ['.claude', 'skills'], label: '工作区 .claude/skills' },
      ];
      for (const item of workspaceRoots) {
        const abs = join(workspaceRoot, ...item.sub);
        addRoot({
          path: abs,
          displayPath: formatDisplayPath(abs, this.homeDir),
          scope: 'workspace',
          kind: 'workspace',
          label: item.label,
          enabled: true,
        });
      }
    }

    // 2. App-managed skills
    addRoot({
      path: this.managedDir,
      displayPath: formatDisplayPath(this.managedDir, this.homeDir),
      scope: 'managed',
      kind: 'managed',
      label: '应用托管目录',
      enabled: true,
    });

    // 3. User-level global shared skills (~/.agents/skills, ~/.claude/skills, ~/.codex/skills)
    if (this.homeDir) {
      const agentsGlobal = join(this.homeDir, '.agents', 'skills');
      addRoot({
        path: agentsGlobal,
        displayPath: '~/.agents/skills',
        scope: 'user',
        kind: 'user_agents',
        label: '~/.agents/skills',
        enabled: cfg.discoverUserGlobalDirs,
      });

      const claudeGlobal = join(this.homeDir, '.claude', 'skills');
      addRoot({
        path: claudeGlobal,
        displayPath: '~/.claude/skills',
        scope: 'user',
        kind: 'user_claude',
        label: '~/.claude/skills',
        enabled: cfg.discoverUserGlobalDirs && cfg.discoverThirdPartyAgentDirs,
      });

      const codexGlobal = join(this.homeDir, '.codex', 'skills');
      addRoot({
        path: codexGlobal,
        displayPath: '~/.codex/skills',
        scope: 'user',
        kind: 'user_codex',
        label: '~/.codex/skills',
        enabled: cfg.discoverUserGlobalDirs && cfg.discoverThirdPartyAgentDirs,
      });
    }

    // 4. User-configured custom scan directories
    for (const entry of cfg.customScanDirs) {
      const abs = expandHomePath(entry.path, this.homeDir);
      const displayPath = formatDisplayPath(abs, this.homeDir);
      addRoot({
        path: abs,
        displayPath,
        scope: 'user',
        kind: 'custom',
        label: displayPath,
        enabled: entry.enabled,
      });
    }

    return roots;
  }

  private saveState(): void {
    atomicWriteJson(this.statePath, this.stateMap);
  }

  private getState(skillId: string): SkillUserState {
    const found = this.stateMap[skillId];
    return {
      enabled: found?.enabled ?? true,
      activationMode: found?.activationMode === 'always' ? 'always' : 'on_demand',
    };
  }

  private loadSkillFromDir(
    skillDir: string,
    scope: SkillScope,
    fallbackSlug: string,
    sourceMeta?: { sourceRoot?: string; sourceLabel?: string }
  ): SkillRecord | null {
    const skillMdPath = findSkillMarkdownFile(skillDir);
    if (!skillMdPath) return null;

    let rawMarkdown: string;
    try {
      rawMarkdown = readFileSync(skillMdPath, 'utf-8');
    } catch {
      return null;
    }

    const metaPath = join(skillDir, META_FILE_NAME);
    const meta = readJsonSafe<Partial<StoredSkillMeta>>(metaPath, {});
    const slug = sanitizeSkillSlug(meta.slug || fallbackSlug);
    const parsed = parseSkillMarkdown(rawMarkdown, slug);
    const companionFiles = listCompanionFiles(skillDir);
    const contentHash =
      meta.contentHash || computeInstalledSkillHash(skillDir, rawMarkdown, companionFiles);

    const id = `${scope}:${slug}`;
    const userState = this.getState(id);
    let mtimeIso = new Date().toISOString();
    try {
      mtimeIso = statSync(skillMdPath).mtime.toISOString();
    } catch {
      // keep fallback
    }

    return {
      id,
      slug,
      name: parsed.name,
      description: parsed.description,
      version: parsed.version,
      author: parsed.author,
      tags: parsed.tags,
      instructions: parsed.instructions,
      rawMarkdown: parsed.rawMarkdown,
      companionFiles,
      scope,
      sourceType:
        scope === 'workspace'
          ? 'workspace'
          : scope === 'user'
            ? 'user'
            : meta.sourceType ?? 'manual',
      sourceLocation: meta.sourceLocation,
      sourceRoot: sourceMeta?.sourceRoot,
      sourceLabel: sourceMeta?.sourceLabel,
      installDir: skillDir,
      enabled: userState.enabled,
      activationMode: userState.activationMode,
      contentHash,
      installedAt: meta.installedAt ?? mtimeIso,
      updatedAt: meta.updatedAt ?? mtimeIso,
      templateId: meta.templateId,
      readOnly: scope !== 'managed',
    };
  }

  listSkills(workspaceRoot?: string): SkillRecord[] {
    const records: SkillRecord[] = [];
    const seenSlugs = new Set<string>();
    const seenRealDirs = new Set<string>();

    const tryPushSkillDir = (
      skillDir: string,
      scope: SkillScope,
      fallbackSlug: string,
      sourceRoot: string,
      sourceLabel: string
    ) => {
      if (!findSkillMarkdownFile(skillDir)) return;
      let realDir = resolve(skillDir);
      try {
        realDir = realpathSync(skillDir);
      } catch {
        // Keep logical path if realpath fails
      }
      const realKey = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
      if (seenRealDirs.has(realKey)) return;

      const rec = this.loadSkillFromDir(skillDir, scope, fallbackSlug, {
        sourceRoot,
        sourceLabel,
      });
      if (!rec) return;

      const slugKey = rec.slug.toLowerCase();
      if (seenSlugs.has(slugKey)) return;

      seenSlugs.add(slugKey);
      seenRealDirs.add(realKey);
      records.push(rec);
    };

    for (const root of this.resolveConfiguredRoots(workspaceRoot)) {
      if (!root.enabled || !existsSync(root.path)) continue;

      if (root.kind === 'custom' && findSkillMarkdownFile(root.path)) {
        tryPushSkillDir(root.path, root.scope, basename(root.path), root.path, root.label);
        continue;
      }

      let entries: Dirent[] = [];
      try {
        entries = readdirSync(root.path, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (ent.name.startsWith('.')) continue;
        if (!isDirectoryFollowingSymlinks(root.path, ent)) continue;
        tryPushSkillDir(
          join(root.path, ent.name),
          root.scope,
          ent.name,
          root.path,
          root.label
        );
      }
    }

    return records.sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      if (a.scope !== b.scope) return SCOPE_PRIORITY[a.scope] - SCOPE_PRIORITY[b.scope];
      return a.name.localeCompare(b.name, 'zh-CN');
    });
  }

  listScanRoots(workspaceRoot?: string): SkillScanRootInfo[] {
    return this.resolveConfiguredRoots(workspaceRoot).map((root) => {
      let exists = false;
      let skillCount = 0;

      if (existsSync(root.path)) {
        try {
          exists = statSync(root.path).isDirectory();
        } catch {
          exists = false;
        }
      }

      if (exists) {
        if (root.kind === 'custom' && findSkillMarkdownFile(root.path)) {
          skillCount = 1;
        } else {
          try {
            const entries = readdirSync(root.path, { withFileTypes: true });
            for (const ent of entries) {
              if (ent.name.startsWith('.')) continue;
              if (!isDirectoryFollowingSymlinks(root.path, ent)) continue;
              if (findSkillMarkdownFile(join(root.path, ent.name))) {
                skillCount += 1;
              }
            }
          } catch {
            skillCount = 0;
          }
        }
      }

      return {
        path: root.path,
        displayPath: root.displayPath,
        scope: root.scope,
        kind: root.kind,
        label: root.label,
        enabled: root.enabled,
        exists,
        skillCount,
      };
    });
  }

  setSkillConfig(skillId: string, patch: Partial<SkillUserState>, workspaceRoot?: string): SkillRecord | null {
    const existing = this.listSkills(workspaceRoot).find((s) => s.id === skillId);
    if (!existing) return null;

    const current = this.getState(skillId);
    this.stateMap[skillId] = {
      enabled: patch.enabled ?? current.enabled,
      activationMode: patch.activationMode ?? current.activationMode,
    };
    this.saveState();
    return this.listSkills(workspaceRoot).find((s) => s.id === skillId) ?? existing;
  }

  saveSkillMarkdown(skillId: string, rawMarkdown: string): SkillInstallResult {
    const existing = this.listSkills().find((s) => s.id === skillId);
    if (!existing) {
      return { ok: false, message: '未找到对应的 Skill' };
    }
    if (existing.scope !== 'managed' || existing.readOnly) {
      return {
        ok: false,
        message:
          existing.scope === 'user'
            ? '全局共享目录发现的 Skill 为只读（避免影响其他 Agent），请直接在原目录编辑其 SKILL.md'
            : '工作区自动发现的 Skill 为只读，请在项目仓库中直接编辑其 SKILL.md',
      };
    }
    if (!rawMarkdown.trim()) {
      return { ok: false, message: 'SKILL.md 内容不能为空' };
    }

    const skillMdPath = join(existing.installDir, 'SKILL.md');
    const tmp = `${skillMdPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, rawMarkdown, 'utf-8');
    renameSyncWithRetry(tmp, skillMdPath);

    const now = new Date().toISOString();
    const companions = listCompanionFiles(existing.installDir);
    const contentHash = computeInstalledSkillHash(existing.installDir, rawMarkdown, companions);
    const metaPath = join(existing.installDir, META_FILE_NAME);
    const prevMeta = readJsonSafe<Partial<StoredSkillMeta>>(metaPath, {});
    atomicWriteJson(metaPath, {
      slug: existing.slug,
      sourceType: prevMeta.sourceType ?? existing.sourceType,
      sourceLocation: prevMeta.sourceLocation ?? existing.sourceLocation,
      templateId: prevMeta.templateId ?? existing.templateId,
      installedAt: prevMeta.installedAt ?? existing.installedAt,
      updatedAt: now,
      contentHash,
    } satisfies StoredSkillMeta);

    const updated = this.loadSkillFromDir(existing.installDir, 'managed', existing.slug);
    return {
      ok: true,
      skill: updated ?? undefined,
      message: `已保存 ${updated?.name ?? existing.slug}`,
    };
  }

  removeSkill(skillId: string): SkillRemoveResult {
    const existing = this.listSkills().find((s) => s.id === skillId);
    if (!existing) {
      return { ok: false, message: '未找到要卸载的 Skill' };
    }
    if (existing.scope !== 'managed') {
      return {
        ok: false,
        message:
          existing.scope === 'user'
            ? '全局共享目录发现的 Skill 不能在应用内直接删除，可通过开关禁用或前往原目录移除'
            : '工作区发现的 Skill 不能直接删除，可通过开关禁用',
      };
    }

    rmSync(existing.installDir, { recursive: true, force: true });
    delete this.stateMap[skillId];
    this.saveState();
    return { ok: true, message: `已卸载 ${existing.name}` };
  }

  private writeManagedSkillFiles(params: {
    slug: string;
    rawMarkdown: string;
    companions?: Map<string, string | Buffer>;
    sourceType: SkillSourceType;
    sourceLocation?: string;
    templateId?: string;
    preserveInstalledAt?: string;
  }): SkillRecord {
    const slug = sanitizeSkillSlug(params.slug);
    const targetDir = join(this.managedDir, slug);
    mkdirSync(this.managedDir, { recursive: true });

    const stageId = randomUUID().slice(0, 8);
    const stagingDir = join(this.managedDir, `.staging-${slug}-${stageId}`);
    const backupDir = join(this.managedDir, `.backup-${slug}-${stageId}`);

    try {
      mkdirSync(stagingDir, { recursive: true });

      if (params.companions) {
        for (const [relPath, content] of params.companions.entries()) {
          if (!isSafeRelativePath(relPath)) continue;
          const abs = resolveInsideSkillDir(stagingDir, relPath);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, content);
        }
      } else if (existsSync(targetDir)) {
        // Preserve existing companions when updating markdown/meta without explicit companions map
        for (const relPath of listCompanionFiles(targetDir)) {
          const src = resolveInsideSkillDir(targetDir, relPath);
          const dst = resolveInsideSkillDir(stagingDir, relPath);
          mkdirSync(dirname(dst), { recursive: true });
          writeFileSync(dst, readFileSync(src));
        }
      }

      const skillMdPath = join(stagingDir, 'SKILL.md');
      writeFileSync(skillMdPath, params.rawMarkdown, 'utf-8');

      const now = new Date().toISOString();
      const companionsList = listCompanionFiles(stagingDir);
      const contentHash = computeInstalledSkillHash(stagingDir, params.rawMarkdown, companionsList);

      atomicWriteJson(join(stagingDir, META_FILE_NAME), {
        slug,
        sourceType: params.sourceType,
        sourceLocation: params.sourceLocation,
        templateId: params.templateId,
        installedAt: params.preserveInstalledAt ?? now,
        updatedAt: now,
        contentHash,
      } satisfies StoredSkillMeta);

      // Swap stagingDir -> targetDir safely
      let backedUp = false;
      if (existsSync(targetDir)) {
        renameSyncWithRetry(targetDir, backupDir);
        backedUp = true;
      }
      try {
        renameSyncWithRetry(stagingDir, targetDir);
      } catch (swapErr) {
        if (backedUp && !existsSync(targetDir) && existsSync(backupDir)) {
          renameSyncWithRetry(backupDir, targetDir);
        }
        throw swapErr;
      }
      if (backedUp && existsSync(backupDir)) {
        rmSync(backupDir, { recursive: true, force: true });
      }
    } catch (err) {
      rmSync(stagingDir, { recursive: true, force: true });
      throw err;
    }

    const id = `managed:${slug}`;
    if (!this.stateMap[id]) {
      this.stateMap[id] = { enabled: true, activationMode: 'on_demand' };
      this.saveState();
    }

    return this.loadSkillFromDir(targetDir, 'managed', slug)!;
  }

  private async fetchRemoteSkill(rawUrl: string): Promise<RemoteSkillBundle> {
    const trimmed = rawUrl.trim();
    const parsedUrl = assertSafePublicHttpUrl(trimmed, { allowLocalhost: false });

    const gh = parseGitHubSkillUrl(trimmed);
    if (gh) {
      return this.fetchFromGitHub(gh);
    }

    const { response: res, text } = await fetchTextWithTimeout(
      this.fetchImpl,
      trimmed,
      {
        headers: { Accept: 'text/plain, text/markdown, */*' },
      },
      15_000,
      MAX_REMOTE_SKILL_BYTES
    );
    if (!res.ok) {
      throw new Error(`下载失败（HTTP ${res.status}）`);
    }
    if (!text.trim()) {
      throw new Error('远程 SKILL.md 内容为空');
    }

    const segments = parsedUrl.pathname.split('/').filter(Boolean);
    const lastSeg = segments[segments.length - 1] ?? 'remote-skill';
    const parentSeg = segments.length >= 2 ? segments[segments.length - 2] : undefined;
    const slugHint =
      lastSeg.toLowerCase() === 'skill.md' && parentSeg
        ? sanitizeSkillSlug(parentSeg)
        : sanitizeSkillSlug(lastSeg);

    return {
      slugHint,
      sourceType: 'url',
      rawMarkdown: text,
      companions: new Map(),
    };
  }

  private async fetchFromGitHub(gh: {
    owner: string;
    repo: string;
    branch?: string;
    subpath: string;
    isBlob: boolean;
  }): Promise<RemoteSkillBundle> {
    const branchesToTry = gh.branch ? [gh.branch] : ['main', 'master'];

    // Direct blob URL pointing to a SKILL.md file
    if (gh.isBlob && gh.subpath) {
      const branch = gh.branch ?? 'main';
      const rawUrl = `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${branch}/${gh.subpath}`;
      const { response: res, text } = await fetchTextWithTimeout(
        this.fetchImpl,
        rawUrl,
        undefined,
        15_000,
        MAX_REMOTE_SKILL_BYTES
      );
      if (!res.ok) {
        throw new Error(`无法拉取 GitHub 文件（HTTP ${res.status}）`);
      }
      const parts = gh.subpath.split('/').filter(Boolean);
      const slugHint = sanitizeSkillSlug(
        parts.length >= 2 && parts[parts.length - 1]!.toLowerCase() === 'skill.md'
          ? parts[parts.length - 2]!
          : parts[parts.length - 1] || gh.repo
      );
      return {
        slugHint,
        sourceType: 'github',
        rawMarkdown: text,
        companions: new Map(),
      };
    }

    // Try GitHub Contents API first (downloads SKILL.md + companion text files in folder)
    const dirSubpath = gh.subpath.replace(/^\/+|\/+$/g, '');
    for (const branch of branchesToTry) {
      const apiPath = dirSubpath
        ? `https://api.github.com/repos/${gh.owner}/${gh.repo}/contents/${dirSubpath}?ref=${encodeURIComponent(branch)}`
        : `https://api.github.com/repos/${gh.owner}/${gh.repo}/contents?ref=${encodeURIComponent(branch)}`;
      try {
        const { response: res, text: apiText } = await fetchTextWithTimeout(
          this.fetchImpl,
          apiPath,
          {
            headers: {
              Accept: 'application/vnd.github+json',
              'User-Agent': 'Quiet-Agent',
            },
          },
          15_000,
          MAX_REMOTE_SKILL_BYTES
        );
        if (res.ok) {
          const payload = JSON.parse(apiText) as GitHubContentEntry | GitHubContentEntry[];
          const entries = Array.isArray(payload) ? payload : [payload];
          const skillEntry = entries.find(
            (e) => e.type === 'file' && e.name.toLowerCase() === 'skill.md' && e.download_url
          );
          if (skillEntry?.download_url) {
            assertSafePublicHttpUrl(skillEntry.download_url, { allowLocalhost: false });
            const { response: mdRes, text: rawMarkdown } = await fetchTextWithTimeout(
              this.fetchImpl,
              skillEntry.download_url,
              undefined,
              15_000,
              MAX_REMOTE_SKILL_BYTES
            );
            if (!mdRes.ok) {
              throw new Error(`下载 SKILL.md 失败（HTTP ${mdRes.status}）`);
            }
            const companions = new Map<string, string>();
            const companionEntries = entries
              .filter(
                (e) =>
                  e.type === 'file' &&
                  e.name.toLowerCase() !== 'skill.md' &&
                  !e.name.startsWith('.') &&
                  Boolean(e.download_url) &&
                  (e.size ?? 0) <= MAX_COMPANION_FILE_BYTES
              )
              .slice(0, MAX_REMOTE_COMPANION_FILES);

            for (const comp of companionEntries) {
              try {
                assertSafePublicHttpUrl(comp.download_url!, { allowLocalhost: false });
                const { response: cRes, text: cText } = await fetchTextWithTimeout(
                  this.fetchImpl,
                  comp.download_url!,
                  undefined,
                  15_000,
                  MAX_COMPANION_FILE_BYTES
                );
                if (cRes.ok) {
                  companions.set(comp.name, cText);
                }
              } catch {
                // ignore optional companion download failures
              }
            }

            const slugHint = sanitizeSkillSlug(
              dirSubpath ? dirSubpath.split('/').pop()! : gh.repo
            );
            return {
              slugHint,
              sourceType: 'github',
              rawMarkdown,
              companions,
            };
          }
        }
      } catch {
        // Fall through to raw.githubusercontent.com probe
      }

      // Raw fallback (works even if GitHub API rate-limited)
      const rawCandidate = dirSubpath
        ? `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${branch}/${dirSubpath}/SKILL.md`
        : `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${branch}/SKILL.md`;
      const { response: rawRes, text: rawMarkdown } = await fetchTextWithTimeout(
        this.fetchImpl,
        rawCandidate,
        undefined,
        15_000,
        MAX_REMOTE_SKILL_BYTES
      );
      if (rawRes.ok) {
        const slugHint = sanitizeSkillSlug(
          dirSubpath ? dirSubpath.split('/').pop()! : gh.repo
        );
        return {
          slugHint,
          sourceType: 'github',
          rawMarkdown,
          companions: new Map(),
        };
      }
    }

    throw new Error(
      `未在 GitHub 路径中找到 SKILL.md（请检查仓库/分支/子目录路径是否正确）`
    );
  }

  private readLocalSkillSource(localPath: string): {
    slugHint: string;
    rawMarkdown: string;
    companions: Map<string, Buffer>;
    normalizedPath: string;
  } {
    const abs = resolve(localPath.trim());
    if (!existsSync(abs)) {
      throw new Error(`本地路径不存在：${localPath}`);
    }
    const st = statSync(abs);

    if (st.isFile()) {
      const rawMarkdown = readFileSync(abs, 'utf-8');
      const fileName = basename(abs);
      const slugHint = sanitizeSkillSlug(
        fileName.toLowerCase() === 'skill.md' ? basename(dirname(abs)) : fileName
      );
      return {
        slugHint,
        rawMarkdown,
        companions: new Map(),
        normalizedPath: abs,
      };
    }

    if (st.isDirectory()) {
      const mdPath = findSkillMarkdownFile(abs);
      if (!mdPath) {
        throw new Error(`所选目录中未找到 SKILL.md：${localPath}`);
      }
      const rawMarkdown = readFileSync(mdPath, 'utf-8');
      const companions = new Map<string, Buffer>();
      for (const rel of listCompanionFiles(abs)) {
        const compAbs = resolveInsideSkillDir(abs, rel);
        try {
          const cst = statSync(compAbs);
          if (cst.isFile() && cst.size <= MAX_COMPANION_FILE_BYTES) {
            companions.set(rel, readFileSync(compAbs));
          }
        } catch {
          // ignore unreadable companion
        }
      }
      return {
        slugHint: sanitizeSkillSlug(basename(abs)),
        rawMarkdown,
        companions,
        normalizedPath: abs,
      };
    }

    throw new Error('请选择包含 SKILL.md 的目录或单个 Markdown 文件');
  }

  async installSkill(input: InstallSkillInput): Promise<SkillInstallResult> {
    try {
      if (input.kind === 'template') {
        const tpl = CURATED_SKILL_TEMPLATES.find((t) => t.id === input.templateId);
        if (!tpl) {
          return { ok: false, message: `未知内置模板：${input.templateId}` };
        }
        const skill = this.writeManagedSkillFiles({
          slug: tpl.slug,
          rawMarkdown: tpl.rawMarkdown,
          companions: new Map(),
          sourceType: 'builtin',
          templateId: tpl.id,
        });
        return { ok: true, skill, message: `已安装技能「${skill.name}」` };
      }

      if (input.kind === 'manual') {
        const slug = sanitizeSkillSlug(input.slug || input.name);
        if (!input.name.trim()) {
          return { ok: false, message: '请输入 Skill 名称' };
        }
        if (!input.instructions.trim()) {
          return { ok: false, message: '请输入 Skill 指令正文' };
        }
        const rawMarkdown = serializeSkillMarkdown(
          {
            name: input.name.trim(),
            description: input.description.trim() || `自定义技能 ${input.name.trim()}`,
            version: '1.0.0',
            tags: input.tags,
          },
          input.instructions
        );
        const skill = this.writeManagedSkillFiles({
          slug,
          rawMarkdown,
          companions: new Map(),
          sourceType: 'manual',
        });
        return { ok: true, skill, message: `已创建技能「${skill.name}」` };
      }

      if (input.kind === 'local') {
        const abs = expandHomePath(input.localPath, this.homeDir);
        if (existsSync(abs) && statSync(abs).isDirectory() && !findSkillMarkdownFile(abs)) {
          let entries: Dirent[] = [];
          try {
            entries = readdirSync(abs, { withFileTypes: true });
          } catch {
            entries = [];
          }
          const childSkillDirs = entries
            .filter(
              (ent) =>
                !ent.name.startsWith('.') &&
                isDirectoryFollowingSymlinks(abs, ent) &&
                Boolean(findSkillMarkdownFile(join(abs, ent.name)))
            )
            .map((ent) => join(abs, ent.name));

          if (childSkillDirs.length > 0) {
            const imported: SkillRecord[] = [];
            for (const dirPath of childSkillDirs) {
              const loaded = this.readLocalSkillSource(dirPath);
              const parsed = parseSkillMarkdown(loaded.rawMarkdown, loaded.slugHint);
              const slug = sanitizeSkillSlug(
                (childSkillDirs.length === 1 ? input.slugOverride : undefined) ||
                  loaded.slugHint ||
                  parsed.name
              );
              imported.push(
                this.writeManagedSkillFiles({
                  slug,
                  rawMarkdown: loaded.rawMarkdown,
                  companions: loaded.companions,
                  sourceType: 'local',
                  sourceLocation: loaded.normalizedPath,
                })
              );
            }
            return {
              ok: true,
              skill: imported[0],
              skills: imported,
              installedCount: imported.length,
              message:
                imported.length === 1
                  ? `已从本地导入技能「${imported[0]!.name}」`
                  : `已从本地目录批量导入 ${imported.length} 个技能`,
            };
          }
        }

        const loaded = this.readLocalSkillSource(abs);
        const parsed = parseSkillMarkdown(loaded.rawMarkdown, loaded.slugHint);
        const slug = sanitizeSkillSlug(input.slugOverride || loaded.slugHint || parsed.name);
        const skill = this.writeManagedSkillFiles({
          slug,
          rawMarkdown: loaded.rawMarkdown,
          companions: loaded.companions,
          sourceType: 'local',
          sourceLocation: loaded.normalizedPath,
        });
        return { ok: true, skill, message: `已从本地导入技能「${skill.name}」` };
      }

      if (input.kind === 'url') {
        const remote = await this.fetchRemoteSkill(input.url);
        const parsed = parseSkillMarkdown(remote.rawMarkdown, remote.slugHint);
        const slug = sanitizeSkillSlug(input.slugOverride || remote.slugHint || parsed.name);
        const skill = this.writeManagedSkillFiles({
          slug,
          rawMarkdown: remote.rawMarkdown,
          companions: remote.companions,
          sourceType: remote.sourceType,
          sourceLocation: input.url.trim(),
        });
        return { ok: true, skill, message: `已安装远程技能「${skill.name}」` };
      }

      return { ok: false, message: '不支持的安装方式' };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : '安装 Skill 失败',
      };
    }
  }

  async updateSkill(skillId: string): Promise<SkillUpdateResult> {
    const existing = this.listSkills().find((s) => s.id === skillId);
    if (!existing) {
      return {
        skillId,
        slug: skillId,
        status: 'error',
        message: '未找到对应的 Skill',
      };
    }
    return this.updateSkillRecord(existing);
  }

  private async updateSkillRecord(existing: SkillRecord): Promise<SkillUpdateResult> {
    const skillId = existing.id;

    if (existing.scope !== 'managed') {
      return {
        skillId,
        slug: existing.slug,
        status: 'skipped',
        message:
          existing.scope === 'user'
            ? '全局共享目录 Skill 直接实时读取，无需手动更新'
            : '工作区 Skill 直接随项目目录实时读取，无需手动更新',
        skill: existing,
      };
    }

    try {
      if (existing.sourceType === 'builtin' && existing.templateId) {
        const tpl = CURATED_SKILL_TEMPLATES.find((t) => t.id === existing.templateId);
        if (!tpl) {
          return {
            skillId,
            slug: existing.slug,
            status: 'skipped',
            message: '未找到对应内置模板定义',
            skill: existing,
          };
        }
        const nextHash = computeDirectoryHash(tpl.rawMarkdown, new Map());
        if (nextHash === existing.contentHash) {
          return {
            skillId,
            slug: existing.slug,
            status: 'up_to_date',
            message: '已是最新版本',
            skill: existing,
          };
        }
        const updated = this.writeManagedSkillFiles({
          slug: existing.slug,
          rawMarkdown: tpl.rawMarkdown,
          companions: new Map(),
          sourceType: 'builtin',
          templateId: existing.templateId,
          preserveInstalledAt: existing.installedAt,
        });
        return {
          skillId,
          slug: existing.slug,
          status: 'updated',
          message: `已同步最新内置模板（v${updated.version ?? '1.0.0'}）`,
          skill: updated,
        };
      }

      if (existing.sourceType === 'local' && existing.sourceLocation) {
        const loaded = this.readLocalSkillSource(existing.sourceLocation);
        const nextHash = computeDirectoryHash(loaded.rawMarkdown, loaded.companions);
        if (nextHash === existing.contentHash) {
          return {
            skillId,
            slug: existing.slug,
            status: 'up_to_date',
            message: '本地源内容未变化，已是最新',
            skill: existing,
          };
        }
        const updated = this.writeManagedSkillFiles({
          slug: existing.slug,
          rawMarkdown: loaded.rawMarkdown,
          companions: loaded.companions,
          sourceType: 'local',
          sourceLocation: loaded.normalizedPath,
          preserveInstalledAt: existing.installedAt,
        });
        return {
          skillId,
          slug: existing.slug,
          status: 'updated',
          message: '已从本地源目录同步更新',
          skill: updated,
        };
      }

      if (
        (existing.sourceType === 'url' || existing.sourceType === 'github') &&
        existing.sourceLocation
      ) {
        const remote = await this.fetchRemoteSkill(existing.sourceLocation);
        const nextHash = computeDirectoryHash(remote.rawMarkdown, remote.companions);
        if (nextHash === existing.contentHash) {
          return {
            skillId,
            slug: existing.slug,
            status: 'up_to_date',
            message: '远程内容未变化，已是最新',
            skill: existing,
          };
        }
        const updated = this.writeManagedSkillFiles({
          slug: existing.slug,
          rawMarkdown: remote.rawMarkdown,
          companions: remote.companions,
          sourceType: remote.sourceType,
          sourceLocation: existing.sourceLocation,
          preserveInstalledAt: existing.installedAt,
        });
        return {
          skillId,
          slug: existing.slug,
          status: 'updated',
          message: '已从远程源拉取最新内容',
          skill: updated,
        };
      }

      return {
        skillId,
        slug: existing.slug,
        status: 'skipped',
        message: '手动创建的本地 Skill 请直接在下方编辑器修改',
        skill: existing,
      };
    } catch (err) {
      return {
        skillId,
        slug: existing.slug,
        status: 'error',
        message: err instanceof Error ? err.message : '更新失败',
        skill: existing,
      };
    }
  }

  async updateAllSkills(): Promise<SkillUpdateAllResult> {
    const managed = this.listSkills().filter(
      (s) => s.scope === 'managed' && s.sourceType !== 'manual'
    );
    const results: SkillUpdateResult[] = [];
    let updatedCount = 0;

    for (const skill of managed) {
      const res = await this.updateSkillRecord(skill);
      results.push(res);
      if (res.status === 'updated') {
        updatedCount += 1;
      }
    }

    return {
      results,
      updatedCount,
      checkedCount: managed.length,
    };
  }

  /**
   * Executes the `use_skill` tool safely on behalf of the Agent loop.
   */
  readSkillForTool(params: {
    slug: string;
    file?: string;
    workspaceRoot?: string;
  }): { isError: boolean; summaryLabel: string; outputText: string } {
    const cleanedInput = params.slug.trim().replace(/^\/+/, '');
    const targetLower = cleanedInput.toLowerCase();
    if (!targetLower) {
      return {
        isError: true,
        summaryLabel: '读取 Skill 参数为空',
        outputText: '请提供有效的 slug 参数。',
      };
    }

    const normalizedTarget = sanitizeSkillSlug(targetLower, '');
    const matchesSkill = (s: SkillRecord) =>
      s.slug.toLowerCase() === targetLower ||
      s.name.toLowerCase() === targetLower ||
      (Boolean(normalizedTarget) && s.slug.toLowerCase() === normalizedTarget);

    const allSkills = this.listSkills(params.workspaceRoot);
    const enabledSkills = allSkills.filter((s) => s.enabled);
    const skill = enabledSkills.find(matchesSkill);
    if (!skill) {
      const disabledMatch = allSkills.find((s) => !s.enabled && matchesSkill(s));
      if (disabledMatch) {
        return {
          isError: true,
          summaryLabel: `Skill "${params.slug}" 未启用`,
          outputText: `Skill "${disabledMatch.slug}" 当前处于禁用状态，请先在「设置 → Skills」中启用。`,
        };
      }
      const available = enabledSkills.map((s) => s.slug).join(', ');
      return {
        isError: true,
        summaryLabel: `未找到 Skill "${params.slug}"`,
        outputText: available
          ? `未找到已启用的 Skill "${params.slug}"。当前可用：${available}`
          : `当前未启用任何 Skill。`,
      };
    }

    const rawFile = params.file?.trim();
    if (rawFile) {
      try {
        const abs = resolveInsideSkillDir(skill.installDir, rawFile);
        const fileStat = existsSync(abs) ? statSync(abs) : null;
        if (!fileStat || !fileStat.isFile()) {
          return {
            isError: true,
            summaryLabel: `读取 Skill 附件失败`,
            outputText: `Skill "${skill.slug}" 中不存在参考文件 "${rawFile}"。可用文件：${skill.companionFiles.join(', ') || '(无)'}`,
          };
        }
        if (fileStat.size > MAX_SKILL_TOOL_FILE_BYTES) {
          return {
            isError: true,
            summaryLabel: `读取 Skill 附件失败`,
            outputText: `参考文件 "${rawFile}" 超过 5 MB 大小上限，已拒绝读取。`,
          };
        }
        const content = readFileSync(abs, 'utf-8');
        const clipped =
          content.length > 32_000
            ? `${content.slice(0, 32_000)}\n\n...[已截断 ${content.length - 32_000} 字符]`
            : content;
        return {
          isError: false,
          summaryLabel: `读取 Skill ${skill.slug} · ${rawFile}`,
          outputText: clipped,
        };
      } catch (err) {
        return {
          isError: true,
          summaryLabel: `读取 Skill 附件被拒绝`,
          outputText: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const companionsNote =
      skill.companionFiles.length > 0
        ? `\n\n[Companion files in this skill]: ${skill.companionFiles.join(', ')}`
        : '';

    return {
      isError: false,
      summaryLabel: `加载 Skill「${skill.name}」`,
      outputText: `# Skill: ${skill.name} (/${skill.slug})\n\n${skill.instructions.trim()}${companionsNote}`,
    };
  }
}
