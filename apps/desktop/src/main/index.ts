import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { open as openFile, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, clipboard, dialog, ipcMain as electronIpcMain, Menu, nativeTheme, screen, session, shell, type IpcMainInvokeEvent } from 'electron';
import {
  BackgroundTaskManager,
  type BackgroundTaskOutputSnapshot,
  type BackgroundTaskSnapshot,
  buildContextUsageSnapshot,
  buildInteractiveToolsPromptSection,
  buildMcpPromptSection,
  buildSandboxPromptGuidance,
  buildSkillsPromptSection,
  buildWebSearchTools,
  collectConversationDocumentIds,
  compactConversationHistory,
  composeAgentSystemPrompt,
  countCompletedConversationTurns,
  DEFAULT_MODEL_CATALOG,
  DEFAULT_TITLE_GENERATION_CONFIG,
  detectSandboxCapabilitiesAsync,
  DOCUMENT_ATTACHMENT_TOOLS,
  DocumentValidationError,
  extractLeadingSkillInvocations,
  fetchModelsDevCatalog,
  formatFriendlyNetworkError,
  generateConversationTitle,
  INTERACTIVE_TOOLS,
  isSearchProviderReady,
  listWorkspaceFilesAsync,
  LocalDocumentStore,
  LocalSkillsManager,
  McpServerManager,
  MVP_WORKSPACE_TOOLS,
  parseMcpServersJson,
  PendingApprovalRegistry,
  PendingQuestionRegistry,
  ProviderRegistry,
  resolveSystemPrompt,
  runAgentLoop,
  shouldAutoGenerateTitle,
  SKILL_TOOLS,
  testSearchProvider,
  type AgentMode,
  type ApprovalDecision,
  type ApprovalResolution,
  type CanvasBackgroundActionResult,
  type CompactContextResult,
  type Conversation,
  type ConversationItem,
  type ConversationTitleGeneratingPayload,
  type ConversationTitleSource,
  type ConversationTitleUpdatedPayload,
  type DecisionModelTarget,
  type GenerateConversationTitleOptions,
  type GenerateConversationTitleResult,
  type InstallSkillInput,
  type LocalToolDefinition,
  type McpActionResult,
  type McpImportResult,
  type McpServerSnapshot,
  type ModelDefinition,
  type ModelsDevRefreshResult,
  type ParseDocumentInput,
  type ParseDocumentResult,
  type PermissionPresetId,
  type ProviderConfig,
  type ProviderId,
  type RunEvent,
  type OpenLocalFileInput,
  type OpenLocalFileResult,
  type ReadLocalFilePreviewInput,
  type ReadLocalFilePreviewResult,
  type SandboxCapabilities,
  type SaveCanvasBackgroundInput,
  type SaveMcpServerInput,
  type SaveSearchProviderInput,
  type SkillRecord,
  type SkillUserState,
  type StartRunInput,
  type UserSettings,
  type UserQuestionResolution,
  type WebSearchExecutionContext,
  type WindowStateSnapshot,
  type WorkspaceProject,
} from '@quiet-agent/core/node';
import { LocalHarnessStorage, providerRequiresSecret, type SavedWindowBounds } from './storage';

interface ResolvedWebSearchRuntime {
  context: WebSearchExecutionContext;
  tools: LocalToolDefinition[];
}

interface ResolvedAgentModeConfig {
  systemPrompt: string;
  tools: LocalToolDefinition[];
  maxSteps: number;
}

function resolveActiveWebSearch(
  settings: UserSettings,
  overrideEnabled?: boolean
): ResolvedWebSearchRuntime | undefined {
  const ws = settings.webSearch;
  const enabled = overrideEnabled ?? ws?.enabled ?? false;
  if (!enabled || !ws) return undefined;

  const providers = storage.listSearchProviders();
  const active = providers.find((p) => p.id === ws.activeProviderId);
  if (!active || !isSearchProviderReady(active)) return undefined;

  const credentials = storage.getSearchProviderCredentials(active.id);
  const commonOptions = ws.commonOptions;
  const tools = buildWebSearchTools(active, commonOptions);
  return {
    context: {
      config: active,
      credentials,
      commonOptions,
    },
    tools,
  };
}

/**
 * Resolves system prompt, mounted toolset, and step budget for `chat` vs `task` mode.
 * - `chat`: pure conversational & writing mode — no local workspace tools mounted,
 *   optionally mounts `search_web` (+ `scrape_web`) when Web Search is enabled.
 * - `task`: full local-first engineering Agent mode with workspace tools + optional web search tools.
 */
function resolveAgentModeConfig(
  mode: AgentMode | undefined,
  settings: UserSettings,
  options?: {
    webSearch?: ResolvedWebSearchRuntime;
    hasAttachedDocuments?: boolean;
    skills?: readonly SkillRecord[];
    invokedSkillSlugs?: readonly string[];
    mcpTools?: readonly LocalToolDefinition[];
    mcpSnapshots?: readonly McpServerSnapshot[];
    hasUnmountedHistoricalTools?: boolean;
    sandboxCapabilities?: SandboxCapabilities;
  }
): ResolvedAgentModeConfig {
  const webSearch = options?.webSearch;
  const hasAttachedDocuments = Boolean(options?.hasAttachedDocuments);
  const enabledSkills = (options?.skills ?? []).filter((s) => s.enabled);
  const mcpTools = options?.mcpTools ?? [];
  const hasWebSearch = Boolean(webSearch && webSearch.tools.length > 0);
  const hasScrape = Boolean(webSearch?.tools.some((t) => t.name === 'scrape_web'));
  const webSearchGuidance = hasWebSearch
    ? `Live web search is enabled via ${webSearch!.context.config.name} (${hasScrape ? '`search_web` and `scrape_web`' : '`search_web`'}). Use it whenever up-to-date facts, recent documentation, or verification are helpful, and cite sources using standard Markdown links [Title](url).`
    : undefined;
  const docGuidance = hasAttachedDocuments
    ? 'The conversation includes locally parsed document attachments (PDF/DOCX/PPTX/XLSX). For large or multi-page documents in paged mode, use `search_attachment_document` to locate relevant pages and `read_attachment_pages` to read only the needed page ranges on demand. For pages flagged with complex layout (images, math formulas, scanned pages, diagrams), prefer `mode="auto"` or `mode="vision"` (up to 3 pages per call) when visual inspection is needed.'
    : undefined;
  const skillsSection = buildSkillsPromptSection({
    skills: enabledSkills,
    explicitlyInvokedSlugs: options?.invokedSkillSlugs,
  });
  const mcpSection = options?.mcpSnapshots
    ? buildMcpPromptSection(options.mcpSnapshots, mode)
    : undefined;
  const sandboxGuidance =
    mode === 'task'
      ? buildSandboxPromptGuidance(settings.sandbox, options?.sandboxCapabilities)
      : undefined;

  const runtimeEnvGuidance =
    mode === 'task'
      ? process.platform === 'win32'
        ? 'Runtime environment: Windows (win32), shell: cmd.exe (UTF-8 codepage 65001). Use Windows-compatible commands (e.g., dir, where, type, powershell, git, pnpm, node) and avoid POSIX-only commands/syntax like ls -la, cat, rm -rf, or export VAR=val. Prefer built-in workspace file tools (read_file, list_dir, grep_search, write_file, edit_file) over shell commands whenever possible.'
        : process.platform === 'darwin'
          ? 'Runtime environment: macOS (darwin), shell: /bin/sh.'
          : 'Runtime environment: Linux (linux), shell: /bin/sh.'
      : options?.hasUnmountedHistoricalTools
        ? 'Mode transition notice: The user switched this conversation to Conversational Chat Mode (纯对话). Tools referenced in earlier historical tool notes (such as local workspace file/terminal tools or task-only MCP tools) are NO LONGER mounted and cannot be invoked in this turn. Answer directly from context and currently mounted tools; if local workspace actions are needed, advise the user to switch back to 「自主任务」 mode.'
        : undefined;

  const parallelAndBgGuidance =
    mode === 'task'
      ? [
          '<parallel_and_background_execution>',
          '- Parallel tool calling: You can emit multiple independent read-only/search/inspection tool calls (e.g. `read_file`, `list_dir`, `grep_search`, `search_web`, `read_attachment_pages`, `check_background_task`) in a single assistant turn and they will run concurrently. File edits/writes and non-readonly shell commands act as sequential barriers.',
          '- Background tasks: For long-running builds, tests, watchers, dev servers, or multi-step scripts, invoke `run_command` with `background: true` (and an optional `label`). It returns a `taskId` promptly so you can keep working, call `check_background_task(taskId, waitSeconds=..., onlyNew=true, waitForPattern=..., filter=...)` periodically to inspect progress, and call `stop_background_task(taskId)` to clean up long-lived processes when finished.',
          '</parallel_and_background_execution>',
        ].join('\n')
      : undefined;

  const extraTools: LocalToolDefinition[] = [
    ...INTERACTIVE_TOOLS,
    ...(hasWebSearch ? webSearch!.tools : []),
    ...(hasAttachedDocuments ? DOCUMENT_ATTACHMENT_TOOLS : []),
    ...(enabledSkills.length > 0 ? SKILL_TOOLS : []),
    ...mcpTools,
  ];
  const interactiveGuidance = buildInteractiveToolsPromptSection();

  const systemPrompt = composeAgentSystemPrompt({
    mode,
    settings: settings.systemPrompts,
    dynamicSections: [
      interactiveGuidance,
      webSearchGuidance,
      docGuidance,
      skillsSection,
      mcpSection,
      sandboxGuidance,
      runtimeEnvGuidance,
      parallelAndBgGuidance,
    ],
  });

  if (mode === 'task') {
    return {
      systemPrompt,
      tools: [...MVP_WORKSPACE_TOOLS, ...extraTools],
      maxSteps: 36,
    };
  }
  return {
    systemPrompt,
    tools: extraTools,
    maxSteps: extraTools.length > 0 ? 14 : 6,
  };
}

interface ActiveRunEntry {
  runId: string;
  conversationId: string;
  webContentsId: number;
  agentMode: AgentMode;
  controller: AbortController;
}

const registry = new ProviderRegistry();
const approvalGate = new PendingApprovalRegistry();
const questionGate = new PendingQuestionRegistry();
const activeRuns = new Map<string, ActiveRunEntry>();
const activeRunByConv = new Map<string, string>();
const sessionAllowedByConv = new Map<string, Set<string>>();
const permissionPresetListeners = new Set<(preset: PermissionPresetId) => void>();
const activeTitleJobs = new Map<string, AbortController>();
const titleVersionByConv = new Map<string, number>();
let storage: LocalHarnessStorage;
let documentStore: LocalDocumentStore;
let skillsManager: LocalSkillsManager;
let mcpManager: McpServerManager;
let backgroundTaskManager: BackgroundTaskManager;

let assetGcQueue: Promise<void> = Promise.resolve();
let assetGcTimer: ReturnType<typeof setTimeout> | null = null;
let pendingAssetGc: {
  fullSweep: boolean;
  onlyBlobIds: Set<string>;
  onlyDocIds: Set<string>;
  minAgeMs?: number;
} | null = null;

function scheduleAssetGc(options?: {
  onlyBlobIds?: ReadonlySet<string>;
  onlyDocIds?: ReadonlySet<string>;
  minAgeMs?: number;
}): void {
  const isFullSweep = !options?.onlyBlobIds && !options?.onlyDocIds;
  if (!pendingAssetGc) {
    pendingAssetGc = {
      fullSweep: isFullSweep,
      onlyBlobIds: new Set(options?.onlyBlobIds ?? []),
      onlyDocIds: new Set(options?.onlyDocIds ?? []),
      minAgeMs: options?.minAgeMs,
    };
  } else {
    if (isFullSweep) {
      pendingAssetGc.fullSweep = true;
    } else {
      for (const b of options?.onlyBlobIds ?? []) pendingAssetGc.onlyBlobIds.add(b);
      for (const d of options?.onlyDocIds ?? []) pendingAssetGc.onlyDocIds.add(d);
    }
    if (options?.minAgeMs === undefined) {
      pendingAssetGc.minAgeMs = undefined;
    } else if (pendingAssetGc.minAgeMs !== undefined) {
      pendingAssetGc.minAgeMs = Math.min(pendingAssetGc.minAgeMs, options.minAgeMs);
    }
  }

  if (assetGcTimer) {
    clearTimeout(assetGcTimer);
  }
  assetGcTimer = setTimeout(() => {
    assetGcTimer = null;
    const job = pendingAssetGc;
    pendingAssetGc = null;
    if (!job || !storage || !documentStore) return;

    assetGcQueue = assetGcQueue
      .then(async () => {
        const { blobIds, docIds } = await storage.collectReferencedAssets();
        const onlyBlobIds = job.fullSweep
          ? undefined
          : job.onlyBlobIds.size > 0
            ? job.onlyBlobIds
            : undefined;
        const onlyDocIds = job.fullSweep
          ? undefined
          : job.onlyDocIds.size > 0
            ? job.onlyDocIds
            : undefined;

        if (job.fullSweep || onlyBlobIds) {
          await storage.pruneOrphanedBlobs({
            referencedBlobIds: blobIds,
            onlyBlobIds,
            minAgeMs: job.minAgeMs,
          });
        }
        if (job.fullSweep || onlyDocIds) {
          await documentStore.pruneUnusedDocuments(docIds, {
            onlyIds: onlyDocIds,
            minAgeMs: job.minAgeMs,
          });
        }
      })
      .catch((err) => {
        console.warn('[storage] background asset GC failed:', err);
      });
  }, 1_500);
  assetGcTimer.unref?.();
}

function broadcastToWindows(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  }
}

function abortActiveRunForConversation(conversationId: string): void {
  const runId = activeRunByConv.get(conversationId);
  if (!runId) return;
  activeRunByConv.delete(conversationId);
  activeRuns.get(runId)?.controller.abort();
}

function abortRunsForWebContents(webContentsId: number): void {
  for (const [runId, entry] of activeRuns.entries()) {
    if (entry.webContentsId === webContentsId) {
      if (activeRunByConv.get(entry.conversationId) === runId) {
        activeRunByConv.delete(entry.conversationId);
      }
      entry.controller.abort();
    }
  }
}

function broadcastMcpStatusUpdated(): void {
  if (!storage || !mcpManager) return;
  const snapshots = mcpManager.getSnapshots(storage.listMcpServers());
  broadcastToWindows('mcp:statusUpdated', snapshots);
}

function broadcastBackgroundTasksUpdated(): void {
  if (!backgroundTaskManager) return;
  broadcastToWindows('bgTasks:updated', backgroundTaskManager.listTasks());
}

function resolveProjectRootById(projectId?: string): string | undefined {
  return storage.getProjectRootById(projectId);
}

function estimateOffscreenHtmlHeight(html: string): number {
  const imgCount = (html.match(/<img\b/gi) ?? []).length;
  const blockCount = (html.match(/<(?:p|li|tr|h[1-6]|table)\b/gi) ?? []).length;
  // Strip style block and data URIs before estimating prose character wrapping
  const visibleText = html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/data:[^"'\s>]+/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const estLines = Math.ceil(visibleText.length / 42);
  const estimated = 280 + imgCount * 480 + blockCount * 22 + estLines * 24;
  return Math.max(1280, Math.min(3600, estimated));
}

function cropTrailingWhiteMargin(image: Electron.NativeImage, minHeight = 640): Electron.NativeImage {
  const { width, height } = image.getSize();
  if (width <= 0 || height <= minHeight) return image;
  const bmp = image.toBitmap({ scaleFactor: 1 });
  if (bmp.length !== width * height * 4) return image;

  const rowStride = width * 4;
  let lastContentRow = -1;
  // Scan bottom-up sampling every 4th pixel for sub-millisecond speed
  for (let y = height - 1; y >= 0; y--) {
    const rowStart = y * rowStride;
    for (let x = 0; x < width; x += 4) {
      const idx = rowStart + x * 4;
      const b = bmp[idx]!;
      const g = bmp[idx + 1]!;
      const r = bmp[idx + 2]!;
      if (r < 248 || g < 248 || b < 248) {
        lastContentRow = y;
        break;
      }
    }
    if (lastContentRow >= 0) break;
  }

  if (lastContentRow < 0) return image;
  const targetHeight = Math.max(minHeight, Math.min(height, lastContentRow + 56));
  if (targetHeight >= height - 24) return image;
  return image.crop({ x: 0, y: 0, width, height: targetHeight });
}

const OFFSCREEN_PARTITION = 'offscreen-render';
let offscreenSessionConfigured = false;
let offscreenRenderQueue: Promise<unknown> = Promise.resolve();
const activeOffscreenUrls = new Set<string>();
const offscreenTmpDir = join(tmpdir(), `quiet-agent-offscreen-${process.pid}`);

function ensureOffscreenSessionHardened(): void {
  if (offscreenSessionConfigured) return;
  offscreenSessionConfigured = true;
  mkdirSync(offscreenTmpDir, { recursive: true, mode: 0o700 });
  const ses = session.fromPartition(OFFSCREEN_PARTITION);
  ses.setPermissionRequestHandler((_wc, _perm, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.webRequest.onBeforeRequest((details, callback) => {
    const url = details.url;
    const allowed =
      activeOffscreenUrls.has(url) || url.startsWith('data:') || url === 'about:blank';
    callback({ cancel: !allowed });
  });
}

async function renderHtmlPageOffscreen(
  html: string
): Promise<{ mimeType: string; dataUrl: string } | null> {
  const runTask = async (): Promise<{ mimeType: string; dataUrl: string } | null> => {
    let win: BrowserWindow | null = null;
    ensureOffscreenSessionHardened();
    const tmpHtmlPath = join(offscreenTmpDir, `quiet-offscreen-${randomUUID()}.html`);
    const tmpHtmlUrl = pathToFileURL(tmpHtmlPath).href;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      activeOffscreenUrls.add(tmpHtmlUrl);
      const captureWidth = 960;
      const captureHeight = estimateOffscreenHtmlHeight(html);
      await writeFile(tmpHtmlPath, html, { encoding: 'utf-8', mode: 0o600 });
      win = new BrowserWindow({
        show: false,
        width: captureWidth,
        height: captureHeight,
        backgroundColor: '#ffffff',
        webPreferences: {
          partition: OFFSCREEN_PARTITION,
          offscreen: true,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          javascript: false,
        },
      });
      const capturePromise = (async () => {
        await win!.loadFile(tmpHtmlPath);
        await new Promise((resolve) => setTimeout(resolve, 120));
        const rawImage = await win!.webContents.capturePage({
          x: 0,
          y: 0,
          width: captureWidth,
          height: captureHeight,
        });
        if (rawImage.isEmpty()) return null;
        const cropped = cropTrailingWhiteMargin(rawImage);
        const jpeg = cropped.toJPEG(84);
        return {
          mimeType: 'image/jpeg',
          dataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
        };
      })();
      const timeoutPromise = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 10_000);
      });
      return await Promise.race([capturePromise, timeoutPromise]);
    } catch (err) {
      console.warn('[offscreen] renderHtmlPageOffscreen failed:', err);
      return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (win && !win.isDestroyed()) {
        win.destroy();
      }
      activeOffscreenUrls.delete(tmpHtmlUrl);
      await unlink(tmpHtmlPath).catch(() => {});
    }
  };

  const next = offscreenRenderQueue.then(runTask, runTask);
  offscreenRenderQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/**
 * Enable native Wayland IME switches on Linux Wayland sessions before Chromium ready.
 * Note: Pre-Chromium Ozone & IME flags are also injected before C++ startup by
 * `scripts/launch-electron-vite.mjs` (dev/preview) and `scripts/after-pack-linux.mjs`
 * (AppImage/deb/tar.gz/unpacked); this acts as defense-in-depth if invoked directly.
 */
function configureLinuxWaylandIme(): void {
  if (process.platform !== 'linux') return;
  const isWayland =
    process.env.XDG_SESSION_TYPE === 'wayland' || Boolean(process.env.WAYLAND_DISPLAY);
  const explicitX11Switch =
    app.commandLine.getSwitchValue('ozone-platform') === 'x11' ||
    app.commandLine.getSwitchValue('ozone-platform-hint') === 'x11';
  const optOut =
    process.env.QUIET_AGENT_DISABLE_WAYLAND_IME === '1' ||
    process.env.ELECTRON_OZONE_PLATFORM_HINT === 'x11' ||
    explicitX11Switch;
  if (!isWayland || optOut) return;

  if (
    !app.commandLine.hasSwitch('ozone-platform') &&
    !app.commandLine.hasSwitch('ozone-platform-hint')
  ) {
    app.commandLine.appendSwitch(
      'ozone-platform-hint',
      process.env.ELECTRON_OZONE_PLATFORM_HINT || 'auto'
    );
  }
  if (!app.commandLine.hasSwitch('enable-wayland-ime')) {
    app.commandLine.appendSwitch('enable-wayland-ime');
  }
  if (!app.commandLine.hasSwitch('wayland-text-input-version')) {
    const desktop = (process.env.XDG_CURRENT_DESKTOP ?? '').toLowerCase();
    const isKde = desktop.includes('kde') || desktop.includes('plasma');
    const version = process.env.QUIET_AGENT_WAYLAND_TEXT_INPUT_VERSION || (isKde ? '1' : '3');
    app.commandLine.appendSwitch('wayland-text-input-version', version);
  }
}

configureLinuxWaylandIme();

function enableBlinkFeature(feature: string): void {
  const existing = app.commandLine.getSwitchValue('enable-blink-features');
  const features = existing
    ? existing.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  if (!features.includes(feature)) {
    features.push(feature);
    app.commandLine.appendSwitch('enable-blink-features', features.join(','));
  }
}
enableBlinkFeature('CSSTextAutoSpace');

if (process.platform === 'win32') {
  app.setAppUserModelId('dev.quietagent.desktop');
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const existingWin = BrowserWindow.getAllWindows()[0];
    if (existingWin && !existingWin.isDestroyed()) {
      if (existingWin.isMinimized()) existingWin.restore();
      existingWin.focus();
    } else if (app.isReady() && storage) {
      createWindow();
    }
  });
}

const THEME_SHELL_BG: Record<string, string> = {
  default: '#dce7ed',
  warm: '#ebe6dc',
  xuan: '#e6dcc7',
  bamboo: '#dbe6df',
  mist: '#eceef1',
  ink: '#131312',
};

function resolveThemeShellBg(theme?: string): string {
  return THEME_SHELL_BG[theme ?? 'default'] ?? THEME_SHELL_BG.default!;
}

function syncNativeThemeChrome(theme?: string): void {
  const targetSource = theme === 'ink' ? 'dark' : 'light';
  if (nativeTheme.themeSource !== targetSource) {
    nativeTheme.themeSource = targetSource;
  }
  // On Linux CSD windows we use `transparent: true` for rounded corners; setting an opaque
  // window background would paint square corners outside the CSS rounded clip.
  if (process.platform === 'linux') return;
  const bg = resolveThemeShellBg(theme);
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.setBackgroundColor(bg);
    }
  }
}

function getWindowStateSnapshot(win: BrowserWindow): WindowStateSnapshot {
  return {
    platform: process.platform,
    isMaximized: win.isMaximized(),
    isFullScreen: win.isFullScreen(),
    isFocused: win.isFocused(),
  };
}

function resolveDesktopWindowIconPath(): string | undefined {
  if (process.platform === 'linux') {
    const candidate = app.isPackaged
      ? join(process.resourcesPath, 'icon.png')
      : join(__dirname, '../../build/icon.png');
    return existsSync(candidate) ? candidate : undefined;
  }
  if (process.platform === 'win32' && !app.isPackaged) {
    const icoCandidate = join(__dirname, '../../build/icon.ico');
    if (existsSync(icoCandidate)) return icoCandidate;
    const pngCandidate = join(__dirname, '../../build/icon.png');
    if (existsSync(pngCandidate)) return pngCandidate;
  }
  return undefined;
}

function resolveInitialWindowBounds(saved: SavedWindowBounds | null): SavedWindowBounds {
  const fallback: SavedWindowBounds = { width: 1360, height: 880, isMaximized: false };
  if (!saved) return fallback;

  const width = Math.max(920, Math.round(saved.width));
  const height = Math.max(620, Math.round(saved.height));
  const isMaximized = Boolean(saved.isMaximized);

  if (typeof saved.x === 'number' && Number.isFinite(saved.x) && typeof saved.y === 'number' && Number.isFinite(saved.y)) {
    const x = Math.round(saved.x);
    const y = Math.round(saved.y);
    const displays = screen.getAllDisplays();
    const visibleOnDisplay = displays.some(({ workArea: wa }) => {
      const overlapW = Math.min(x + width, wa.x + wa.width) - Math.max(x, wa.x);
      const overlapH = Math.min(y + height, wa.y + wa.height) - Math.max(y, wa.y);
      return overlapW >= 120 && overlapH >= 80;
    });
    if (visibleOnDisplay) {
      return { x, y, width, height, isMaximized };
    }
  }

  return { width, height, isMaximized };
}

function createWindow(): BrowserWindow {
  const initialTheme = storage.getSettings().theme;
  syncNativeThemeChrome(initialTheme);

  const isMac = process.platform === 'darwin';
  const isLinux = process.platform === 'linux';
  const desktopIconPath = resolveDesktopWindowIconPath();
  const initialBounds = resolveInitialWindowBounds(storage.getWindowBounds());
  const win = new BrowserWindow({
    width: initialBounds.width,
    height: initialBounds.height,
    ...(typeof initialBounds.x === 'number' && typeof initialBounds.y === 'number'
      ? { x: initialBounds.x, y: initialBounds.y }
      : {}),
    minWidth: 920,
    minHeight: 620,
    backgroundColor: isLinux ? '#00000000' : resolveThemeShellBg(initialTheme),
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    ...(isMac
      ? { trafficLightPosition: { x: 16, y: 16 } }
      : { autoHideMenuBar: true }),
    ...(isLinux
      ? { transparent: true, hasShadow: true }
      : {}),
    ...(desktopIconPath ? { icon: desktopIconPath } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (initialBounds.isMaximized) {
    win.maximize();
  }

  let lastNormalBounds: SavedWindowBounds = {
    ...(typeof initialBounds.x === 'number' ? { x: initialBounds.x } : {}),
    ...(typeof initialBounds.y === 'number' ? { y: initialBounds.y } : {}),
    width: initialBounds.width,
    height: initialBounds.height,
  };
  let saveBoundsTimer: ReturnType<typeof setTimeout> | null = null;

  const captureNormalBounds = () => {
    if (win.isDestroyed() || win.isMinimized() || win.isMaximized() || win.isFullScreen()) {
      return;
    }
    const b = win.getBounds();
    lastNormalBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
  };

  const persistWindowBoundsNow = () => {
    if (saveBoundsTimer) {
      clearTimeout(saveBoundsTimer);
      saveBoundsTimer = null;
    }
    if (win.isDestroyed()) return;
    captureNormalBounds();
    storage.saveWindowBounds({
      ...lastNormalBounds,
      isMaximized: win.isMaximized(),
    });
  };

  const schedulePersistWindowBounds = () => {
    captureNormalBounds();
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
    saveBoundsTimer = setTimeout(() => {
      saveBoundsTimer = null;
      if (win.isDestroyed()) return;
      storage.saveWindowBounds({
        ...lastNormalBounds,
        isMaximized: win.isMaximized(),
      });
    }, 400);
  };

  win.on('resize', schedulePersistWindowBounds);
  win.on('move', schedulePersistWindowBounds);
  win.on('close', persistWindowBoundsNow);

  if (!isMac) {
    win.setMenuBarVisibility(false);
    win.removeMenu();
    win.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const key = input.key.toLowerCase();
      if (!app.isPackaged && (input.key === 'F12' || (input.control && input.shift && key === 'i'))) {
        event.preventDefault();
        win.webContents.toggleDevTools();
      } else if (input.key === 'F11') {
        event.preventDefault();
        win.setFullScreen(!win.isFullScreen());
      } else if (input.control && !input.alt && !input.meta && (input.key === '=' || input.key === '+')) {
        event.preventDefault();
        win.webContents.setZoomLevel(Math.min(4, win.webContents.getZoomLevel() + 0.5));
      } else if (input.control && !input.alt && !input.meta && input.key === '-') {
        event.preventDefault();
        win.webContents.setZoomLevel(Math.max(-3, win.webContents.getZoomLevel() - 0.5));
      } else if (input.control && !input.alt && !input.meta && input.key === '0') {
        event.preventDefault();
        win.webContents.setZoomLevel(0);
      } else if (process.env.ELECTRON_RENDERER_URL && input.control && key === 'r') {
        event.preventDefault();
        if (input.shift) {
          win.webContents.reloadIgnoringCache();
        } else {
          win.webContents.reload();
        }
      }
    });
  }

  const pushWindowState = () => {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('window:stateChanged', getWindowStateSnapshot(win));
    }
  };
  win.on('maximize', () => {
    persistWindowBoundsNow();
    pushWindowState();
  });
  win.on('unmaximize', () => {
    persistWindowBoundsNow();
    pushWindowState();
  });
  win.on('enter-full-screen', pushWindowState);
  win.on('leave-full-screen', pushWindowState);
  win.on('focus', pushWindowState);
  win.on('blur', pushWindowState);

  const wcId = win.webContents.id;
  win.webContents.on('destroyed', () => {
    abortRunsForWebContents(wcId);
  });
  win.webContents.on('did-start-navigation', (_e, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      abortRunsForWebContents(wcId);
    }
  });

  const rendererIndexPath = join(__dirname, '../renderer/index.html');
  const rendererIndexUrl = pathToFileURL(rendererIndexPath).href;
  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL).catch((err) => {
      console.error('[window] loadURL failed:', err);
    });
  } else {
    win.loadFile(rendererIndexPath).catch((err) => {
      console.error('[window] loadFile failed:', err);
    });
  }

  // Prevent Electron from ever opening untrusted web popups or navigating away from the local app shell
  // (including accidental OS file drops navigating to arbitrary file:// URLs)
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
  const isAllowedAppNavigation = (targetUrl: string): boolean => {
    const devUrl = process.env.ELECTRON_RENDERER_URL;
    if (devUrl) {
      try {
        return new URL(targetUrl).origin === new URL(devUrl).origin;
      } catch {
        return false;
      }
    }
    try {
      const parsedTarget = new URL(targetUrl);
      const parsedApp = new URL(rendererIndexUrl);
      return (
        parsedTarget.protocol === 'file:' &&
        (process.platform === 'win32'
          ? parsedTarget.pathname.toLowerCase() === parsedApp.pathname.toLowerCase()
          : parsedTarget.pathname === parsedApp.pathname)
      );
    } catch {
      return false;
    }
  };
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedAppNavigation(targetUrl)) {
      event.preventDefault();
    }
  });
  win.webContents.on('will-redirect', (event, targetUrl) => {
    if (!isAllowedAppNavigation(targetUrl)) {
      event.preventDefault();
    }
  });

  return win;
}

function broadcastModelsCatalogUpdated(): void {
  const { fetchedAt, presets } = storage.listModelsDevPresets();
  const payload = {
    fetchedAt,
    models: storage.listModels(),
    presets,
  };
  broadcastToWindows('models:catalogUpdated', payload);
}

function broadcastConversationTitleUpdated(payload: ConversationTitleUpdatedPayload): void {
  broadcastToWindows('conversations:titleUpdated', payload);
}

function broadcastConversationTitleGenerating(payload: ConversationTitleGeneratingPayload): void {
  broadcastToWindows('conversations:titleGenerating', payload);
}

function bumpTitleVersionAndAbort(conversationId: string): number {
  const next = (titleVersionByConv.get(conversationId) ?? 0) + 1;
  titleVersionByConv.set(conversationId, next);
  const running = activeTitleJobs.get(conversationId);
  if (running) {
    activeTitleJobs.delete(conversationId);
    running.abort();
    broadcastConversationTitleGenerating({ conversationId, generating: false });
  }
  return next;
}

function resolveTitleGenerationTarget(
  settings: UserSettings,
  preferredModelId?: string
): {
  provider: ProviderConfig;
  model: ModelDefinition;
  apiKey?: string;
} {
  const allModels = storage.listModels();
  const allProviders = storage.listProviders();
  const titleCfg = settings.titleGeneration ?? DEFAULT_TITLE_GENERATION_CONFIG;

  const tryResolveByModelId = (modelId: string | undefined) => {
    if (!modelId) return null;
    const model =
      allModels.find((m) => m.id === modelId) ??
      DEFAULT_MODEL_CATALOG.find((m) => m.id === modelId);
    if (!model) return null;
    const provider = allProviders.find((p) => p.id === model.providerId && p.enabled);
    if (!provider) return null;
    const apiKey =
      provider.protocol === 'fixture' ? undefined : storage.getDecryptedApiKey(provider.id);
    if (provider.protocol !== 'fixture' && provider.authMode !== 'none' && !apiKey) {
      return null;
    }
    return { provider, model, apiKey };
  };

  if (titleCfg.modelId && titleCfg.modelId !== 'follow_active') {
    const dedicated = tryResolveByModelId(titleCfg.modelId);
    if (dedicated) return dedicated;
  }

  const preferred =
    tryResolveByModelId(preferredModelId) ?? tryResolveByModelId(settings.activeModelId);
  if (preferred) return preferred;

  // Fallback to raw lookup so error message accurately reports the missing provider API key
  const fallbackModelId =
    (titleCfg.modelId && titleCfg.modelId !== 'follow_active' ? titleCfg.modelId : undefined) ??
    preferredModelId ??
    settings.activeModelId;
  const fallbackModel =
    allModels.find((m) => m.id === fallbackModelId) ??
    DEFAULT_MODEL_CATALOG.find((m) => m.id === fallbackModelId) ??
    allModels[0] ??
    DEFAULT_MODEL_CATALOG[0]!;
  const fallbackProvider =
    allProviders.find((p) => p.id === fallbackModel.providerId) ??
    allProviders.find((p) => p.protocol === 'fixture') ??
    allProviders[0] ?? {
      id: 'fixture',
      name: '本地回放夹具',
      protocol: 'fixture' as const,
      authMode: 'none' as const,
      enabled: true,
      hasStoredSecret: true,
    };
  const fallbackApiKey =
    fallbackProvider.protocol === 'fixture'
      ? undefined
      : storage.getDecryptedApiKey(fallbackProvider.id);

  return {
    provider: fallbackProvider,
    model: fallbackModel,
    apiKey: fallbackApiKey,
  };
}

async function runConversationTitleGeneration(
  conversationId: string,
  options: { force: boolean; preferredModelId?: string }
): Promise<GenerateConversationTitleResult> {
  const conv = storage.listConversations().find((c) => c.id === conversationId);
  if (!conv) {
    return { status: 'skipped', message: '会话不存在' };
  }

  const settings = storage.getSettings();
  const titleCfg = settings.titleGeneration ?? DEFAULT_TITLE_GENERATION_CONFIG;
  const items = storage.getConversationItems(conversationId, { hydrateBlobs: false });
  const completedTurns = countCompletedConversationTurns(items);

  if (!options.force) {
    if (
      !shouldAutoGenerateTitle({
        conversation: conv,
        completedTurns,
        config: titleCfg,
      })
    ) {
      return { status: 'skipped' };
    }
  } else if (items.length === 0) {
    return { status: 'skipped', message: '当前会话尚无内容，无法生成标题' };
  }

  // Abort any prior in-flight title generation for this conversation
  const prevJob = activeTitleJobs.get(conversationId);
  if (prevJob) {
    prevJob.abort();
  }
  const controller = new AbortController();
  activeTitleJobs.set(conversationId, controller);
  const startVersion = titleVersionByConv.get(conversationId) ?? 0;

  broadcastConversationTitleGenerating({ conversationId, generating: true });

  try {
    const target = resolveTitleGenerationTarget(
      settings,
      options.preferredModelId ?? conv.modelId ?? settings.activeModelId
    );
    const adapter = registry.get(target.provider.protocol);

    const outcome = await generateConversationTitle({
      conversationId,
      items,
      currentTitle: conv.title,
      currentTitleSource: conv.titleSource,
      provider: target.provider,
      model: target.model,
      credentials: { mode: target.provider.authMode, apiKey: target.apiKey },
      adapter,
      systemPrompt: resolveSystemPrompt(settings.systemPrompts, 'titleGeneration'),
      timeoutMs: titleCfg.timeoutMs,
      signal: controller.signal,
    });

    if (controller.signal.aborted || activeTitleJobs.get(conversationId) !== controller) {
      return { status: 'skipped', message: '标题生成已取消' };
    }
    if (outcome.status !== 'ok') {
      return { status: outcome.status, message: outcome.message };
    }

    // Re-read latest conversation state to prevent race conditions with manual rename or deletion
    const latestConv = storage.listConversations().find((c) => c.id === conversationId);
    if (!latestConv) {
      return { status: 'skipped', message: '会话已删除' };
    }
    if ((titleVersionByConv.get(conversationId) ?? 0) !== startVersion) {
      return { status: 'skipped', message: '标题已被手动修改，已保留您的标题' };
    }
    if (!options.force && latestConv.titleSource === 'manual') {
      return { status: 'skipped', message: '标题已被手动修改，已保留您的标题' };
    }

    const updated = storage.updateConversation(
      conversationId,
      {
        title: outcome.title,
        titleSource: 'auto',
        titleAutoGeneratedAtTurn: Math.max(1, completedTurns),
      },
      { preserveUpdatedAt: true }
    );

    broadcastConversationTitleUpdated({
      conversationId: updated.id,
      title: updated.title,
      titleSource: updated.titleSource ?? 'auto',
      titleAutoGeneratedAtTurn: updated.titleAutoGeneratedAtTurn,
      updatedAt: updated.updatedAt,
    });

    return {
      status: 'ok',
      conversation: updated,
      title: updated.title,
    };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : '标题生成失败',
    };
  } finally {
    if (activeTitleJobs.get(conversationId) === controller) {
      activeTitleJobs.delete(conversationId);
      broadcastConversationTitleGenerating({ conversationId, generating: false });
    }
  }
}

async function refreshModelsDevInMain(): Promise<ModelsDevRefreshResult> {
  try {
    const snapshot = await fetchModelsDevCatalog();
    const { models, presets } = storage.applyModelsDevSnapshot(snapshot);
    broadcastModelsCatalogUpdated();
    const providerCount = Object.keys(snapshot.providers).length;
    return {
      ok: true,
      fetchedAt: snapshot.fetchedAt,
      providerCount,
      message: `已从 models.dev 同步 ${providerCount} 个供应商目录`,
      models,
      presets,
    };
  } catch (err) {
    const { fetchedAt, presets } = storage.listModelsDevPresets();
    return {
      ok: false,
      fetchedAt,
      providerCount: 0,
      message: err instanceof Error ? err.message : String(err),
      models: storage.listModels(),
      presets,
    };
  }
}

function isTrustedAppUrl(url: string): boolean {
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) {
    try {
      return new URL(url).origin === new URL(devUrl).origin;
    } catch {
      return false;
    }
  }
  try {
    const rendererIndexUrl = pathToFileURL(join(__dirname, '../renderer/index.html')).href;
    const parsedSender = new URL(url);
    const parsedApp = new URL(rendererIndexUrl);
    return (
      parsedSender.protocol === 'file:' &&
      (process.platform === 'win32'
        ? parsedSender.pathname.toLowerCase() === parsedApp.pathname.toLowerCase()
        : parsedSender.pathname === parsedApp.pathname)
    );
  } catch {
    return false;
  }
}

function isTrustedIpcEvent(event: IpcMainInvokeEvent): boolean {
  const senderFrame = event.senderFrame;
  if (!senderFrame) return false;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed() || senderFrame !== win.webContents.mainFrame) {
    return false;
  }
  return isTrustedAppUrl(senderFrame.url || '');
}

function configureDefaultSessionSecurity(): void {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const allowed =
      permission === 'clipboard-sanitized-write' &&
      details.isMainFrame !== false &&
      isTrustedAppUrl(details.requestingUrl || wc.getURL());
    callback(allowed);
  });
  ses.setPermissionCheckHandler(
    (wc, permission, _requestingOrigin, details) =>
      permission === 'clipboard-sanitized-write' &&
      details.isMainFrame !== false &&
      Boolean(wc) &&
      isTrustedAppUrl(wc!.getURL())
  );

  const devUrl = process.env.ELECTRON_RENDERER_URL;
  let devOrigin = '';
  let devWsOrigin = '';
  if (devUrl) {
    try {
      const parsed = new URL(devUrl);
      devOrigin = parsed.origin;
      devWsOrigin = `${parsed.protocol === 'https:' ? 'wss:' : 'ws:'}//${parsed.host}`;
    } catch {
      // ignore
    }
  }

  const cspHeader = devOrigin
    ? `default-src 'self' ${devOrigin}; script-src 'self' 'unsafe-inline' ${devOrigin}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com ${devOrigin}; font-src 'self' data: https://fonts.gstatic.com ${devOrigin}; img-src 'self' data: blob: ${devOrigin}; connect-src 'self' ${devOrigin} ${devWsOrigin}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none';`
    : `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none';`;

  ses.webRequest.onHeadersReceived((details, callback) => {
    const isMainApp =
      details.resourceType === 'mainFrame' &&
      (devOrigin ? details.url.startsWith(devOrigin) : details.url.startsWith('file://'));
    if (!isMainApp) {
      callback({ responseHeaders: details.responseHeaders });
      return;
    }
    const headers: Record<string, string | string[]> = { ...(details.responseHeaders ?? {}) };
    delete headers['content-security-policy'];
    headers['Content-Security-Policy'] = [cspHeader];
    callback({ responseHeaders: headers });
  });

  // Defense-in-depth: block all external http(s)/ws(s) requests from sandboxed subframes
  // (InteractiveWidgetCard / HtmlLivePreview) and any unapproved main-frame remote fetches.
  ses.webRequest.onBeforeRequest((details, callback) => {
    const isSubframe =
      Boolean(details.frame && details.webContents && details.frame !== details.webContents.mainFrame) ||
      details.resourceType === 'subFrame';
    if (isSubframe && /^(https?|wss?):/i.test(details.url)) {
      callback({ cancel: true });
      return;
    }
    callback({ cancel: false });
  });
}

function registerIpcHandlers(): void {
  const handleIpc: typeof electronIpcMain.handle = (channel, listener) => {
    electronIpcMain.handle(channel, (event, ...args) => {
      if (!isTrustedIpcEvent(event)) {
        throw new Error(`Unauthorized IPC sender for channel: ${channel}`);
      }
      return listener(event, ...args);
    });
  };
  const ipcMain = { handle: handleIpc };
  ipcMain.handle('window:getState', (event): WindowStateSnapshot => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) {
      return {
        platform: process.platform,
        isMaximized: false,
        isFullScreen: false,
        isFocused: true,
      };
    }
    return getWindowStateSnapshot(win);
  });
  ipcMain.handle('window:minimize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) win.minimize();
  });
  ipcMain.handle('window:toggleMaximize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return false;
    if (win.isFullScreen()) {
      win.setFullScreen(false);
      return false;
    }
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
    return win.isMaximized();
  });
  ipcMain.handle('window:close', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) win.close();
  });

  ipcMain.handle('settings:get', () => storage.getSettings());
  ipcMain.handle('settings:update', (_e, patch: Partial<UserSettings>) => {
    const updated = storage.updateSettings(patch);
    if (patch.theme !== undefined) {
      syncNativeThemeChrome(updated.theme);
    }
    if (patch.permissionPreset !== undefined) {
      for (const listener of Array.from(permissionPresetListeners)) {
        try {
          listener(updated.permissionPreset);
        } catch {
          // Ignore individual run listener failures
        }
      }
    }
    return updated;
  });

  ipcMain.handle('wallpaper:pick', async (event): Promise<CanvasBackgroundActionResult> => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const openOpts: Electron.OpenDialogOptions = {
      title: '选择主界面背景图',
      properties: ['openFile'],
      filters: [
        { name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif'] },
      ],
    };
    const res = owner
      ? await dialog.showOpenDialog(owner, openOpts)
      : await dialog.showOpenDialog(openOpts);
    if (res.canceled || !res.filePaths[0]) {
      return { ok: false, canceled: true };
    }
    try {
      const saved = storage.saveCanvasBackgroundFromPath(res.filePaths[0]);
      return { ok: true, settings: saved.settings, asset: saved.asset };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : '读取背景图失败',
      };
    }
  });
  ipcMain.handle(
    'wallpaper:save',
    (_e, input: SaveCanvasBackgroundInput): CanvasBackgroundActionResult => {
      try {
        const saved = storage.saveCanvasBackgroundFromBytes(input);
        return { ok: true, settings: saved.settings, asset: saved.asset };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : '保存背景图失败',
        };
      }
    }
  );
  ipcMain.handle('wallpaper:get', () => storage.getCanvasBackgroundAsset());
  ipcMain.handle('wallpaper:clear', (): CanvasBackgroundActionResult => {
    const settings = storage.clearCanvasBackground();
    return { ok: true, settings, asset: null };
  });

  ipcMain.handle('providers:list', () => storage.listProviders());
  ipcMain.handle(
    'providers:save',
    (_e, config: Omit<ProviderConfig, 'hasStoredSecret'> & { apiKey?: string }) => {
      const beforeCount = storage.listModels().length;
      const saved = storage.saveProvider(config);
      if (storage.listModels().length !== beforeCount) {
        broadcastModelsCatalogUpdated();
      }
      return saved;
    }
  );
  ipcMain.handle('providers:delete', (_e, providerId: ProviderId) => {
    storage.deleteProvider(providerId);
  });
  ipcMain.handle('providers:deleteSecret', (_e, providerId: ProviderId) => {
    storage.deleteSecret(providerId);
  });
  ipcMain.handle('providers:test', async (_e, providerId: ProviderId) => {
    const provider = storage.listProviders().find((p) => p.id === providerId);
    if (!provider) {
      return { ok: false, latencyMs: 0, message: `未知提供方：${providerId}` };
    }
    const apiKey = storage.getDecryptedApiKey(providerId);
    const adapter = registry.get(provider.protocol);
    return adapter.testConnection(provider, { mode: provider.authMode, apiKey });
  });

  ipcMain.handle('providers:syncModels', async (_e, providerId: ProviderId) => {
    const provider = storage.listProviders().find((p) => p.id === providerId);
    if (!provider) {
      return { ok: false, latencyMs: 0, message: `未知提供方：${providerId}`, models: storage.listModels() };
    }
    const apiKey = storage.getDecryptedApiKey(providerId);
    const adapter = registry.get(provider.protocol);
    if (!adapter.listModels) {
      return { ok: false, latencyMs: 0, message: '该协议不支持自动拉取模型列表', models: storage.listModels() };
    }
    const start = Date.now();
    try {
      const remoteModels = await adapter.listModels(provider, { mode: provider.authMode, apiKey });
      const latencyMs = Date.now() - start;
      const merged = storage.mergeSyncedProviderModels(providerId, remoteModels, latencyMs);
      return {
        ok: true,
        latencyMs,
        message: `已拉取 ${remoteModels.length} 个模型`,
        models: merged,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: err instanceof Error ? err.message : String(err),
        models: storage.listModels(),
      };
    }
  });

  ipcMain.handle('models:list', () => storage.listModels());
  ipcMain.handle('models:setEnabled', (_e, providerId: ProviderId, modelId: string, enabled: boolean) =>
    storage.setModelEnabled(providerId, modelId, enabled)
  );
  ipcMain.handle('models:addManual', (_e, model: ModelDefinition) => storage.addManualModel(model));
  ipcMain.handle('models:remove', (_e, providerId: ProviderId, modelId: string) =>
    storage.removeModel(providerId, modelId)
  );
  ipcMain.handle('modelsDev:presets', () => storage.listModelsDevPresets());
  ipcMain.handle('modelsDev:refresh', () => refreshModelsDevInMain());

  ipcMain.handle('searchProviders:list', () => storage.listSearchProviders());
  ipcMain.handle('searchProviders:save', (_e, input: SaveSearchProviderInput) =>
    storage.saveSearchProvider(input)
  );
  ipcMain.handle('searchProviders:deleteSecret', (_e, providerId: string) =>
    storage.deleteSearchProviderSecret(providerId)
  );
  ipcMain.handle('searchProviders:test', async (_e, providerId: string, query?: string) => {
    const config = storage.listSearchProviders().find((p) => p.id === providerId);
    if (!config) {
      return { ok: false, latencyMs: 0, message: `未知搜索服务：${providerId}` };
    }
    const credentials = storage.getSearchProviderCredentials(providerId);
    const settings = storage.getSettings();
    const res = await testSearchProvider({
      config,
      credentials,
      commonOptions: settings.webSearch.commonOptions,
      query,
    });
    if (res.ok) {
      storage.recordSearchProviderTest(providerId, res.latencyMs);
    }
    return res;
  });

  ipcMain.handle('skills:list', (_e, projectId?: string) =>
    skillsManager.listSkills(resolveProjectRootById(projectId))
  );
  ipcMain.handle('skills:listScanRoots', (_e, projectId?: string) =>
    skillsManager.listScanRoots(resolveProjectRootById(projectId))
  );
  ipcMain.handle('skills:install', (_e, input: InstallSkillInput) =>
    skillsManager.installSkill(input)
  );
  ipcMain.handle('skills:update', (_e, skillId: string) =>
    skillsManager.updateSkill(skillId)
  );
  ipcMain.handle('skills:updateAll', () => skillsManager.updateAllSkills());
  ipcMain.handle(
    'skills:setConfig',
    (_e, skillId: string, patch: Partial<SkillUserState>, projectId?: string) =>
      skillsManager.setSkillConfig(skillId, patch, resolveProjectRootById(projectId))
  );
  ipcMain.handle('skills:saveMarkdown', (_e, skillId: string, rawMarkdown: string) =>
    skillsManager.saveSkillMarkdown(skillId, rawMarkdown)
  );
  ipcMain.handle('skills:remove', (_e, skillId: string) =>
    skillsManager.removeSkill(skillId)
  );
  ipcMain.handle('skills:pickSource', async (event, mode: 'directory' | 'file') => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const openOpts: Electron.OpenDialogOptions =
      mode === 'directory'
        ? { properties: ['openDirectory'] }
        : {
            properties: ['openFile'],
            filters: [{ name: 'Skill Markdown', extensions: ['md', 'markdown'] }],
          };
    const res = owner
      ? await dialog.showOpenDialog(owner, openOpts)
      : await dialog.showOpenDialog(openOpts);
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });
  ipcMain.handle('skills:openPath', async (_e, targetPath: string) => {
    const raw = typeof targetPath === 'string' ? targetPath.trim() : '';
    if (!raw) {
      return { ok: false, error: '无效路径' };
    }
    const resolved = resolve(raw);
    const allowedPaths = new Set<string>();
    const collectAllowedForRoot = (workspaceRoot?: string) => {
      for (const root of skillsManager.listScanRoots(workspaceRoot)) {
        allowedPaths.add(resolve(root.path));
      }
      for (const sk of skillsManager.listSkills(workspaceRoot)) {
        allowedPaths.add(resolve(sk.installDir));
      }
    };
    collectAllowedForRoot(undefined);
    for (const proj of storage.listProjects()) {
      if (proj.rootPath) {
        collectAllowedForRoot(proj.rootPath);
      }
    }
    if (!allowedPaths.has(resolved)) {
      return { ok: false, error: '仅允许打开已注册的 Skill 目录' };
    }
    if (!existsSync(resolved)) {
      return { ok: false, error: '目录不存在' };
    }
    const err = await shell.openPath(resolved);
    return { ok: !err, error: err || undefined };
  });

  ipcMain.handle('mcp:list', () => mcpManager.getSnapshots(storage.listMcpServers()));
  ipcMain.handle(
    'mcp:save',
    async (
      _e,
      input: SaveMcpServerInput,
      options?: { connect?: boolean }
    ): Promise<McpActionResult> => {
      try {
        const saved = storage.saveMcpServer(input);
        if (!saved.enabled) {
          await mcpManager.disconnect(saved.id);
        } else if (options?.connect) {
          const rt = await mcpManager.connect(saved);
          const snapshot: McpServerSnapshot = { config: saved, runtime: rt };
          return {
            ok: rt.status === 'connected',
            message:
              rt.status === 'connected'
                ? `已连接「${saved.name}」（发现 ${rt.tools.length} 个工具）`
                : rt.lastError || `连接「${saved.name}」失败`,
            snapshot,
          };
        } else {
          broadcastMcpStatusUpdated();
        }
        return {
          ok: true,
          message: `已保存「${saved.name}」`,
          snapshot: {
            config: saved,
            runtime: mcpManager.getRuntimeState(saved.id),
          },
        };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : '保存 MCP 服务器配置失败',
        };
      }
    }
  );
  ipcMain.handle('mcp:delete', async (_e, serverId: string) => {
    await mcpManager.disconnect(serverId, { removeRuntime: true });
    const removed = storage.deleteMcpServer(serverId);
    broadcastMcpStatusUpdated();
    return {
      ok: removed,
      message: removed ? '已删除 MCP 服务器' : '未找到该 MCP 服务器',
    };
  });
  ipcMain.handle('mcp:connect', async (_e, serverId: string): Promise<McpActionResult> => {
    const cfg = storage.listMcpServers().find((s) => s.id === serverId);
    if (!cfg) return { ok: false, message: '未找到对应的 MCP 服务器' };
    const rt = await mcpManager.connect(cfg);
    return {
      ok: rt.status === 'connected',
      message:
        rt.status === 'connected'
          ? `已连接「${cfg.name}」（${rt.tools.length} 个工具）`
          : rt.lastError || '连接失败',
      snapshot: { config: cfg, runtime: rt },
    };
  });
  ipcMain.handle('mcp:disconnect', async (_e, serverId: string): Promise<McpActionResult> => {
    const cfg = storage.listMcpServers().find((s) => s.id === serverId);
    const rt = await mcpManager.disconnect(serverId);
    return {
      ok: true,
      message: cfg ? `已断开「${cfg.name}」` : '已断开连接',
      snapshot: cfg ? { config: cfg, runtime: rt } : undefined,
    };
  });
  ipcMain.handle('mcp:refreshTools', async (_e, serverId: string): Promise<McpActionResult> => {
    const cfg = storage.listMcpServers().find((s) => s.id === serverId);
    if (!cfg) return { ok: false, message: '未找到对应的 MCP 服务器' };
    const rt = await mcpManager.refreshTools(cfg);
    return {
      ok: rt.status === 'connected' && !rt.lastError,
      message: rt.lastError
        ? rt.lastError
        : `已刷新工具列表（共 ${rt.tools.length} 个工具）`,
      snapshot: { config: cfg, runtime: rt },
    };
  });
  ipcMain.handle(
    'mcp:setToolEnabled',
    (_e, serverId: string, toolName: string, enabled: boolean): McpServerSnapshot | null => {
      const updated = storage.setMcpToolEnabled(serverId, toolName, enabled);
      if (!updated) return null;
      broadcastMcpStatusUpdated();
      return { config: updated, runtime: mcpManager.getRuntimeState(serverId) };
    }
  );
  ipcMain.handle('mcp:importJson', async (_e, rawJson: string): Promise<McpImportResult> => {
    try {
      const parsedList = parseMcpServersJson(rawJson);
      const savedConfigs = parsedList.map((item) => storage.saveMcpServer(item));
      broadcastMcpStatusUpdated();
      // Auto-connect imported enabled servers in background
      for (const cfg of savedConfigs) {
        if (cfg.enabled && cfg.autoConnect) {
          mcpManager.connect(cfg).catch((err) => {
            console.warn('[mcp] background connect failed after import:', cfg.id, err);
          });
        }
      }
      const snapshots = mcpManager.getSnapshots(storage.listMcpServers());
      return {
        ok: true,
        importedCount: savedConfigs.length,
        message: `已导入 ${savedConfigs.length} 个 MCP 服务器`,
        snapshots,
      };
    } catch (err) {
      return {
        ok: false,
        importedCount: 0,
        message: err instanceof Error ? err.message : '导入 JSON 失败',
        snapshots: mcpManager.getSnapshots(storage.listMcpServers()),
      };
    }
  });

  ipcMain.handle('projects:list', () => storage.listProjects());
  ipcMain.handle('projects:create', (_e, input: { name: string; rootPath?: string }) =>
    storage.createProject(input)
  );
  ipcMain.handle(
    'projects:update',
    (_e, projectId: string, patch: Partial<Pick<WorkspaceProject, 'name' | 'rootPath'>>) =>
      storage.updateProject(projectId, patch)
  );
  ipcMain.handle('projects:delete', (_e, projectId: string) => {
    storage.deleteProject(projectId);
  });
  ipcMain.handle('dialog:pickDirectory', async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const openOpts: Electron.OpenDialogOptions = { properties: ['openDirectory'] };
    const res = owner
      ? await dialog.showOpenDialog(owner, openOpts)
      : await dialog.showOpenDialog(openOpts);
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });
  ipcMain.handle('workspace:listFiles', async (_e, projectId: string, query?: string) => {
    const root = storage.getProjectRootById(projectId);
    if (!root) return [];
    return listWorkspaceFilesAsync(root, query ?? '', 40);
  });
  const SAFE_SYSTEM_OPEN_EXTS = new Set([
    'pdf',
    'png',
    'jpg',
    'jpeg',
    'webp',
    'gif',
    'avif',
    'bmp',
    'ico',
    'svg',
    'docx',
    'doc',
    'xlsx',
    'xls',
    'csv',
    'tsv',
    'pptx',
    'ppt',
    'txt',
    'md',
    'markdown',
    'json',
    'xml',
    'yaml',
    'yml',
    'mp4',
    'mov',
    'webm',
    'mp3',
    'wav',
    'ogg',
    'flac',
    'epub',
    'rtf',
    'odt',
    'ods',
    'odp',
    'zip',
    'tar',
    'gz',
  ]);

  const isInsideDir = (rootDir: string, candidate: string): boolean => {
    const rel = relative(rootDir, candidate);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  };

  const canonicalizeBestEffort = (absPath: string): string => {
    try {
      return realpathSync(absPath);
    } catch {
      let current = absPath;
      const tail: string[] = [];
      for (let i = 0; i < 32; i++) {
        const parent = dirname(current);
        if (parent === current) break;
        tail.unshift(basename(current));
        current = parent;
        if (existsSync(current)) {
          try {
            return join(realpathSync(current), ...tail);
          } catch {
            break;
          }
        }
      }
      return absPath;
    }
  };

  const resolveLocalFileTarget = (input: {
    projectId?: string;
    filePath: string;
  }):
    | { ok: true; targetPath: string; displayPath: string }
    | { ok: false; error: string } => {
    const rawInput = (input?.filePath ?? '').replace(/\s*·\s*L\d+(?:-L\d+)?$/i, '').trim();
    if (!rawInput) {
      return { ok: false, error: '文件路径为空' };
    }
    if (/^(\\\\|\/\/)/.test(rawInput)) {
      return { ok: false, error: '出于安全策略限制，禁止访问网络共享路径（UNC）' };
    }

    const expanded =
      rawInput.startsWith('~/') || rawInput === '~'
        ? join(homedir(), rawInput.slice(2))
        : rawInput;
    if (/^(\\\\|\/\/)/.test(expanded)) {
      return { ok: false, error: '出于安全策略限制，禁止访问网络共享路径（UNC）' };
    }

    const projectRoot = input?.projectId ? storage.getProjectRootById(input.projectId) : undefined;
    if (!projectRoot) {
      return { ok: false, error: '当前项目未绑定本地目录，出于安全策略禁止读取工作区外文件' };
    }
    const realProjectRoot = canonicalizeBestEffort(resolve(projectRoot));

    let targetPath = expanded;
    if (!isAbsolute(expanded)) {
      targetPath = resolve(realProjectRoot, expanded);
    } else {
      targetPath = resolve(expanded);
      if (!existsSync(targetPath)) {
        const candidates: string[] = [];
        if (expanded.startsWith('/mnt/data/')) {
          candidates.push(resolve(realProjectRoot, expanded.slice('/mnt/data/'.length)));
        }
        candidates.push(resolve(realProjectRoot, expanded.replace(/^\/+/, '')));
        for (const candidate of candidates) {
          if (isInsideDir(realProjectRoot, candidate) && existsSync(candidate)) {
            targetPath = candidate;
            break;
          }
        }
      }
    }

    const realTarget = canonicalizeBestEffort(targetPath);
    if (!isInsideDir(realProjectRoot, realTarget)) {
      return { ok: false, error: '出于安全策略限制，禁止访问工作区目录以外的文件' };
    }

    const realAppDataDir = canonicalizeBestEffort(storage.getDataDir());
    if (isInsideDir(realAppDataDir, realTarget)) {
      return { ok: false, error: '出于安全策略限制，禁止访问应用数据目录' };
    }

    const lowerNorm = realTarget.replace(/\\/g, '/').toLowerCase();
    const blockedSubstrings = [
      '/.ssh/',
      '/.aws/',
      '/.gnupg/',
      '/.kube/',
      '/.config/gh/',
      '/etc/shadow',
      '/etc/gshadow',
      'secrets.enc.json',
    ];
    const blockedSuffixes = [
      '/.npmrc',
      '/.netrc',
      '/.git-credentials',
      '/providers.json',
      '/mcp-servers.json',
    ];
    if (
      blockedSubstrings.some((s) => lowerNorm.includes(s)) ||
      blockedSuffixes.some((s) => lowerNorm.endsWith(s))
    ) {
      return { ok: false, error: '出于安全策略限制，禁止访问敏感凭据文件' };
    }

    const displayPath = relative(realProjectRoot, realTarget).replace(/\\/g, '/');
    return { ok: true, targetPath: realTarget, displayPath };
  };

  ipcMain.handle(
    'workspace:readFileForPreview',
    async (_e, input: ReadLocalFilePreviewInput): Promise<ReadLocalFilePreviewResult> => {
      const rawInput = (input?.filePath ?? '').trim();
      const resolvedTarget = resolveLocalFileTarget(input);
      if (!resolvedTarget.ok) {
        return { ok: false, error: resolvedTarget.error };
      }
      const { targetPath, displayPath } = resolvedTarget;

      try {
        const st = await stat(targetPath);
        if (!st.isFile()) {
          return {
            ok: false,
            unsupportedPreview: true,
            resolvedPath: targetPath,
            displayPath,
            error: '目标路径是目录或非常规文件，暂不支持预览',
          };
        }

        const ext = targetPath.split('.').pop()?.toLowerCase() ?? '';

        const IMAGE_MIME_MAP: Record<string, string> = {
          png: 'image/png',
          jpg: 'image/jpeg',
          jpeg: 'image/jpeg',
          webp: 'image/webp',
          gif: 'image/gif',
          avif: 'image/avif',
          bmp: 'image/bmp',
          ico: 'image/x-icon',
        };
        const imageMime = IMAGE_MIME_MAP[ext];
        if (imageMime) {
          const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
          if (st.size > MAX_IMAGE_BYTES) {
            return {
              ok: false,
              unsupportedPreview: true,
              resolvedPath: targetPath,
              displayPath,
              error: `图片体积超过 10 MB（当前 ${Math.round(st.size / 1024 / 1024)} MB），暂不支持在侧边栏直接预览`,
            };
          }
          const fh = await openFile(targetPath, 'r');
          let imgBuf: Buffer;
          try {
            imgBuf = Buffer.allocUnsafe(st.size);
            const { bytesRead } = await fh.read(imgBuf, 0, st.size, 0);
            imgBuf = imgBuf.subarray(0, bytesRead);
          } finally {
            await fh.close();
          }
          return {
            ok: true,
            title: basename(targetPath),
            resolvedPath: targetPath,
            displayPath,
            kind: 'image',
            language: ext,
            content: `data:${imageMime};base64,${imgBuf.toString('base64')}`,
            truncated: false,
          };
        }

        const MAX_PREVIEW_BYTES = 512 * 1024;
        const readBytes = Math.min(st.size, MAX_PREVIEW_BYTES);
        const fh = await openFile(targetPath, 'r');
        let buf: Buffer;
        try {
          buf = Buffer.allocUnsafe(readBytes);
          const { bytesRead } = await fh.read(buf, 0, readBytes, 0);
          buf = buf.subarray(0, bytesRead);
        } finally {
          await fh.close();
        }

        const probeLen = Math.min(buf.length, 4096);
        for (let i = 0; i < probeLen; i++) {
          if (buf[i] === 0) {
            return {
              ok: false,
              unsupportedPreview: true,
              resolvedPath: targetPath,
              displayPath,
              error: '该文件为二进制格式，暂不支持在侧边栏直接文本预览',
            };
          }
        }

        const truncated = st.size > MAX_PREVIEW_BYTES;
        let content = buf.toString('utf8');
        if (truncated) {
          content += `\n\n// …文件体积超过 512 KB，预览已截断（完整大小 ${Math.round(st.size / 1024)} KB）`;
        }

        const langMap: Record<string, string> = {
          ts: 'typescript',
          tsx: 'tsx',
          mts: 'typescript',
          cts: 'typescript',
          js: 'javascript',
          jsx: 'jsx',
          mjs: 'javascript',
          cjs: 'javascript',
          json: 'json',
          css: 'css',
          scss: 'css',
          html: 'html',
          htm: 'html',
          xml: 'xml',
          svg: 'svg',
          csv: 'csv',
          tsv: 'tsv',
          mmd: 'mermaid',
          mermaid: 'mermaid',
          md: 'markdown',
          markdown: 'markdown',
          mdx: 'markdown',
          py: 'python',
          rs: 'rust',
          go: 'go',
          java: 'java',
          c: 'c',
          h: 'c',
          cpp: 'cpp',
          cc: 'cpp',
          hpp: 'cpp',
          sh: 'bash',
          bash: 'bash',
          zsh: 'bash',
          yaml: 'yaml',
          yml: 'yaml',
          toml: 'toml',
          ini: 'ini',
          sql: 'sql',
          vue: 'html',
          svelte: 'html',
        };
        const previewKind: ReadLocalFilePreviewResult['kind'] =
          ext === 'md' || ext === 'markdown' || ext === 'mdx'
            ? 'markdown'
            : ext === 'html' || ext === 'htm'
              ? 'html'
              : ext === 'mmd' || ext === 'mermaid'
                ? 'mermaid'
                : 'code';

        return {
          ok: true,
          title: basename(targetPath),
          resolvedPath: targetPath,
          displayPath,
          kind: previewKind,
          language: langMap[ext] ?? 'text',
          content,
          truncated,
        };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT') {
          return { ok: false, error: `未找到本地文件：${rawInput}` };
        }
        if (code === 'EACCES' || code === 'EPERM') {
          return { ok: false, error: `无权限读取该文件：${rawInput}` };
        }
        return {
          ok: false,
          error: `读取本地文件失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  );

  ipcMain.handle(
    'workspace:openLocalFile',
    async (_e, input: OpenLocalFileInput): Promise<OpenLocalFileResult> => {
      const resolvedTarget = resolveLocalFileTarget(input);
      if (!resolvedTarget.ok) {
        return { ok: false, error: resolvedTarget.error };
      }
      const { targetPath } = resolvedTarget;

      try {
        const realTarget = await realpath(targetPath);
        const st = await stat(realTarget);
        const realExt = realTarget.includes('.')
          ? (realTarget.split('.').pop()?.toLowerCase() ?? '')
          : '';
        // Strict allowlist: only non-executable documents/media/archives open via shell.openPath.
        // Directories, macOS .app/.pkg bundles, executables, scripts, and unknown types reveal in folder.
        if (input.revealInFolder || !st.isFile() || !SAFE_SYSTEM_OPEN_EXTS.has(realExt)) {
          shell.showItemInFolder(realTarget);
          return { ok: true, action: 'revealed', resolvedPath: realTarget };
        }
        const err = await shell.openPath(realTarget);
        if (err) {
          return { ok: false, error: `系统打开失败：${err}` };
        }
        return { ok: true, action: 'opened', resolvedPath: realTarget };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT') {
          return { ok: false, error: '文件不存在或已被移动' };
        }
        return {
          ok: false,
          error: `系统打开失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  );

  ipcMain.handle('conversations:list', (_e, projectId?: string) => storage.listConversations(projectId));
  ipcMain.handle(
    'conversations:create',
    (_e, input: { projectId: string; title?: string; titleSource?: ConversationTitleSource }) =>
      storage.createConversation(input)
  );
  ipcMain.handle(
    'conversations:update',
    (
      _e,
      conversationId: string,
      patch: Partial<
        Pick<
          Conversation,
          'title' | 'titleSource' | 'titleAutoGeneratedAtTurn' | 'pinned' | 'archived' | 'projectId'
        >
      >
    ) => {
      if (patch.title !== undefined && patch.titleSource !== 'auto') {
        const cur = storage.listConversations().find((c) => c.id === conversationId);
        if (patch.titleSource === 'manual' || (cur && patch.title.trim() !== cur.title)) {
          bumpTitleVersionAndAbort(conversationId);
        }
      }
      return storage.updateConversation(conversationId, patch);
    }
  );
  ipcMain.handle(
    'conversations:generateTitle',
    (_e, conversationId: string, options?: GenerateConversationTitleOptions) =>
      runConversationTitleGeneration(conversationId, {
        force: options?.force ?? true,
      })
  );
  ipcMain.handle('conversations:delete', (_e, conversationId: string) => {
    abortActiveRunForConversation(conversationId);
    void backgroundTaskManager?.stopAllForConversation(conversationId);
    bumpTitleVersionAndAbort(conversationId);
    titleVersionByConv.delete(conversationId);
    const removed = storage.deleteConversation(conversationId);
    sessionAllowedByConv.delete(conversationId);
    if (removed.removedBlobIds.size > 0 || removed.removedDocIds.size > 0) {
      scheduleAssetGc({
        onlyBlobIds: removed.removedBlobIds,
        onlyDocIds: removed.removedDocIds,
      });
    }
  });
  ipcMain.handle('conversations:deleteBatch', (_e, conversationIds: string[]) => {
    const uniqueIds = Array.from(new Set(conversationIds)).filter(Boolean);
    if (uniqueIds.length === 0) return;
    for (const id of uniqueIds) {
      abortActiveRunForConversation(id);
      void backgroundTaskManager?.stopAllForConversation(id);
      bumpTitleVersionAndAbort(id);
      titleVersionByConv.delete(id);
      sessionAllowedByConv.delete(id);
    }
    const removed = storage.deleteConversations(uniqueIds);
    if (removed.removedBlobIds.size > 0 || removed.removedDocIds.size > 0) {
      scheduleAssetGc({
        onlyBlobIds: removed.removedBlobIds,
        onlyDocIds: removed.removedDocIds,
      });
    }
  });
  ipcMain.handle('conversations:items', (_e, conversationId: string) =>
    activeRunByConv.has(conversationId)
      ? storage.getConversationItems(conversationId)
      : storage.repairConversationHistory(conversationId)
  );
  ipcMain.handle(
    'conversations:truncateBeforeTurn',
    (_e, conversationId: string, turnId: string) => {
      abortActiveRunForConversation(conversationId);
      bumpTitleVersionAndAbort(conversationId);
      const removed = storage.truncateConversationBeforeTurn(conversationId, turnId);
      if (removed.removedBlobIds.size > 0 || removed.removedDocIds.size > 0) {
        scheduleAssetGc({
          onlyBlobIds: removed.removedBlobIds,
          onlyDocIds: removed.removedDocIds,
        });
      }
    }
  );
  ipcMain.handle('artifacts:list', (_e, conversationId: string) => storage.listArtifacts(conversationId));

  ipcMain.handle('context:usage', async (_e, conversationId: string, requestedModelId?: string) => {
    const settings = storage.getSettings();
    const conv = conversationId
      ? storage.listConversations().find((c) => c.id === conversationId)
      : undefined;
    const workspaceRoot = resolveProjectRootById(conv?.projectId);
    const webSearchRuntime = resolveActiveWebSearch(settings);
    const skills = skillsManager.listSkills(workspaceRoot);
    const mcpConfigs = storage.listMcpServers();
    const mcpSnapshots = mcpManager.getSnapshots(mcpConfigs);
    const mcpTools = mcpManager.getActiveTools(mcpConfigs, settings.activeAgentMode);
    const sandboxCaps = await detectSandboxCapabilitiesAsync();
    const modeCfg = resolveAgentModeConfig(settings.activeAgentMode, settings, {
      webSearch: webSearchRuntime,
      skills,
      mcpTools,
      mcpSnapshots,
      sandboxCapabilities: sandboxCaps,
    });
    const allModels = storage.listModels();
    const targetModelId = requestedModelId ?? settings.activeModelId;
    const model =
      allModels.find((m) => m.id === targetModelId) ??
      DEFAULT_MODEL_CATALOG.find((m) => m.id === targetModelId) ??
      allModels[0] ??
      DEFAULT_MODEL_CATALOG[0]!;
    const items = conversationId
      ? storage.getConversationItems(conversationId, { hydrateBlobs: false })
      : [];
    return buildContextUsageSnapshot({
      items,
      modelContextWindow: model.contextWindowTokens,
      systemPrompt: modeCfg.systemPrompt,
      tools: modeCfg.tools,
    });
  });

  ipcMain.handle('context:compact', async (_e, conversationId: string): Promise<CompactContextResult> => {
    const settings = storage.getSettings();
    const conv = storage.listConversations().find((c) => c.id === conversationId);
    const workspaceRoot = resolveProjectRootById(conv?.projectId);
    const webSearchRuntime = resolveActiveWebSearch(settings);
    const skills = skillsManager.listSkills(workspaceRoot);
    const mcpConfigs = storage.listMcpServers();
    const mcpSnapshots = mcpManager.getSnapshots(mcpConfigs);
    const mcpTools = mcpManager.getActiveTools(mcpConfigs, settings.activeAgentMode);
    const sandboxCaps = await detectSandboxCapabilitiesAsync();
    const modeCfg = resolveAgentModeConfig(settings.activeAgentMode, settings, {
      webSearch: webSearchRuntime,
      skills,
      mcpTools,
      mcpSnapshots,
      sandboxCapabilities: sandboxCaps,
    });
    const allModels = storage.listModels();
    const model =
      allModels.find((m) => m.id === settings.activeModelId) ??
      DEFAULT_MODEL_CATALOG.find((m) => m.id === settings.activeModelId) ??
      allModels[0] ??
      DEFAULT_MODEL_CATALOG[0]!;
    const allProviders = storage.listProviders();
    const provider =
      allProviders.find((p) => p.id === model.providerId) ??
      allProviders.find((p) => p.protocol === 'fixture') ??
      allProviders[0] ?? {
        id: 'fixture',
        name: '本地回放夹具',
        protocol: 'fixture' as const,
        authMode: 'none' as const,
        enabled: true,
        hasStoredSecret: true,
      };
    const items = storage.getConversationItems(conversationId);
    const startRevision = storage.getConversationRevision(conversationId);

    const currentUsage = buildContextUsageSnapshot({
      items,
      modelContextWindow: model.contextWindowTokens,
      systemPrompt: modeCfg.systemPrompt,
      tools: modeCfg.tools,
    });

    const apiKey =
      provider.protocol === 'fixture' ? undefined : storage.getDecryptedApiKey(provider.id);

    if (providerRequiresSecret(provider) && !apiKey) {
      return {
        status: 'error',
        message: `尚未配置 ${provider.name} 的 API Key，无法调用模型压缩上下文`,
        usage: currentUsage,
      };
    }

    try {
      const adapter = registry.get(provider.protocol);
      const outcome = await compactConversationHistory({
        conversationId,
        items,
        provider,
        model,
        credentials: { mode: provider.authMode, apiKey },
        adapter,
        systemPrompt: modeCfg.systemPrompt,
        compactionSystemPrompt: resolveSystemPrompt(settings.systemPrompts, 'contextCompaction'),
        tools: modeCfg.tools,
        automatic: false,
      });

      if (outcome.status === 'limit') {
        return {
          status: 'limit',
          message: outcome.message,
          usage: outcome.usage,
        };
      }

      if (
        storage.getConversationRevision(conversationId) !== startRevision ||
        !storage.listConversations().some((c) => c.id === conversationId)
      ) {
        return {
          status: 'limit',
          message: '会话在压缩期间发生变更，已安全取消提交',
          usage: currentUsage,
        };
      }

      storage.replaceConversationItems(conversationId, outcome.nextItems);
      return {
        status: 'ok',
        usage: outcome.usage,
        compactionItem: outcome.compactionItem,
        items: outcome.nextItems,
      };
    } catch (err) {
      return {
        status: 'error',
        message: err instanceof Error ? err.message : '上下文压缩失败，请稍后重试',
        usage: currentUsage,
      };
    }
  });

  ipcMain.handle(
    'documents:parse',
    async (_e, input: ParseDocumentInput): Promise<ParseDocumentResult> => {
      try {
        const bytes =
          input.bytes instanceof Uint8Array
            ? input.bytes
            : new Uint8Array(input.bytes as ArrayBufferLike);
        const outcome = await documentStore.ingestDocument({
          fileName: input.fileName,
          mimeType: input.mimeType,
          bytes,
          preferVision: input.preferVision,
        });
        return {
          ok: true,
          attachment: outcome.attachment,
          warning: outcome.warning,
        };
      } catch (err) {
        if (err instanceof DocumentValidationError) {
          return { ok: false, error: err.message };
        }
        return {
          ok: false,
          error:
            err instanceof Error
              ? `文档解析失败：${err.message}`
              : '文档解析失败，请确认文件未损坏',
        };
      }
    }
  );

  ipcMain.handle('sandbox:capabilities', async () => detectSandboxCapabilitiesAsync());
  ipcMain.handle('approval:listSessionRules', (_e, conversationId: string) =>
    Array.from(sessionAllowedByConv.get(conversationId) ?? [])
  );
  ipcMain.handle('approval:clearSessionRules', (_e, conversationId: string) => {
    sessionAllowedByConv.delete(conversationId);
  });

  ipcMain.handle(
    'bgTasks:list',
    (_e, conversationId?: string): BackgroundTaskSnapshot[] =>
      backgroundTaskManager.listTasks(conversationId)
  );
  ipcMain.handle(
    'bgTasks:getOutput',
    (_e, taskId: string, tailLines?: number): BackgroundTaskOutputSnapshot | null =>
      backgroundTaskManager.getOutputSnapshot(taskId, tailLines)
  );
  ipcMain.handle('bgTasks:stop', async (_e, taskId: string) => {
    const res = await backgroundTaskManager.stopTask(undefined, taskId);
    return res.ok ? { ok: true, snapshot: res.snapshot } : { ok: false, error: res.error };
  });
  ipcMain.handle('bgTasks:remove', (_e, taskId: string) =>
    backgroundTaskManager.removeTask(taskId)
  );
  ipcMain.handle('shell:openExternal', async (_e, rawUrl: string) => {
    try {
      const parsed = new URL(String(rawUrl ?? '').trim());
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'mailto:') {
        return {
          ok: false,
          error: `已拦截非安全协议（${parsed.protocol}），仅允许打开 http / https / mailto 链接`,
        };
      }
      await shell.openExternal(parsed.toString());
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : '无法解析或打开该链接',
      };
    }
  });
  ipcMain.handle('clipboard:writeText', (_e, text: string) => {
    try {
      clipboard.writeText(typeof text === 'string' ? text : String(text ?? ''));
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : '写入系统剪贴板失败',
      };
    }
  });
  ipcMain.handle('edit:action', (event, action: 'cut' | 'copy' | 'paste' | 'selectAll') => {
    const wc = event.sender;
    if (!wc || wc.isDestroyed()) return { ok: false };
    switch (action) {
      case 'cut':
        wc.cut();
        return { ok: true };
      case 'copy':
        wc.copy();
        return { ok: true };
      case 'paste':
        wc.paste();
        return { ok: true };
      case 'selectAll':
        wc.selectAll();
        return { ok: true };
      default:
        return { ok: false };
    }
  });

  ipcMain.handle('run:start', async (event, input: StartRunInput) => {
    abortActiveRunForConversation(input.conversationId);

    const runId = randomUUID();
    const turnId = randomUUID();
    const controller = new AbortController();
    activeRuns.set(runId, {
      runId,
      conversationId: input.conversationId,
      webContentsId: event.sender.id,
      agentMode: input.agentMode,
      controller,
    });
    activeRunByConv.set(input.conversationId, runId);

    const allModels = storage.listModels();
    const allProviders = storage.listProviders();
    const model =
      allModels.find((m) => m.id === input.modelId) ??
      DEFAULT_MODEL_CATALOG.find((m) => m.id === input.modelId) ??
      allModels[0] ??
      DEFAULT_MODEL_CATALOG[0]!;
    const provider =
      allProviders.find((p) => p.id === model.providerId) ??
      allProviders.find((p) => p.protocol === 'fixture') ??
      allProviders[0] ?? {
        id: 'fixture',
        name: '本地回放夹具',
        protocol: 'fixture' as const,
        authMode: 'none' as const,
        enabled: true,
        hasStoredSecret: true,
      };

    const apiKey = provider.protocol === 'fixture' ? undefined : storage.getDecryptedApiKey(provider.id);

    const conv = storage.listConversations().find((c) => c.id === input.conversationId);
    const workspaceRoot = storage.getProjectRootById(conv?.projectId);

    let sessionAllowed = sessionAllowedByConv.get(input.conversationId);
    if (!sessionAllowed) {
      sessionAllowed = new Set<string>();
      sessionAllowedByConv.set(input.conversationId, sessionAllowed);
    }

    const emit = (ev: RunEvent) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('run:event', ev);
      }
    };

    const userItem: ConversationItem = {
      id: `${turnId}_user`,
      conversationId: input.conversationId,
      turnId,
      createdAt: new Date().toISOString(),
      type: 'user_message',
      text: input.prompt,
      attachmentIds: input.attachmentIds,
      attachments: input.attachments && input.attachments.length > 0 ? input.attachments : undefined,
      ...(input.quotedReply ? { quotedReply: input.quotedReply } : {}),
    };
    storage.appendConversationItem(input.conversationId, userItem);

    // Defer execution until after `run:start` IPC returns `{ runId, turnId }` so the renderer
    // never observes a synchronous `run.error` before registering `runId`.
    setImmediate(() => {
      void (async () => {
        let livePermissionPreset: PermissionPresetId = input.permissionPreset;
        const runPresetSubscribers = new Set<(preset: PermissionPresetId) => void>();
        const onPresetChanged = (nextPreset: PermissionPresetId) => {
          livePermissionPreset = nextPreset;
          for (const sub of Array.from(runPresetSubscribers)) {
            try {
              sub(nextPreset);
            } catch {
              // Ignore subscriber error
            }
          }
        };
        permissionPresetListeners.add(onPresetChanged);
        try {
          if (controller.signal.aborted) {
            emit({ type: 'run.cancelled', runId, conversationId: input.conversationId });
            return;
          }
          if (providerRequiresSecret(provider) && !apiKey) {
            emit({
              type: 'run.error',
              runId,
              conversationId: input.conversationId,
              code: 'auth_failed',
              message: `尚未配置 ${provider.name} 的 API Key。请打开「设置 → 模型提供方」填写密钥，或切换至「本地回放夹具」离线体验。`,
              retryable: false,
            });
            return;
          }

          const adapter = registry.get(provider.protocol);
          // Self-heal any dangling tool calls left from a prior crash/abort before continuing
          const initialHistory = storage.repairConversationHistory(
            input.conversationId,
            '上一轮工具调用已被中断，未完成执行。'
          );
          const settings = storage.getSettings();
          const sandboxCaps = await detectSandboxCapabilitiesAsync();

          // Resolve optional Decision Model target (dedicated fast model or follow active model)
          let decisionModelTarget: DecisionModelTarget | undefined;
          if (settings.decisionModel.mode !== 'off') {
            const requestedModelId = settings.decisionModel.modelId;
            if (requestedModelId && requestedModelId !== 'follow_active') {
              const dmModel = allModels.find((m) => m.id === requestedModelId);
              const dmProvider = dmModel
                ? allProviders.find((p) => p.id === dmModel.providerId && p.enabled)
                : undefined;
              const dmApiKey =
                dmProvider && dmProvider.protocol !== 'fixture'
                  ? storage.getDecryptedApiKey(dmProvider.id)
                  : undefined;
              if (dmModel && dmProvider && (!providerRequiresSecret(dmProvider) || dmApiKey)) {
                decisionModelTarget = {
                  provider: dmProvider,
                  model: dmModel,
                  credentials: { mode: dmProvider.authMode, apiKey: dmApiKey },
                  adapter: registry.get(dmProvider.protocol),
                };
              }
            }
            if (!decisionModelTarget && provider.protocol !== 'fixture') {
              decisionModelTarget = {
                provider,
                model,
                credentials: { mode: provider.authMode, apiKey },
                adapter,
              };
            }
          }

          const webSearchRuntime = resolveActiveWebSearch(settings, input.webSearchEnabled);
          const attachedDocIds = collectConversationDocumentIds(initialHistory);
          const availableSkills = skillsManager.listSkills(workspaceRoot);
          const enabledSlugs = availableSkills.filter((s) => s.enabled).map((s) => s.slug);
          const parsedInvocations = extractLeadingSkillInvocations(input.prompt, enabledSlugs);
          const invokedSkillSlugs = Array.from(
            new Set([...(input.activeSkillSlugs ?? []), ...parsedInvocations.slugs])
          );
          const mcpConfigs = storage.listMcpServers();
          const mcpSnapshots = mcpManager.getSnapshots(mcpConfigs);
          const mcpTools = mcpManager.getActiveTools(mcpConfigs, input.agentMode);
          const mountedToolNames = new Set<string>([
            ...INTERACTIVE_TOOLS.map((t) => t.name),
            ...(input.agentMode === 'task' ? MVP_WORKSPACE_TOOLS.map((t) => t.name) : []),
            ...(webSearchRuntime ? webSearchRuntime.tools.map((t) => t.name) : []),
            ...(attachedDocIds.length > 0 ? DOCUMENT_ATTACHMENT_TOOLS.map((t) => t.name) : []),
            ...(availableSkills.some((s) => s.enabled) ? SKILL_TOOLS.map((t) => t.name) : []),
            ...mcpTools.map((t) => t.name),
          ]);
          const hasUnmountedHistoricalTools = initialHistory.some(
            (item) => item.type === 'tool_call' && !mountedToolNames.has(item.toolName)
          );
          const modeCfg = resolveAgentModeConfig(input.agentMode, settings, {
            webSearch: webSearchRuntime,
            hasAttachedDocuments: attachedDocIds.length > 0,
            skills: availableSkills,
            invokedSkillSlugs,
            mcpTools,
            mcpSnapshots,
            hasUnmountedHistoricalTools,
            sandboxCapabilities: sandboxCaps,
          });

          let runCompletedCleanly = false;
          for await (const ev of runAgentLoop({
            runId,
            conversationId: input.conversationId,
            turnId,
            provider,
            model,
            credentials: { mode: provider.authMode, apiKey },
            adapter,
            systemPrompt: modeCfg.systemPrompt,
            compactionSystemPrompt: resolveSystemPrompt(settings.systemPrompts, 'contextCompaction'),
            decisionModelSystemPrompt: resolveSystemPrompt(settings.systemPrompts, 'decisionModel'),
            initialHistory,
            thinkingEffort: input.thinkingEffort,
            permissionPreset: input.permissionPreset,
            getPermissionPreset: () => livePermissionPreset,
            subscribePermissionPreset: (listener) => {
              runPresetSubscribers.add(listener);
              return () => {
                runPresetSubscribers.delete(listener);
              };
            },
            workspaceRoot: input.agentMode === 'task' ? workspaceRoot : undefined,
            webSearch: webSearchRuntime?.context,
            documents:
              attachedDocIds.length > 0
                ? {
                    store: documentStore,
                    allowedDocIds: attachedDocIds,
                    supportsVision: model.capabilities.vision,
                  }
                : undefined,
            skills:
              availableSkills.some((s) => s.enabled)
                ? {
                    manager: skillsManager,
                    workspaceRoot,
                  }
                : undefined,
            mcp: mcpTools.length > 0 ? { manager: mcpManager } : undefined,
            backgroundTasks: backgroundTaskManager,
            tools: modeCfg.tools,
            maxSteps: modeCfg.maxSteps,
            approvalGate,
            questionGate,
            sessionAllowedTools: sessionAllowed,
            persistentRules: settings.approvalRules,
            sandboxPolicy: settings.sandbox,
            sandboxCapabilities: sandboxCaps,
            decisionModelConfig: settings.decisionModel,
            decisionModelTarget,
            onAddApprovalRule: (rule) => {
              storage.addApprovalRule(rule);
            },
            signal: controller.signal,
            onPersistItem: (item, opts) =>
              storage.appendConversationItem(input.conversationId, item, opts),
            onReplaceHistory: (nextItems) => {
              const removed = storage.replaceConversationItems(input.conversationId, nextItems);
              if (removed.removedBlobIds.size > 0 || removed.removedDocIds.size > 0) {
                scheduleAssetGc({
                  onlyBlobIds: removed.removedBlobIds,
                  onlyDocIds: removed.removedDocIds,
                });
              }
            },
          })) {
            if (ev.type === 'artifact.upserted') {
              storage.upsertArtifact(input.conversationId, ev.artifact);
            }
            if (ev.type === 'run.completed') {
              runCompletedCleanly = true;
            }
            emit(ev);
          }

          if (runCompletedCleanly && !controller.signal.aborted) {
            runConversationTitleGeneration(input.conversationId, {
              force: false,
              preferredModelId: input.modelId,
            }).catch((err) => {
              console.warn('[title] background title generation failed:', err);
            });
          }
        } catch (err) {
          if (controller.signal.aborted) {
            emit({ type: 'run.cancelled', runId, conversationId: input.conversationId });
          } else {
            emit({
              type: 'run.error',
              runId,
              conversationId: input.conversationId,
              code: 'network',
              message: formatFriendlyNetworkError(err),
              retryable: true,
            });
          }
        } finally {
          permissionPresetListeners.delete(onPresetChanged);
          runPresetSubscribers.clear();
          activeRuns.delete(runId);
          if (activeRunByConv.get(input.conversationId) === runId) {
            activeRunByConv.delete(input.conversationId);
          }
          storage.flushConversationAsync(input.conversationId).catch((err) => {
            console.warn('[storage] post-run flush failed:', err);
          });
        }
      })();
    });

    return { runId, turnId };
  });

  ipcMain.handle('run:cancel', (_e, runId: string) => {
    const entry = activeRuns.get(runId);
    if (!entry) return false;
    entry.controller.abort();
    return true;
  });

  ipcMain.handle(
    'run:resolveApproval',
    (_e, runId: string, approvalId: string, resolution: ApprovalDecision | ApprovalResolution) => {
      if (!runId || !activeRuns.has(runId)) {
        return false;
      }
      return approvalGate.resolve(approvalId, resolution);
    }
  );

  ipcMain.handle(
    'run:resolveQuestion',
    (_e, runId: string, questionId: string, resolution: UserQuestionResolution) => {
      if (!runId || !activeRuns.has(runId)) {
        return false;
      }
      return questionGate.resolve(questionId, resolution);
    }
  );
}

app.whenReady()
  .then(() => {
    if (!gotSingleInstanceLock) return;
    if (process.platform !== 'darwin') {
      Menu.setApplicationMenu(null);
    }
    configureDefaultSessionSecurity();
    storage = new LocalHarnessStorage();
    documentStore = new LocalDocumentStore(
      join(app.getPath('userData'), 'quiet-agent-data', 'documents'),
      { htmlRenderer: renderHtmlPageOffscreen }
    );
    skillsManager = new LocalSkillsManager({
      managedDir: join(app.getPath('userData'), 'quiet-agent-data', 'skills'),
      statePath: join(app.getPath('userData'), 'quiet-agent-data', 'skills-state.json'),
      homeDir: homedir(),
      getDiscoverySettings: () => storage.getSettings().skills,
    });
    mcpManager = new McpServerManager({
      secretResolver: (serverId) => storage.getMcpServerSecrets(serverId),
      onStateChanged: () => broadcastMcpStatusUpdated(),
    });
    backgroundTaskManager = new BackgroundTaskManager({
      onChanged: () => broadcastBackgroundTasksUpdated(),
    });
    registerIpcHandlers();
    createWindow();

    // Auto-connect enabled MCP servers in background without blocking window startup
    for (const cfg of storage.listMcpServers()) {
      if (cfg.enabled && cfg.autoConnect) {
        mcpManager.connect(cfg).catch((err) => {
          console.warn('[mcp] auto-connect failed:', cfg.id, err);
        });
      }
    }

    // Silently hydrate preset model metadata from models.dev in the background if cache is stale
    if (storage.isModelsDevStale()) {
      refreshModelsDevInMain().catch((err) => {
        console.warn('[models-dev] background refresh failed:', err);
      });
    }

    // Deferred one-shot orphan blob & document GC sweep after startup (respects 30m draft grace period)
    const startupGcTimer = setTimeout(() => {
      scheduleAssetGc({ minAgeMs: 30 * 60 * 1000 });
    }, 8_000);
    startupGcTimer.unref?.();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  })
  .catch((err) => {
    console.error('[main] Fatal startup error:', err);
    app.quit();
  });

let isQuitting = false;
app.on('before-quit', (event) => {
  if (!gotSingleInstanceLock || isQuitting) return;
  isQuitting = true;
  event.preventDefault();

  const abortedConvIds = new Set<string>();
  for (const run of activeRuns.values()) {
    abortedConvIds.add(run.conversationId);
    run.controller.abort();
  }
  for (const ctrl of activeTitleJobs.values()) {
    ctrl.abort();
  }
  if (storage) {
    for (const convId of abortedConvIds) {
      storage.repairConversationHistory(convId, '工具调用因应用退出而中止，未完成执行。', {
        hydrateBlobs: false,
      });
    }
  }

  const shutdown = async () => {
    try {
      if (backgroundTaskManager) {
        await Promise.race([
          backgroundTaskManager.disposeAll(),
          new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        ]);
      }
    } catch (err) {
      console.error('[quit] backgroundTaskManager.disposeAll failed:', err);
    }
    try {
      if (mcpManager) {
        await Promise.race([
          mcpManager.disconnectAll(),
          new Promise<void>((resolve) => setTimeout(resolve, 2_500)),
        ]);
      }
    } catch (err) {
      console.error('[quit] mcpManager.disconnectAll failed:', err);
    }
    try {
      if (storage) {
        await Promise.race([
          storage.flushWorkspaceAsync(),
          new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        ]);
        storage.flushWorkspaceSync();
      }
    } catch (err) {
      console.error('[quit] workspace flush failed:', err);
    }
    app.quit();
  };

  void shutdown();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
