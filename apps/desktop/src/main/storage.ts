import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { app, safeStorage } from 'electron';
import {
  buildPresetModelsFromModelsDev,
  buildProviderPresetsFromModelsDev,
  countCompletedConversationTurns,
  DEFAULT_BUILTIN_PROVIDERS,
  DEFAULT_BUILTIN_SEARCH_PROVIDERS,
  DEFAULT_CANVAS_BACKGROUND_SETTINGS,
  DEFAULT_DECISION_MODEL_CONFIG,
  DEFAULT_MCP_TIMEOUT_MS,
  DEFAULT_MODEL_CATALOG,
  DEFAULT_SANDBOX_POLICY,
  DEFAULT_SEARCH_COMMON_OPTIONS,
  DEFAULT_SYSTEM_PROMPT_SETTINGS,
  DEFAULT_TITLE_GENERATION_CONFIG,
  DEFAULT_USER_SETTINGS,
  DEFAULT_WEB_SEARCH_SETTINGS,
  enrichModelWithModelsDev,
  normalizeCanvasBackgroundSettings,
  normalizeSystemPromptSettings,
  repairInterruptedHistory,
  sanitizeMcpSlug,
  type ApprovalRule,
  type ArtifactDoc,
  type CanvasBackgroundAsset,
  type Conversation,
  type ConversationItem,
  type ConversationTitleSource,
  type McpServerConfig,
  type ModelDefinition,
  type ModelsDevProviderPreset,
  type ModelsDevSnapshot,
  type ProviderConfig,
  type ProviderId,
  type SaveCanvasBackgroundInput,
  type SaveMcpServerInput,
  type SaveSearchProviderInput,
  type SearchProviderConfig,
  type SearchProviderCredentials,
  type UserSettings,
  type WorkspaceProject,
} from '@quiet-agent/core';

interface WorkspaceSnapshot {
  schemaVersion?: number;
  projects: WorkspaceProject[];
  conversations: Conversation[];
  itemsByConv: Record<string, ConversationItem[]>;
  artifactsByConv: Record<string, ArtifactDoc[]>;
}

interface SecretEnvelope {
  encrypted: boolean;
  value: string;
}

const DEFAULT_PROVIDERS: ProviderConfig[] = [
  ...DEFAULT_BUILTIN_PROVIDERS,
  {
    id: 'fixture',
    name: '本地回放夹具',
    protocol: 'fixture',
    authMode: 'none',
    enabled: true,
    hasStoredSecret: true,
  },
];

export function providerRequiresSecret(
  provider: Pick<ProviderConfig, 'protocol' | 'authMode'>
): boolean {
  return provider.protocol !== 'fixture' && provider.authMode !== 'none';
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isArrayValue<T = unknown>(val: unknown): val is T[] {
  return Array.isArray(val);
}

function isWorkspaceSnapshot(val: unknown): val is WorkspaceSnapshot {
  if (!isPlainRecord(val)) return false;
  return (
    Array.isArray(val.projects) &&
    Array.isArray(val.conversations) &&
    isPlainRecord(val.itemsByConv) &&
    isPlainRecord(val.artifactsByConv)
  );
}

function renameSyncWithRetry(src: string, dst: string, maxAttempts = 5): void {
  let attempt = 0;
  while (true) {
    try {
      renameSync(src, dst);
      return;
    } catch (err: unknown) {
      attempt++;
      const code = (err as NodeJS.ErrnoException).code;
      if (
        attempt < maxAttempts &&
        (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
      ) {
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * attempt);
        } catch {
          const start = Date.now();
          while (Date.now() - start < 25 * attempt) {
            // busy wait fallback
          }
        }
        continue;
      }
      throw err;
    }
  }
}

async function renameAsyncWithRetry(src: string, dst: string, maxAttempts = 5): Promise<void> {
  let attempt = 0;
  while (true) {
    try {
      await rename(src, dst);
      return;
    } catch (err: unknown) {
      attempt++;
      const code = (err as NodeJS.ErrnoException).code;
      if (
        attempt < maxAttempts &&
        (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
      ) {
        await new Promise((resolve) => setTimeout(resolve, 30 * attempt));
        continue;
      }
      throw err;
    }
  }
}

function atomicWriteJson(
  filePath: string,
  data: unknown,
  options?: { mode?: number }
): void {
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), {
    encoding: 'utf-8',
    ...(options?.mode !== undefined ? { mode: options.mode } : {}),
  });
  renameSyncWithRetry(tmp, filePath);
}

/**
 * Strips bulky inline base64 images from persisted `tool_result` items (e.g. on-demand rendered
 * PDF pages that are already cached on disk under `documents/<docId>/pages/`).
 * Prevents `workspace.json` from bloating to tens of megabytes and stalling IPC / serialization.
 */
function sanitizeItemForPersistence(item: ConversationItem): ConversationItem {
  if (item.type === 'tool_result' && item.images && item.images.length > 0) {
    const { images: _dropped, ...rest } = item;
    return rest;
  }
  return item;
}

function readJsonSafe<T>(
  filePath: string,
  fallback: T,
  validate?: (val: unknown) => val is T
): T {
  try {
    if (!existsSync(filePath)) return fallback;
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
    if (validate && !validate(parsed)) {
      throw new Error(`Invalid schema shape in ${basename(filePath)}`);
    }
    return parsed as T;
  } catch (err) {
    console.error(`[storage] Failed to read/parse JSON (${filePath}):`, err);
    try {
      if (existsSync(filePath)) {
        copyFileSync(filePath, `${filePath}.corrupt.${Date.now()}.bak`);
      }
    } catch {
      // Ignore backup copy errors
    }
    return fallback;
  }
}

/** Detects current git branch from `.git/HEAD` without spawning a subprocess. */
export function detectLocalGitBranch(rootPath?: string): string | undefined {
  if (!rootPath) return undefined;
  try {
    const headPath = join(rootPath, '.git', 'HEAD');
    if (!existsSync(headPath)) return undefined;
    const raw = readFileSync(headPath, 'utf-8').trim();
    if (raw.startsWith('ref: refs/heads/')) {
      return raw.slice('ref: refs/heads/'.length);
    }
    return raw.slice(0, 7);
  } catch {
    return undefined;
  }
}

const MAX_WALLPAPER_BYTES = 20 * 1024 * 1024; // 20 MB ceiling

const WALLPAPER_EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
};

const WALLPAPER_MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/gif': '.gif',
};

function resolveWallpaperFormat(
  fileName: string,
  mimeType?: string
): { ext: string; mimeType: string } | null {
  const cleanMime = mimeType?.trim().toLowerCase() ?? '';
  if (cleanMime && WALLPAPER_MIME_TO_EXT[cleanMime]) {
    const ext = WALLPAPER_MIME_TO_EXT[cleanMime]!;
    return { ext, mimeType: WALLPAPER_EXT_TO_MIME[ext]! };
  }
  const ext = extname(fileName).toLowerCase();
  if (ext && WALLPAPER_EXT_TO_MIME[ext]) {
    return { ext: ext === '.jpeg' ? '.jpg' : ext, mimeType: WALLPAPER_EXT_TO_MIME[ext]! };
  }
  return null;
}

/**
 * Local-first persistence + OS Keychain encrypted secret store (Electron safeStorage).
 * Raw API keys NEVER leave the Main process or get serialized into renderer state.
 */
export class LocalHarnessStorage {
  private readonly dir: string;
  private readonly wallpapersDir: string;
  private readonly settingsPath: string;
  private readonly providersPath: string;
  private readonly searchProvidersPath: string;
  private readonly secretsPath: string;
  private readonly modelsPath: string;
  private readonly modelsDevPath: string;
  private readonly mcpServersPath: string;
  private readonly workspacePath: string;

  private settings: UserSettings;
  private providers: ProviderConfig[];
  private searchProviders: SearchProviderConfig[];
  private secrets: Record<string, SecretEnvelope>;
  private models: ModelDefinition[];
  private modelsDev: ModelsDevSnapshot | null;
  private mcpServers: McpServerConfig[];
  private workspace: WorkspaceSnapshot;
  private workspaceDirty = false;
  private workspaceWriteGen = 0;
  private workspacePersistedGen = 0;
  private workspaceSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private workspaceSaveDueAt = 0;
  private workspaceWriteInFlight: Promise<void> | null = null;
  private readonly conversationRevisions = new Map<string, number>();
  private warnedNoKeychain = false;

  constructor() {
    this.dir = join(app.getPath('userData'), 'quiet-agent-data');
    this.wallpapersDir = join(this.dir, 'wallpapers');
    mkdirSync(this.dir, { recursive: true });
    mkdirSync(this.wallpapersDir, { recursive: true });

    this.settingsPath = join(this.dir, 'settings.json');
    this.providersPath = join(this.dir, 'providers.json');
    this.searchProvidersPath = join(this.dir, 'search-providers.json');
    this.secretsPath = join(this.dir, 'secrets.enc.json');
    this.modelsPath = join(this.dir, 'models.json');
    this.modelsDevPath = join(this.dir, 'models-dev.json');
    this.mcpServersPath = join(this.dir, 'mcp-servers.json');
    this.workspacePath = join(this.dir, 'workspace.json');

    const storedSettings = readJsonSafe<Partial<UserSettings>>(
      this.settingsPath,
      {},
      isPlainRecord as (val: unknown) => val is Partial<UserSettings>
    );
    this.settings = {
      ...DEFAULT_USER_SETTINGS,
      ...storedSettings,
      autoPanguSpacing:
        typeof storedSettings.autoPanguSpacing === 'boolean'
          ? storedSettings.autoPanguSpacing
          : DEFAULT_USER_SETTINGS.autoPanguSpacing,
      sandbox: {
        ...DEFAULT_SANDBOX_POLICY,
        ...(storedSettings.sandbox ?? {}),
      },
      decisionModel: {
        ...DEFAULT_DECISION_MODEL_CONFIG,
        ...(storedSettings.decisionModel ?? {}),
      },
      approvalRules: Array.isArray(storedSettings.approvalRules)
        ? storedSettings.approvalRules
        : [],
      linkOpenPolicy: storedSettings.linkOpenPolicy ?? DEFAULT_USER_SETTINGS.linkOpenPolicy,
      trustedLinkDomains: Array.isArray(storedSettings.trustedLinkDomains)
        ? storedSettings.trustedLinkDomains
        : [],
      webSearch: {
        ...DEFAULT_WEB_SEARCH_SETTINGS,
        ...(storedSettings.webSearch ?? {}),
        commonOptions: {
          ...DEFAULT_SEARCH_COMMON_OPTIONS,
          ...(storedSettings.webSearch?.commonOptions ?? {}),
        },
      },
      titleGeneration: {
        ...DEFAULT_TITLE_GENERATION_CONFIG,
        ...(storedSettings.titleGeneration ?? {}),
      },
      systemPrompts: normalizeSystemPromptSettings(storedSettings.systemPrompts),
      canvasBackground: normalizeCanvasBackgroundSettings(storedSettings.canvasBackground),
    };
    this.secrets = readJsonSafe<Record<string, SecretEnvelope>>(
      this.secretsPath,
      {},
      isPlainRecord as (val: unknown) => val is Record<string, SecretEnvelope>
    );
    const storedProviders = readJsonSafe<ProviderConfig[]>(
      this.providersPath,
      DEFAULT_PROVIDERS,
      isArrayValue<ProviderConfig>
    );
    const existingProviderIds = new Set(storedProviders.map((p) => p.id));
    const missingDefaults = DEFAULT_PROVIDERS.filter((p) => !existingProviderIds.has(p.id));
    const mergedProviders = [...storedProviders, ...missingDefaults];

    this.providers = mergedProviders.map((p) => ({
      ...p,
      hasStoredSecret: !providerRequiresSecret(p)
        ? true
        : Boolean(this.secrets[p.id]?.value),
    }));
    if (missingDefaults.length > 0) {
      atomicWriteJson(this.providersPath, this.providers);
    }

    const storedSearchProviders = readJsonSafe<SearchProviderConfig[]>(
      this.searchProvidersPath,
      DEFAULT_BUILTIN_SEARCH_PROVIDERS,
      isArrayValue<SearchProviderConfig>
    );
    const existingSearchIds = new Set(storedSearchProviders.map((p) => p.id));
    const missingSearchDefaults = DEFAULT_BUILTIN_SEARCH_PROVIDERS.filter(
      (p) => !existingSearchIds.has(p.id)
    );
    const mergedSearchProviders = [...storedSearchProviders, ...missingSearchDefaults];
    this.searchProviders = mergedSearchProviders.map((p) => ({
      ...p,
      hasStoredSecret: !p.requiresApiKey ? true : Boolean(this.secrets[`search:${p.id}`]?.value),
      hasStoredPassword:
        p.type === 'searxng' ? Boolean(this.secrets[`search:${p.id}:password`]?.value) : undefined,
    }));
    if (missingSearchDefaults.length > 0 || !existsSync(this.searchProvidersPath)) {
      atomicWriteJson(this.searchProvidersPath, this.searchProviders);
    }

    this.modelsDev = readJsonSafe<ModelsDevSnapshot | null>(
      this.modelsDevPath,
      null,
      (v): v is ModelsDevSnapshot | null => v === null || isPlainRecord(v)
    );
    this.mcpServers = readJsonSafe<McpServerConfig[]>(
      this.mcpServersPath,
      [],
      isArrayValue<McpServerConfig>
    ).map((srv) => ({
      ...srv,
      slug: sanitizeMcpSlug(srv.slug || srv.name),
      disabledTools: Array.isArray(srv.disabledTools) ? srv.disabledTools : [],
      secretEnvKeys: this.collectMcpSecretKeys(srv.id, 'env'),
      secretHeaderKeys: this.collectMcpSecretKeys(srv.id, 'header'),
    }));
    this.models = readJsonSafe<ModelDefinition[]>(
      this.modelsPath,
      DEFAULT_MODEL_CATALOG.map((m) => ({ ...m, enabled: true, source: 'builtin' as const })),
      isArrayValue<ModelDefinition>
    );

    if (missingDefaults.length > 0 && this.modelsDev) {
      let seededAny = false;
      for (const p of missingDefaults) {
        if (p.protocol === 'fixture') continue;
        if (this.models.some((m) => m.providerId === p.id)) continue;
        const presets = buildPresetModelsFromModelsDev(p, this.modelsDev, 24);
        if (presets.length > 0) {
          this.models.push(...presets.map((m, i) => ({ ...m, enabled: i < 3 })));
          seededAny = true;
        }
      }
      if (seededAny) {
        atomicWriteJson(this.modelsPath, this.models);
      }
    }

    const now = new Date().toISOString();
    const emptyWorkspace: WorkspaceSnapshot = {
      schemaVersion: 2,
      projects: [
        {
          id: 'default',
          name: '默认工作区',
          shortName: '默认工作区',
          createdAt: now,
          updatedAt: now,
        },
      ],
      conversations: [],
      itemsByConv: {},
      artifactsByConv: {},
    };
    const loadedWorkspace = readJsonSafe<WorkspaceSnapshot>(
      this.workspacePath,
      emptyWorkspace,
      isWorkspaceSnapshot
    );
    // Automatically clear legacy v1 mock seed data (`sinan` / `conv-sinan-spec`) on upgrade
    if ((loadedWorkspace.schemaVersion ?? 1) < 2) {
      this.workspace = emptyWorkspace;
      this.scheduleWorkspaceSave(0);
    } else {
      // Strip any legacy persisted base64 images inside `tool_result` items AND self-heal any
      // dangling tool calls / non-terminal streaming items left behind by prior crashes or force-quits.
      let repairedAnyConv = false;
      for (const [convId, items] of Object.entries(loadedWorkspace.itemsByConv ?? {})) {
        if (!Array.isArray(items)) continue;
        let convChanged = false;
        const cleaned = items.map((it) => {
          const next = sanitizeItemForPersistence(it);
          if (next !== it) convChanged = true;
          return next;
        });
        const repaired = repairInterruptedHistory(cleaned, {
          reason: '工具调用因上次会话异常中断而未完成执行。',
          status: 'cancelled',
        });
        if (convChanged || repaired.changed) {
          loadedWorkspace.itemsByConv[convId] = repaired.items;
          repairedAnyConv = true;
        }
      }
      this.workspace = loadedWorkspace;
      if (repairedAnyConv) {
        this.scheduleWorkspaceSave(50);
      }
    }
  }

  /**
   * Schedules an asynchronous, serialized, compact JSON write of `workspace.json`
   * so high-frequency streaming updates never block the Electron Main event loop.
   */
  private scheduleWorkspaceSave(delayMs = 450): void {
    this.workspaceDirty = true;
    this.workspaceWriteGen += 1;
    if (delayMs <= 0) {
      if (this.workspaceSaveTimer) {
        clearTimeout(this.workspaceSaveTimer);
        this.workspaceSaveTimer = null;
        this.workspaceSaveDueAt = 0;
      }
      void this.flushWorkspaceAsync();
      return;
    }
    const nextDue = Date.now() + delayMs;
    if (this.workspaceSaveTimer && nextDue < this.workspaceSaveDueAt) {
      clearTimeout(this.workspaceSaveTimer);
      this.workspaceSaveTimer = null;
    }
    if (!this.workspaceSaveTimer) {
      this.workspaceSaveDueAt = nextDue;
      this.workspaceSaveTimer = setTimeout(() => {
        this.workspaceSaveTimer = null;
        this.workspaceSaveDueAt = 0;
        void this.flushWorkspaceAsync();
      }, delayMs);
    }
  }

  async flushWorkspaceAsync(): Promise<void> {
    if (this.workspaceSaveTimer) {
      clearTimeout(this.workspaceSaveTimer);
      this.workspaceSaveTimer = null;
      this.workspaceSaveDueAt = 0;
    }
    if (this.workspaceWriteInFlight) {
      await this.workspaceWriteInFlight;
      if (this.workspaceDirty || this.workspacePersistedGen < this.workspaceWriteGen) {
        await this.flushWorkspaceAsync();
      }
      return;
    }
    if (!this.workspaceDirty && this.workspacePersistedGen >= this.workspaceWriteGen) return;

    const task = (async () => {
      while (this.workspaceDirty || this.workspacePersistedGen < this.workspaceWriteGen) {
        const targetGen = this.workspaceWriteGen;
        this.workspaceDirty = false;
        const payload = JSON.stringify(this.workspace);
        const tmp = `${this.workspacePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
        try {
          await writeFile(tmp, payload, 'utf-8');
          if (targetGen <= this.workspacePersistedGen) {
            await unlink(tmp).catch(() => {});
            break;
          }
          await renameAsyncWithRetry(tmp, this.workspacePath);
          this.workspacePersistedGen = Math.max(this.workspacePersistedGen, targetGen);
        } catch (err) {
          console.error('[storage] flushWorkspaceAsync failed:', err);
          await unlink(tmp).catch(() => {});
          this.workspaceDirty = true;
          this.scheduleWorkspaceSave(3_000);
          break;
        }
      }
    })().finally(() => {
      this.workspaceWriteInFlight = null;
    });

    this.workspaceWriteInFlight = task;
    await task;
  }

  flushWorkspaceSync(): void {
    if (this.workspaceSaveTimer) {
      clearTimeout(this.workspaceSaveTimer);
      this.workspaceSaveTimer = null;
      this.workspaceSaveDueAt = 0;
    }
    if (!this.workspaceDirty && this.workspacePersistedGen >= this.workspaceWriteGen) return;
    const targetGen = this.workspaceWriteGen;
    this.workspaceDirty = false;
    const tmp = `${this.workspacePath}.${process.pid}.${randomUUID().slice(0, 8)}.sync.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(this.workspace), 'utf-8');
      renameSyncWithRetry(tmp, this.workspacePath);
      this.workspacePersistedGen = Math.max(this.workspacePersistedGen, targetGen);
    } catch (err) {
      console.error('[storage] flushWorkspaceSync failed:', err);
      try {
        unlinkSync(tmp);
      } catch {
        // Ignore cleanup failure
      }
      this.workspaceDirty = true;
    }
  }

  getSettings(): UserSettings {
    return this.settings;
  }

  updateSettings(patch: Partial<UserSettings>): UserSettings {
    this.settings = {
      ...this.settings,
      ...patch,
      sandbox: patch.sandbox
        ? { ...this.settings.sandbox, ...patch.sandbox }
        : this.settings.sandbox,
      decisionModel: patch.decisionModel
        ? { ...this.settings.decisionModel, ...patch.decisionModel }
        : this.settings.decisionModel,
      approvalRules: patch.approvalRules ?? this.settings.approvalRules,
      webSearch: patch.webSearch
        ? {
            ...this.settings.webSearch,
            ...patch.webSearch,
            commonOptions: patch.webSearch.commonOptions
              ? {
                  ...this.settings.webSearch.commonOptions,
                  ...patch.webSearch.commonOptions,
                }
              : this.settings.webSearch.commonOptions,
          }
        : this.settings.webSearch,
      titleGeneration: patch.titleGeneration
        ? {
            ...DEFAULT_TITLE_GENERATION_CONFIG,
            ...this.settings.titleGeneration,
            ...patch.titleGeneration,
          }
        : this.settings.titleGeneration,
      systemPrompts: patch.systemPrompts
        ? normalizeSystemPromptSettings({
            ...DEFAULT_SYSTEM_PROMPT_SETTINGS,
            ...this.settings.systemPrompts,
            ...patch.systemPrompts,
            overrides:
              patch.systemPrompts.overrides !== undefined
                ? patch.systemPrompts.overrides
                : this.settings.systemPrompts.overrides,
            presets:
              patch.systemPrompts.presets !== undefined
                ? patch.systemPrompts.presets
                : this.settings.systemPrompts.presets,
          })
        : this.settings.systemPrompts,
      canvasBackground: patch.canvasBackground
        ? normalizeCanvasBackgroundSettings({
            ...DEFAULT_CANVAS_BACKGROUND_SETTINGS,
            ...this.settings.canvasBackground,
            ...patch.canvasBackground,
          })
        : this.settings.canvasBackground,
    };
    atomicWriteJson(this.settingsPath, this.settings);
    return this.settings;
  }

  private cleanupWallpaperFiles(keepFileName?: string | null): void {
    try {
      const entries = readdirSync(this.wallpapersDir);
      for (const entry of entries) {
        if (keepFileName && entry === keepFileName) continue;
        if (entry.startsWith('canvas-bg')) {
          try {
            unlinkSync(join(this.wallpapersDir, entry));
          } catch {
            // Best-effort cleanup
          }
        }
      }
    } catch {
      // Ignore missing directory
    }
  }

  saveCanvasBackgroundFromPath(sourcePath: string): {
    settings: UserSettings;
    asset: CanvasBackgroundAsset;
  } {
    const label = basename(sourcePath);
    const st = statSync(sourcePath);
    if (st.size === 0) {
      throw new Error('图片内容为空');
    }
    if (st.size > MAX_WALLPAPER_BYTES) {
      throw new Error('图片过大（请控制在 20 MB 以内）');
    }
    const bytes = readFileSync(sourcePath);
    return this.saveCanvasBackgroundFromBytes({
      fileName: label,
      bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    });
  }

  saveCanvasBackgroundFromBytes(input: SaveCanvasBackgroundInput): {
    settings: UserSettings;
    asset: CanvasBackgroundAsset;
  } {
    const rawBytes =
      input.bytes instanceof Uint8Array ? input.bytes : new Uint8Array(input.bytes);
    if (rawBytes.byteLength === 0) {
      throw new Error('图片内容为空');
    }
    if (rawBytes.byteLength > MAX_WALLPAPER_BYTES) {
      throw new Error('图片过大（请控制在 20 MB 以内）');
    }
    const fmt = resolveWallpaperFormat(input.fileName, input.mimeType);
    if (!fmt) {
      throw new Error('仅支持 PNG、JPG、WebP、AVIF 或 GIF 格式图片');
    }

    mkdirSync(this.wallpapersDir, { recursive: true });
    const managedName = `canvas-bg-${randomUUID().slice(0, 12)}${fmt.ext}`;
    const targetPath = join(this.wallpapersDir, managedName);
    const tmpPath = `${targetPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmpPath, Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength));
    renameSyncWithRetry(tmpPath, targetPath);
    this.cleanupWallpaperFiles(managedName);

    const displayLabel = basename(input.fileName).trim() || managedName;
    const settings = this.updateSettings({
      canvasBackground: {
        ...this.settings.canvasBackground,
        enabled: true,
        imageFileName: managedName,
        imageLabel: displayLabel,
      },
    });
    return {
      settings,
      asset: {
        fileName: managedName,
        mimeType: fmt.mimeType,
        bytes: rawBytes,
      },
    };
  }

  getCanvasBackgroundAsset(): CanvasBackgroundAsset | null {
    const fileName = this.settings.canvasBackground.imageFileName;
    if (!fileName || /[/\\]/.test(fileName) || fileName.includes('..')) {
      return null;
    }
    const targetPath = join(this.wallpapersDir, fileName);
    if (!existsSync(targetPath)) {
      return null;
    }
    const fmt = resolveWallpaperFormat(fileName);
    if (!fmt) return null;
    try {
      const buf = readFileSync(targetPath);
      return {
        fileName,
        mimeType: fmt.mimeType,
        bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      };
    } catch {
      return null;
    }
  }

  clearCanvasBackground(): UserSettings {
    this.cleanupWallpaperFiles(null);
    return this.updateSettings({
      canvasBackground: {
        ...this.settings.canvasBackground,
        enabled: false,
        imageFileName: null,
        imageLabel: null,
      },
    });
  }

  addApprovalRule(rule: ApprovalRule): UserSettings {
    const exists = this.settings.approvalRules.some(
      (r) =>
        r.action === rule.action &&
        r.toolName === rule.toolName &&
        (r.pattern ?? '') === (rule.pattern ?? '')
    );
    if (exists) return this.settings;
    this.settings = {
      ...this.settings,
      approvalRules: [rule, ...this.settings.approvalRules],
    };
    atomicWriteJson(this.settingsPath, this.settings);
    return this.settings;
  }

  listProviders(): ProviderConfig[] {
    return this.providers;
  }

  saveProvider(input: Omit<ProviderConfig, 'hasStoredSecret'> & { apiKey?: string }): ProviderConfig {
    if (input.apiKey && input.apiKey.trim().length > 0) {
      this.setSecret(input.id, input.apiKey.trim());
    }

    const hasStoredSecret = !providerRequiresSecret(input)
      ? true
      : Boolean(this.secrets[input.id]?.value);

    const nextConfig: ProviderConfig = {
      id: input.id,
      name: input.name,
      protocol: input.protocol,
      authMode: input.authMode,
      baseUrl: input.baseUrl,
      enabled: input.enabled,
      customHeaders: input.customHeaders,
      isCustom: input.isCustom,
      lastSyncedAt: input.lastSyncedAt,
      lastLatencyMs: input.lastLatencyMs,
      hasStoredSecret,
    };

    const idx = this.providers.findIndex((p) => p.id === input.id);
    const isNewProvider = idx === -1;
    if (isNewProvider) {
      this.providers.push(nextConfig);
    } else {
      this.providers[idx] = { ...this.providers[idx], ...nextConfig };
    }

    atomicWriteJson(this.providersPath, this.providers);
    const saved = this.providers[isNewProvider ? this.providers.length - 1 : idx]!;

    // Seed presets from cached models.dev snapshot immediately for newly added custom providers
    if (isNewProvider && this.modelsDev && saved.protocol !== 'fixture') {
      const presets = buildPresetModelsFromModelsDev(saved, this.modelsDev, 24);
      if (presets.length > 0) {
        const seeded = presets.map((m, i) => ({ ...m, enabled: i < 3 }));
        this.models = [...this.models, ...seeded];
        atomicWriteJson(this.modelsPath, this.models);
      }
    }

    return saved;
  }

  deleteProvider(providerId: ProviderId): void {
    const target = this.providers.find((p) => p.id === providerId);
    if (!target || target.protocol === 'fixture') {
      return;
    }
    this.providers = this.providers.filter((p) => p.id !== providerId);
    delete this.secrets[providerId];
    this.models = this.models.filter((m) => m.providerId !== providerId);
    atomicWriteJson(this.providersPath, this.providers);
    this.persistSecrets();
    atomicWriteJson(this.modelsPath, this.models);
  }

  listModels(): ModelDefinition[] {
    return this.models;
  }

  getModelsDevSnapshot(): ModelsDevSnapshot | null {
    return this.modelsDev;
  }

  isModelsDevStale(maxAgeMs = 24 * 60 * 60 * 1000): boolean {
    if (!this.modelsDev?.fetchedAt) return true;
    const age = Date.now() - Date.parse(this.modelsDev.fetchedAt);
    return !Number.isFinite(age) || age > maxAgeMs;
  }

  listModelsDevPresets(): { fetchedAt?: string; presets: ModelsDevProviderPreset[] } {
    return {
      fetchedAt: this.modelsDev?.fetchedAt,
      presets: buildProviderPresetsFromModelsDev(this.modelsDev),
    };
  }

  applyModelsDevSnapshot(snapshot: ModelsDevSnapshot): {
    models: ModelDefinition[];
    presets: ModelsDevProviderPreset[];
  } {
    this.modelsDev = snapshot;
    atomicWriteJson(this.modelsDevPath, snapshot);

    const nextModels: ModelDefinition[] = [];
    const handledProviders = new Set<string>();

    for (const provider of this.providers) {
      handledProviders.add(provider.id);
      const existing = this.models.filter((m) => m.providerId === provider.id);

      if (provider.protocol === 'fixture') {
        nextModels.push(...existing);
        continue;
      }

      const hasRemote = existing.some((m) => m.source === 'remote');
      if (hasRemote) {
        // Keep user-synced cloud models intact, only enrich metadata from models.dev
        nextModels.push(...existing.map((m) => enrichModelWithModelsDev(m, provider, snapshot)));
        continue;
      }

      const presetList = buildPresetModelsFromModelsDev(provider, snapshot, 24);
      if (presetList.length === 0) {
        nextModels.push(...existing);
        continue;
      }

      const existingById = new Map(existing.map((m) => [m.id, m]));
      const manualModels = existing.filter((m) => m.source === 'manual');
      const hadModelsDevBefore = existing.some((m) => m.source === 'models.dev');

      const shouldSeedDefaultEnabled =
        !hadModelsDevBefore &&
        (provider.hasStoredSecret ||
          ['openai', 'anthropic', 'google', 'deepseek'].includes(provider.id));

      const merged = presetList.map((pm, idx): ModelDefinition => {
        const prev = existingById.get(pm.id);
        return {
          ...pm,
          enabled: prev ? prev.enabled : shouldSeedDefaultEnabled && idx < 3,
          pinned: prev?.pinned ?? false,
          defaultEffort: prev?.defaultEffort !== undefined ? prev.defaultEffort : pm.defaultEffort,
          source: 'models.dev',
        };
      });

      // Only ensure top 3 enabled on initial migration for configured/core providers
      if (shouldSeedDefaultEnabled && !merged.some((m) => m.enabled)) {
        for (let i = 0; i < Math.min(3, merged.length); i++) {
          merged[i] = { ...merged[i]!, enabled: true };
        }
      }

      const presetIds = new Set(merged.map((m) => m.id));
      const keptManual = manualModels.filter((m) => !presetIds.has(m.id));
      nextModels.push(...keptManual, ...merged);
    }

    // Preserve models belonging to any unreferenced provider IDs
    for (const m of this.models) {
      if (!handledProviders.has(m.providerId)) {
        nextModels.push(m);
      }
    }

    this.models = nextModels;
    atomicWriteJson(this.modelsPath, this.models);
    return {
      models: this.models,
      presets: buildProviderPresetsFromModelsDev(snapshot),
    };
  }

  mergeSyncedProviderModels(
    providerId: ProviderId,
    remoteModels: ModelDefinition[],
    latencyMs: number
  ): ModelDefinition[] {
    const provider = this.providers.find((p) => p.id === providerId);
    if (!provider) {
      return this.models;
    }
    const existingForProvider = this.models.filter((m) => m.providerId === providerId);
    const existingById = new Map(existingForProvider.map((m) => [m.id, m]));
    const manualModels = existingForProvider.filter((m) => m.source === 'manual');
    const hadAnyEnabled = existingForProvider.some((m) => m.enabled && m.source === 'remote');

    const mergedRemote = remoteModels.map((rawModel, idx): ModelDefinition => {
      const rm = provider ? enrichModelWithModelsDev(rawModel, provider, this.modelsDev) : rawModel;
      const prev = existingById.get(rm.id);
      return {
        ...rm,
        enabled: prev ? prev.enabled : !hadAnyEnabled && idx < 3,
        pinned: prev?.pinned ?? false,
        defaultEffort: prev?.defaultEffort !== undefined ? prev.defaultEffort : rm.defaultEffort,
        source: 'remote',
      };
    });

    const remoteIds = new Set(mergedRemote.map((m) => m.id));
    const keptManual = manualModels.filter((m) => !remoteIds.has(m.id));
    const others = this.models.filter((m) => m.providerId !== providerId);

    this.models = [...others, ...keptManual, ...mergedRemote];
    atomicWriteJson(this.modelsPath, this.models);

    this.providers = this.providers.map((p) =>
      p.id === providerId
        ? { ...p, lastSyncedAt: new Date().toISOString(), lastLatencyMs: latencyMs }
        : p
    );
    atomicWriteJson(this.providersPath, this.providers);
    return this.models;
  }

  setModelEnabled(providerId: ProviderId, modelId: string, enabled: boolean): ModelDefinition[] {
    this.models = this.models.map((m) =>
      m.providerId === providerId && m.id === modelId ? { ...m, enabled } : m
    );
    atomicWriteJson(this.modelsPath, this.models);
    return this.models;
  }

  addManualModel(model: ModelDefinition): ModelDefinition[] {
    const existsIdx = this.models.findIndex(
      (m) => m.providerId === model.providerId && m.id === model.id
    );
    const entry: ModelDefinition = { ...model, enabled: true, source: 'manual' };
    if (existsIdx >= 0) {
      this.models[existsIdx] = entry;
    } else {
      this.models = [entry, ...this.models];
    }
    atomicWriteJson(this.modelsPath, this.models);
    return this.models;
  }

  removeModel(providerId: ProviderId, modelId: string): ModelDefinition[] {
    this.models = this.models.filter((m) => !(m.providerId === providerId && m.id === modelId));
    atomicWriteJson(this.modelsPath, this.models);
    return this.models;
  }

  deleteSecret(providerId: ProviderId): void {
    delete this.secrets[providerId];
    this.persistSecrets();
    this.providers = this.providers.map((p) =>
      p.id === providerId ? { ...p, hasStoredSecret: !providerRequiresSecret(p) } : p
    );
    atomicWriteJson(this.providersPath, this.providers);
  }

  listSearchProviders(): SearchProviderConfig[] {
    return this.searchProviders;
  }

  saveSearchProvider(input: SaveSearchProviderInput): SearchProviderConfig {
    const secretKey = `search:${input.id}`;
    const passwordKey = `search:${input.id}:password`;
    if (input.apiKey && input.apiKey.trim().length > 0) {
      this.setSecret(secretKey, input.apiKey.trim());
    }
    if (input.type === 'searxng' && input.password !== undefined) {
      if (input.password.trim().length > 0) {
        this.setSecret(passwordKey, input.password.trim());
      } else {
        delete this.secrets[passwordKey];
        this.persistSecrets();
      }
    }

    const hasStoredSecret = !input.requiresApiKey
      ? true
      : Boolean(this.secrets[secretKey]?.value);
    const hasStoredPassword =
      input.type === 'searxng' ? Boolean(this.secrets[passwordKey]?.value) : undefined;

    const nextConfig: SearchProviderConfig = {
      id: input.id,
      type: input.type,
      name: input.name,
      enabled: input.enabled,
      requiresApiKey: input.requiresApiKey,
      supportsScrape: input.supportsScrape,
      options: { ...input.options },
      lastTestedAt: input.lastTestedAt,
      lastLatencyMs: input.lastLatencyMs,
      hasStoredSecret,
      hasStoredPassword,
    };

    const idx = this.searchProviders.findIndex((p) => p.id === input.id);
    if (idx === -1) {
      this.searchProviders.push(nextConfig);
    } else {
      this.searchProviders[idx] = { ...this.searchProviders[idx], ...nextConfig };
    }
    atomicWriteJson(this.searchProvidersPath, this.searchProviders);
    return this.searchProviders[idx === -1 ? this.searchProviders.length - 1 : idx]!;
  }

  deleteSearchProviderSecret(providerId: string): SearchProviderConfig | null {
    delete this.secrets[`search:${providerId}`];
    delete this.secrets[`search:${providerId}:password`];
    this.persistSecrets();
    let updated: SearchProviderConfig | null = null;
    this.searchProviders = this.searchProviders.map((p) => {
      if (p.id !== providerId) return p;
      updated = {
        ...p,
        hasStoredSecret: !p.requiresApiKey,
        hasStoredPassword: p.type === 'searxng' ? false : undefined,
      };
      return updated;
    });
    atomicWriteJson(this.searchProvidersPath, this.searchProviders);
    return updated;
  }

  getSearchProviderCredentials(providerId: string): SearchProviderCredentials {
    return {
      apiKey: this.getDecryptedApiKey(`search:${providerId}`),
      password: this.getDecryptedApiKey(`search:${providerId}:password`),
    };
  }

  recordSearchProviderTest(providerId: string, latencyMs: number): void {
    this.searchProviders = this.searchProviders.map((p) =>
      p.id === providerId
        ? { ...p, lastTestedAt: new Date().toISOString(), lastLatencyMs: latencyMs }
        : p
    );
    atomicWriteJson(this.searchProvidersPath, this.searchProviders);
  }

  private persistSecrets(): void {
    atomicWriteJson(this.secretsPath, this.secrets, { mode: 0o600 });
  }

  getDecryptedApiKey(providerId: ProviderId): string | undefined {
    const entry = this.secrets[providerId];
    if (!entry?.value) return undefined;
    if (!entry.encrypted) return entry.value;
    try {
      if (safeStorage.isEncryptionAvailable()) {
        return safeStorage.decryptString(Buffer.from(entry.value, 'base64'));
      }
      console.warn('[storage] safeStorage decryption unavailable for secret:', providerId);
    } catch (err) {
      console.warn('[storage] Failed to decrypt secret for:', providerId, err);
      return undefined;
    }
    return undefined;
  }

  private setSecret(
    providerId: ProviderId,
    rawKey: string,
    options?: { skipPersist?: boolean }
  ): void {
    if (safeStorage.isEncryptionAvailable()) {
      const cipher = safeStorage.encryptString(rawKey).toString('base64');
      this.secrets[providerId] = { encrypted: true, value: cipher };
    } else {
      if (!this.warnedNoKeychain) {
        this.warnedNoKeychain = true;
        console.warn(
          '[storage] OS keychain safeStorage is unavailable; storing secrets with 0600 file permissions fallback.'
        );
      }
      // Fallback only when OS keyring is unavailable (e.g. headless CI)
      this.secrets[providerId] = { encrypted: false, value: rawKey };
    }
    if (!options?.skipPersist) {
      this.persistSecrets();
    }
  }

  getProjectById(projectId: string): WorkspaceProject | undefined {
    return this.workspace.projects.find((p) => p.id === projectId) ?? this.workspace.projects[0];
  }

  getProjectRootById(projectId?: string): string | undefined {
    const proj = projectId
      ? this.workspace.projects.find((p) => p.id === projectId) ?? this.workspace.projects[0]
      : this.workspace.projects[0];
    return proj?.rootPath;
  }

  listProjects(): WorkspaceProject[] {
    return this.workspace.projects.map((p) => ({
      ...p,
      gitBranch: detectLocalGitBranch(p.rootPath) ?? p.gitBranch,
    }));
  }

  createProject(input: { name: string; rootPath?: string }): WorkspaceProject {
    const now = new Date().toISOString();
    const clean = input.name.trim();
    const project: WorkspaceProject = {
      id: `proj_${randomUUID().slice(0, 12)}`,
      name: clean,
      shortName: clean.split('·')[0]?.trim() || clean,
      rootPath: input.rootPath,
      gitBranch: detectLocalGitBranch(input.rootPath),
      createdAt: now,
      updatedAt: now,
    };
    this.workspace.projects.push(project);
    this.scheduleWorkspaceSave(50);
    return project;
  }

  updateProject(
    projectId: string,
    patch: Partial<Pick<WorkspaceProject, 'name' | 'rootPath'>>
  ): WorkspaceProject {
    const idx = this.workspace.projects.findIndex((p) => p.id === projectId);
    if (idx === -1) throw new Error(`Project not found: ${projectId}`);
    const cur = this.workspace.projects[idx]!;
    const cleanName = patch.name !== undefined ? patch.name.trim() || cur.name : cur.name;
    const nextRootPath = patch.rootPath !== undefined ? patch.rootPath : cur.rootPath;
    const next: WorkspaceProject = {
      ...cur,
      name: cleanName,
      shortName: cleanName.split('·')[0]?.trim() || cleanName,
      rootPath: nextRootPath,
      gitBranch: detectLocalGitBranch(nextRootPath),
      updatedAt: new Date().toISOString(),
    };
    this.workspace.projects[idx] = next;
    this.scheduleWorkspaceSave(50);
    return next;
  }

  deleteProject(projectId: string): void {
    if (this.workspace.projects.length <= 1) return;
    const remaining = this.workspace.projects.filter((p) => p.id !== projectId);
    if (remaining.length === 0) return;
    const fallbackProjectId = remaining[0]!.id;
    this.workspace.projects = remaining;
    this.workspace.conversations = this.workspace.conversations.map((c) =>
      c.projectId === projectId ? { ...c, projectId: fallbackProjectId } : c
    );
    this.scheduleWorkspaceSave(50);
  }

  listConversations(projectId?: string): Conversation[] {
    const list = this.workspace.conversations;
    return projectId ? list.filter((c) => c.projectId === projectId) : list;
  }

  createConversation(input: {
    projectId: string;
    title?: string;
    titleSource?: ConversationTitleSource;
  }): Conversation {
    const now = new Date().toISOString();
    const conv: Conversation = {
      id: `conv_${randomUUID().slice(0, 12)}`,
      projectId: input.projectId,
      title: input.title?.trim() || '新对话',
      titleSource: input.titleSource ?? 'placeholder',
      pinned: false,
      archived: false,
      modelId: this.settings.activeModelId,
      thinkingEffort: this.settings.activeThinkingEffort,
      createdAt: now,
      updatedAt: now,
    };
    this.workspace.conversations.unshift(conv);
    this.scheduleWorkspaceSave(50);
    return conv;
  }

  updateConversation(
    conversationId: string,
    patch: Partial<
      Pick<
        Conversation,
        'title' | 'titleSource' | 'titleAutoGeneratedAtTurn' | 'pinned' | 'archived' | 'projectId'
      >
    >,
    options?: { preserveUpdatedAt?: boolean }
  ): Conversation {
    const idx = this.workspace.conversations.findIndex((c) => c.id === conversationId);
    if (idx === -1) throw new Error(`Conversation ${conversationId} not found`);
    const cur = this.workspace.conversations[idx]!;
    const cleanTitle = patch.title !== undefined ? patch.title.trim() || cur.title : undefined;
    const inferredTitleSource: ConversationTitleSource | undefined =
      patch.titleSource !== undefined
        ? patch.titleSource
        : cleanTitle !== undefined && cleanTitle !== cur.title
          ? 'manual'
          : cur.titleSource;

    const updated: Conversation = {
      ...cur,
      ...patch,
      ...(cleanTitle !== undefined ? { title: cleanTitle } : {}),
      ...(inferredTitleSource !== undefined ? { titleSource: inferredTitleSource } : {}),
      updatedAt: options?.preserveUpdatedAt ? cur.updatedAt : new Date().toISOString(),
    };
    this.workspace.conversations[idx] = updated;
    this.scheduleWorkspaceSave(50);
    return updated;
  }

  getConversationRevision(conversationId: string): number {
    return this.conversationRevisions.get(conversationId) ?? 0;
  }

  private bumpConversationRevision(conversationId: string): void {
    this.conversationRevisions.set(
      conversationId,
      (this.conversationRevisions.get(conversationId) ?? 0) + 1
    );
  }

  deleteConversation(conversationId: string): void {
    this.workspace.conversations = this.workspace.conversations.filter((c) => c.id !== conversationId);
    delete this.workspace.itemsByConv[conversationId];
    delete this.workspace.artifactsByConv[conversationId];
    this.bumpConversationRevision(conversationId);
    this.scheduleWorkspaceSave(50);
  }

  getConversationItems(conversationId: string): ConversationItem[] {
    return [...(this.workspace.itemsByConv[conversationId] ?? [])];
  }

  /** Removes the given turn and any subsequent turns from persisted history (for in-place regenerate). */
  truncateConversationBeforeTurn(conversationId: string, turnId: string): void {
    const arr = this.workspace.itemsByConv[conversationId];
    if (!arr || arr.length === 0) return;
    const idx = arr.findIndex((i) => i.turnId === turnId);
    if (idx === -1) return;
    const remaining = arr.slice(0, idx);
    this.workspace.itemsByConv[conversationId] = remaining;
    this.bumpConversationRevision(conversationId);

    const convIdx = this.workspace.conversations.findIndex((c) => c.id === conversationId);
    if (convIdx >= 0) {
      const conv = this.workspace.conversations[convIdx]!;
      const remainingCompleted = countCompletedConversationTurns(remaining);
      if (
        conv.titleAutoGeneratedAtTurn !== undefined &&
        conv.titleAutoGeneratedAtTurn > remainingCompleted
      ) {
        this.workspace.conversations[convIdx] = {
          ...conv,
          titleAutoGeneratedAtTurn: remainingCompleted > 0 ? remainingCompleted : undefined,
          // Keep manual lock untouched; if auto title had turn count rolled back to 0, allow first-turn auto refresh
          titleSource:
            conv.titleSource === 'manual'
              ? 'manual'
              : remainingCompleted === 0
                ? 'placeholder'
                : conv.titleSource,
        };
      }
    }

    this.scheduleWorkspaceSave(50);
  }

  appendConversationItem(conversationId: string, item: ConversationItem): void {
    const convIdx = this.workspace.conversations.findIndex((c) => c.id === conversationId);
    if (convIdx === -1) return;
    const persistedItem = sanitizeItemForPersistence(item);
    const prevArr = this.workspace.itemsByConv[conversationId] ?? [];
    const existingIdx = prevArr.findIndex((i) => i.id === persistedItem.id);
    const nextArr =
      existingIdx >= 0
        ? [...prevArr.slice(0, existingIdx), persistedItem, ...prevArr.slice(existingIdx + 1)]
        : [...prevArr, persistedItem];
    this.workspace.itemsByConv[conversationId] = nextArr;
    const conv = this.workspace.conversations[convIdx]!;
    this.workspace.conversations[convIdx] = { ...conv, updatedAt: new Date().toISOString() };
    this.bumpConversationRevision(conversationId);
    this.scheduleWorkspaceSave(500);
  }

  replaceConversationItems(conversationId: string, items: ConversationItem[]): void {
    const convIdx = this.workspace.conversations.findIndex((c) => c.id === conversationId);
    if (convIdx === -1) return;
    this.workspace.itemsByConv[conversationId] = items.map(sanitizeItemForPersistence);
    this.bumpConversationRevision(conversationId);
    this.scheduleWorkspaceSave(100);
  }

  repairConversationHistory(
    conversationId: string,
    reason = '工具调用因上次会话异常中断而未完成执行。'
  ): ConversationItem[] {
    const current = this.workspace.itemsByConv[conversationId] ?? [];
    if (current.length === 0) return [];
    const repaired = repairInterruptedHistory(current, {
      reason,
      status: 'cancelled',
    });
    if (repaired.changed) {
      this.replaceConversationItems(conversationId, repaired.items);
      return [...repaired.items];
    }
    return [...current];
  }

  listArtifacts(conversationId: string): ArtifactDoc[] {
    return [...(this.workspace.artifactsByConv[conversationId] ?? [])];
  }

  upsertArtifact(conversationId: string, artifact: ArtifactDoc): void {
    const convExists = this.workspace.conversations.some((c) => c.id === conversationId);
    if (!convExists) return;
    const prevArr = this.workspace.artifactsByConv[conversationId] ?? [];
    const idx = prevArr.findIndex((a) => a.id === artifact.id);
    this.workspace.artifactsByConv[conversationId] =
      idx >= 0
        ? [...prevArr.slice(0, idx), artifact, ...prevArr.slice(idx + 1)]
        : [...prevArr, artifact];
    this.scheduleWorkspaceSave(100);
  }

  // ---- MCP Servers & Encrypted Secrets ----

  private collectMcpSecretKeys(serverId: string, kind: 'env' | 'header'): string[] {
    const prefix = `mcp:${serverId}:${kind}:`;
    return Object.keys(this.secrets)
      .filter((k) => k.startsWith(prefix) && Boolean(this.secrets[k]?.value))
      .map((k) => k.slice(prefix.length))
      .sort();
  }

  listMcpServers(): McpServerConfig[] {
    return this.mcpServers.map((s) => ({
      ...s,
      secretEnvKeys: this.collectMcpSecretKeys(s.id, 'env'),
      secretHeaderKeys: this.collectMcpSecretKeys(s.id, 'header'),
    }));
  }

  getMcpServerSecrets(serverId: string): {
    env: Record<string, string>;
    headers: Record<string, string>;
  } {
    const env: Record<string, string> = {};
    const headers: Record<string, string> = {};

    for (const key of this.collectMcpSecretKeys(serverId, 'env')) {
      const val = this.getDecryptedApiKey(`mcp:${serverId}:env:${key}`);
      if (val !== undefined) env[key] = val;
    }
    for (const key of this.collectMcpSecretKeys(serverId, 'header')) {
      const val = this.getDecryptedApiKey(`mcp:${serverId}:header:${key}`);
      if (val !== undefined) headers[key] = val;
    }
    return { env, headers };
  }

  saveMcpServer(input: SaveMcpServerInput): McpServerConfig {
    const now = new Date().toISOString();
    const existingIdx = input.id
      ? this.mcpServers.findIndex((s) => s.id === input.id)
      : -1;
    const existing = existingIdx >= 0 ? this.mcpServers[existingIdx]! : null;
    const id =
      existing?.id ??
      `mcp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    // Update encrypted secrets for env & headers (batched into a single secrets write)
    let secretsDirty = false;
    if (input.secretEnv) {
      for (const [k, v] of Object.entries(input.secretEnv)) {
        const cleanK = k.trim();
        if (!cleanK) continue;
        const secretId = `mcp:${id}:env:${cleanK}`;
        if (v === null) {
          delete this.secrets[secretId];
          secretsDirty = true;
        } else if (typeof v === 'string' && v.trim().length > 0) {
          this.setSecret(secretId, v, { skipPersist: true });
          secretsDirty = true;
        }
      }
    }
    if (input.secretHeaders) {
      for (const [k, v] of Object.entries(input.secretHeaders)) {
        const cleanK = k.trim();
        if (!cleanK) continue;
        const secretId = `mcp:${id}:header:${cleanK}`;
        if (v === null) {
          delete this.secrets[secretId];
          secretsDirty = true;
        } else if (typeof v === 'string' && v.trim().length > 0) {
          this.setSecret(secretId, v, { skipPersist: true });
          secretsDirty = true;
        }
      }
    }
    if (secretsDirty) {
      this.persistSecrets();
    }

    const cleanName = input.name.trim() || 'MCP Server';
    const baseSlug = sanitizeMcpSlug(input.slug || cleanName);
    let uniqueSlug = baseSlug;
    let suffix = 2;
    while (
      this.mcpServers.some((s) => s.id !== id && s.slug === uniqueSlug)
    ) {
      uniqueSlug = sanitizeMcpSlug(`${baseSlug}_${suffix++}`);
    }

    const nextConfig: McpServerConfig = {
      id,
      name: cleanName,
      slug: uniqueSlug,
      transport: input.transport,
      enabled: input.enabled,
      autoConnect: input.autoConnect,
      availableInChat: input.availableInChat,
      timeoutMs: Math.max(
        3_000,
        Math.min(180_000, Number(input.timeoutMs) || DEFAULT_MCP_TIMEOUT_MS)
      ),
      command: input.transport === 'stdio' ? input.command?.trim() || undefined : undefined,
      args:
        input.transport === 'stdio' && Array.isArray(input.args)
          ? input.args.filter((a) => typeof a === 'string')
          : undefined,
      cwd: input.transport === 'stdio' ? input.cwd?.trim() || undefined : undefined,
      env:
        input.transport === 'stdio' && input.env && Object.keys(input.env).length > 0
          ? input.env
          : undefined,
      secretEnvKeys: this.collectMcpSecretKeys(id, 'env'),
      url: input.transport !== 'stdio' ? input.url?.trim() || undefined : undefined,
      headers:
        input.transport !== 'stdio' && input.headers && Object.keys(input.headers).length > 0
          ? input.headers
          : undefined,
      secretHeaderKeys: this.collectMcpSecretKeys(id, 'header'),
      disabledTools: Array.isArray(input.disabledTools)
        ? input.disabledTools
        : existing?.disabledTools ?? [],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    if (existingIdx >= 0) {
      this.mcpServers[existingIdx] = nextConfig;
    } else {
      this.mcpServers.push(nextConfig);
    }
    atomicWriteJson(this.mcpServersPath, this.mcpServers);
    return nextConfig;
  }

  deleteMcpServer(serverId: string): boolean {
    const before = this.mcpServers.length;
    this.mcpServers = this.mcpServers.filter((s) => s.id !== serverId);
    if (this.mcpServers.length === before) return false;

    const envPrefix = `mcp:${serverId}:env:`;
    const headerPrefix = `mcp:${serverId}:header:`;
    let secretsDirty = false;
    for (const key of Object.keys(this.secrets)) {
      if (key.startsWith(envPrefix) || key.startsWith(headerPrefix)) {
        delete this.secrets[key];
        secretsDirty = true;
      }
    }
    if (secretsDirty) {
      this.persistSecrets();
    }
    atomicWriteJson(this.mcpServersPath, this.mcpServers);
    return true;
  }

  setMcpToolEnabled(serverId: string, toolName: string, enabled: boolean): McpServerConfig | null {
    const idx = this.mcpServers.findIndex((s) => s.id === serverId);
    if (idx === -1) return null;
    const cur = this.mcpServers[idx]!;
    const set = new Set(cur.disabledTools);
    if (enabled) set.delete(toolName);
    else set.add(toolName);
    const updated: McpServerConfig = {
      ...cur,
      disabledTools: Array.from(set),
      updatedAt: new Date().toISOString(),
    };
    this.mcpServers[idx] = updated;
    atomicWriteJson(this.mcpServersPath, this.mcpServers);
    return updated;
  }
}
