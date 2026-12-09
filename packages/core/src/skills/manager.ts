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
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fetchWithTimeout } from '../shared/http.js';
import {
  parseGitHubSkillUrl,
  parseSkillMarkdown,
  sanitizeSkillSlug,
  serializeSkillMarkdown,
} from './parser.js';
import { CURATED_SKILL_TEMPLATES } from './templates.js';
import type {
  InstallSkillInput,
  SkillInstallResult,
  SkillRecord,
  SkillRemoveResult,
  SkillSourceType,
  SkillUpdateAllResult,
  SkillUpdateResult,
  SkillUserState,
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

function listCompanionFiles(skillDir: string): string[] {
  if (!existsSync(skillDir)) return [];
  const results: string[] = [];

  const walk = (dir: string, depth: number) => {
    if (depth > 4 || results.length >= 60) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (IGNORED_COPY_ENTRIES.has(ent.name)) continue;
      if (ent.name.startsWith('.')) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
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
  const normalizeForCompare = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rootCmp = normalizeForCompare(canonicalRoot);
  const rootPrefix = rootCmp.endsWith(sep) ? rootCmp : `${rootCmp}${sep}`;
  const isInside = (target: string) => {
    const t = normalizeForCompare(target);
    return t === rootCmp || t.startsWith(rootPrefix);
  };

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

/**
 * Pure Node.js local-first Agent Skills manager (zero Electron imports).
 * Handles discovery (managed + workspace), installation (templates / URL / GitHub / local / manual),
 * hash-based updates, inline SKILL.md editing, and safe `use_skill` tool execution.
 */
export class LocalSkillsManager {
  private readonly managedDir: string;
  private readonly statePath: string;
  private readonly fetchImpl: SkillFetchImpl;
  private stateMap: Record<string, SkillUserState>;

  constructor(options: {
    managedDir: string;
    statePath: string;
    fetchImpl?: SkillFetchImpl;
  }) {
    this.managedDir = options.managedDir;
    this.statePath = options.statePath;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    mkdirSync(this.managedDir, { recursive: true });
    this.stateMap = readJsonSafe<Record<string, SkillUserState>>(this.statePath, {});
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
    scope: 'managed' | 'workspace',
    fallbackSlug: string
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
          : meta.sourceType ?? 'manual',
      sourceLocation: meta.sourceLocation,
      installDir: skillDir,
      enabled: userState.enabled,
      activationMode: userState.activationMode,
      contentHash,
      installedAt: meta.installedAt ?? mtimeIso,
      updatedAt: meta.updatedAt ?? mtimeIso,
      templateId: meta.templateId,
      readOnly: scope === 'workspace',
    };
  }

  listSkills(workspaceRoot?: string): SkillRecord[] {
    const records: SkillRecord[] = [];
    const seenIds = new Set<string>();

    // 1. Managed skills (`<userData>/quiet-agent-data/skills/<slug>/SKILL.md`)
    if (existsSync(this.managedDir)) {
      let entries: Dirent[] = [];
      try {
        entries = readdirSync(this.managedDir, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        const rec = this.loadSkillFromDir(join(this.managedDir, ent.name), 'managed', ent.name);
        if (rec && !seenIds.has(rec.id)) {
          seenIds.add(rec.id);
          records.push(rec);
        }
      }
    }

    // 2. Workspace-discovered skills (`.agents/skills` & `.quiet-agent/skills`)
    if (workspaceRoot && existsSync(workspaceRoot)) {
      const workspaceSkillRoots = [
        join(workspaceRoot, '.agents', 'skills'),
        join(workspaceRoot, '.quiet-agent', 'skills'),
      ];
      for (const root of workspaceSkillRoots) {
        if (!existsSync(root)) continue;
        let entries;
        try {
          entries = readdirSync(root, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const ent of entries) {
          if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
          const rec = this.loadSkillFromDir(join(root, ent.name), 'workspace', ent.name);
          if (rec && !seenIds.has(rec.id)) {
            seenIds.add(rec.id);
            records.push(rec);
          }
        }
      }
    }

    return records.sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      if (a.scope !== b.scope) return a.scope === 'managed' ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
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
    return this.loadSkillFromDir(existing.installDir, existing.scope, existing.slug) ?? existing;
  }

  saveSkillMarkdown(skillId: string, rawMarkdown: string): SkillInstallResult {
    const existing = this.listSkills().find((s) => s.id === skillId);
    if (!existing) {
      return { ok: false, message: '未找到对应的 Skill' };
    }
    if (existing.scope !== 'managed' || existing.readOnly) {
      return { ok: false, message: '工作区自动发现的 Skill 为只读，请在项目仓库中直接编辑其 SKILL.md' };
    }
    if (!rawMarkdown.trim()) {
      return { ok: false, message: 'SKILL.md 内容不能为空' };
    }

    const skillMdPath = join(existing.installDir, 'SKILL.md');
    const tmp = `${skillMdPath}.tmp`;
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
      return { ok: false, message: '工作区发现的 Skill 不能直接删除，可通过开关禁用' };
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
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      throw new Error('请输入有效的 http(s) 链接或 GitHub 仓库路径');
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      throw new Error(`不支持的协议：${parsedUrl.protocol}，仅支持 http / https`);
    }

    const gh = parseGitHubSkillUrl(trimmed);
    if (gh) {
      return this.fetchFromGitHub(gh);
    }

    const res = await fetchWithTimeout(
      this.fetchImpl,
      trimmed,
      {
        headers: { Accept: 'text/plain, text/markdown, */*' },
      },
      15_000
    );
    if (!res.ok) {
      throw new Error(`下载失败（HTTP ${res.status}）`);
    }
    const text = await res.text();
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
      const res = await fetchWithTimeout(this.fetchImpl, rawUrl, undefined, 15_000);
      if (!res.ok) {
        throw new Error(`无法拉取 GitHub 文件（HTTP ${res.status}）`);
      }
      const text = await res.text();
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
        const res = await fetchWithTimeout(
          this.fetchImpl,
          apiPath,
          {
            headers: {
              Accept: 'application/vnd.github+json',
              'User-Agent': 'Quiet-Agent',
            },
          },
          15_000
        );
        if (res.ok) {
          const payload = (await res.json()) as GitHubContentEntry | GitHubContentEntry[];
          const entries = Array.isArray(payload) ? payload : [payload];
          const skillEntry = entries.find(
            (e) => e.type === 'file' && e.name.toLowerCase() === 'skill.md' && e.download_url
          );
          if (skillEntry?.download_url) {
            const mdRes = await fetchWithTimeout(this.fetchImpl, skillEntry.download_url, undefined, 15_000);
            if (!mdRes.ok) {
              throw new Error(`下载 SKILL.md 失败（HTTP ${mdRes.status}）`);
            }
            const rawMarkdown = await mdRes.text();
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
                const cRes = await fetchWithTimeout(this.fetchImpl, comp.download_url!, undefined, 15_000);
                if (cRes.ok) {
                  companions.set(comp.name, await cRes.text());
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
      const rawRes = await fetchWithTimeout(this.fetchImpl, rawCandidate, undefined, 15_000);
      if (rawRes.ok) {
        const rawMarkdown = await rawRes.text();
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
        const loaded = this.readLocalSkillSource(input.localPath);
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
        message: '工作区 Skill 直接随项目目录实时读取，无需手动更新',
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
    const targetSlug = params.slug.trim().toLowerCase();
    if (!targetSlug) {
      return {
        isError: true,
        summaryLabel: '读取 Skill 参数为空',
        outputText: '请提供有效的 slug 参数。',
      };
    }

    const enabledSkills = this.listSkills(params.workspaceRoot).filter((s) => s.enabled);
    const skill = enabledSkills.find(
      (s) => s.slug.toLowerCase() === targetSlug || s.name.toLowerCase() === targetSlug
    );
    if (!skill) {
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
        if (!existsSync(abs) || !statSync(abs).isFile()) {
          return {
            isError: true,
            summaryLabel: `读取 Skill 附件失败`,
            outputText: `Skill "${skill.slug}" 中不存在参考文件 "${rawFile}"。可用文件：${skill.companionFiles.join(', ') || '(无)'}`,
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
