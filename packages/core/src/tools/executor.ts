import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from 'node:fs';
import { mkdir, open as openFile, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { LocalDocumentStore } from '../documents/service.js';
import type { McpServerManager } from '../mcp/manager.js';
import type { LocalSkillsManager } from '../skills/manager.js';
import type { ArtifactDoc } from '../protocol/domain.js';
import type { FileChangeMeta, ToolResultImage } from '../protocol/items.js';
import type { TodoListSpec } from '../interactive/types.js';
import {
  normalizeChartSpec,
  normalizeFocusUpdate,
  normalizeTodoListSpec,
  normalizeWidgetSpec,
} from '../interactive/normalize.js';
import { computeLineDiff } from './diff.js';
import type { SandboxBackend, SandboxCapabilities, SandboxPolicyConfig } from '../protocol/models.js';
import type { BackgroundTaskManager } from '../runtime/background-tasks.js';
import { killProcessTree } from '../runtime/process-tree.js';
import {
  buildCommandSpawnSpec,
  isLikelySandboxRestrictionError,
} from '../sandbox/sandbox.js';
import {
  executeWebScrape,
  executeWebSearch,
  formatScrapedResultForModel,
  formatSearchResultForModel,
  type SearchFetchImpl,
} from '../search/providers.js';
import type {
  SearchCommonOptions,
  SearchProviderConfig,
  SearchProviderCredentials,
} from '../search/types.js';

export interface WebSearchExecutionContext {
  config: SearchProviderConfig;
  credentials: SearchProviderCredentials;
  commonOptions: SearchCommonOptions;
  fetchImpl?: SearchFetchImpl;
}

export interface DocumentExecutionContext {
  store: LocalDocumentStore;
  allowedDocIds?: readonly string[];
  supportsVision: boolean;
}

export interface SkillExecutionContext {
  manager: LocalSkillsManager;
  workspaceRoot?: string;
}

export interface McpExecutionContext {
  manager: McpServerManager;
}

export interface ToolExecutionContext {
  workspaceRoot?: string;
  conversationId: string;
  callId?: string;
  signal: AbortSignal;
  sandboxPolicy?: SandboxPolicyConfig;
  sandboxCapabilities?: SandboxCapabilities;
  bypassSandbox?: boolean;
  backgroundTasks?: BackgroundTaskManager;
  webSearch?: WebSearchExecutionContext;
  documents?: DocumentExecutionContext;
  skills?: SkillExecutionContext;
  mcp?: McpExecutionContext;
}

export interface ToolExecutionOutput {
  outputText: string;
  isError: boolean;
  summaryLabel: string;
  artifact?: ArtifactDoc;
  fileChange?: FileChangeMeta;
  diffPreview?: string;
  focusUpdate?: string;
  todoList?: TodoListSpec;
  images?: ToolResultImage[];
  sandboxed?: boolean;
  sandboxBackend?: SandboxBackend;
  backgroundTaskId?: string;
}

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  '.next',
  '.turbo',
  'build',
  '__pycache__',
  '.venv',
]);

const MAX_READ_CHARS = 32_000;
const MAX_READ_FILE_BYTES = 5 * 1024 * 1024;
const MAX_EDIT_FILE_BYTES = 5 * 1024 * 1024;
const MAX_CMD_OUTPUT_CHARS = 16_000;
const DEFAULT_CMD_TIMEOUT_MS = 30_000;

/**
 * Resolves a relative path strictly inside `workspaceRoot`.
 * Rejects path traversal (`..`) and symlink escapes (including dangling or multi-hop symlinks) outside the bound workspace.
 */
export function resolveWorkspacePath(workspaceRoot: string, rawPath: string, depth = 0): string {
  if (depth > 16) {
    throw new Error(`符号链接层级过深：拒绝访问 "${rawPath}"`);
  }
  const canonicalRoot = existsSync(workspaceRoot) ? realpathSync(workspaceRoot) : resolve(workspaceRoot);
  const candidate = resolve(canonicalRoot, rawPath);

  const normalizeForCompare = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rootCmp = normalizeForCompare(canonicalRoot);
  const rootPrefix = rootCmp.endsWith(sep) ? rootCmp : `${rootCmp}${sep}`;
  const isInside = (target: string) => {
    const t = normalizeForCompare(target);
    return t === rootCmp || t.startsWith(rootPrefix);
  };

  if (!isInside(candidate)) {
    throw new Error(`路径越界：拒绝访问工作区外部路径 "${rawPath}"`);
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
        if (code === 'ENOENT') {
          break;
        }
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
          throw new Error(`符号链接越界：拒绝访问工作区外部路径 "${rawPath}"`);
        }
        const remaining = parts.slice(idx + 1).join(sep);
        const nextPath = remaining ? resolve(resolvedLinkTarget, remaining) : resolvedLinkTarget;
        return resolveWorkspacePath(canonicalRoot, relative(canonicalRoot, nextPath), depth + 1);
      }
    }
  }

  if (existsSync(candidate)) {
    const realTarget = realpathSync(candidate);
    if (!isInside(realTarget)) {
      throw new Error(`符号链接越界：拒绝访问工作区外部路径 "${rawPath}"`);
    }
    return realTarget;
  }

  // For newly created files, ensure nearest existing ancestor is inside workspace
  let ancestor = dirname(candidate);
  while (ancestor && !existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (ancestor && existsSync(ancestor) && !isInside(realpathSync(ancestor))) {
    throw new Error(`目标目录越界：拒绝写入工作区外部路径 "${rawPath}"`);
  }

  return candidate;
}

export function listWorkspaceFiles(workspaceRoot: string, query = '', limit = 40): string[] {
  if (!workspaceRoot || !existsSync(workspaceRoot)) return [];
  const results: string[] = [];
  const q = query.trim().toLowerCase();

  const walk = (dir: string, depth: number) => {
    if (depth > 6 || results.length >= limit) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (results.length >= limit) return;
      if (ent.name.startsWith('.') && ent.name !== '.env.example') continue;
      if (ent.isDirectory()) {
        if (!IGNORED_DIRS.has(ent.name)) {
          walk(resolve(dir, ent.name), depth + 1);
        }
      } else if (ent.isFile()) {
        const rel = relative(workspaceRoot, resolve(dir, ent.name)).replace(/\\/g, '/');
        if (!q || rel.toLowerCase().includes(q)) {
          results.push(rel);
        }
      }
    }
  };

  walk(workspaceRoot, 0);
  return results;
}

export async function listWorkspaceFilesAsync(
  workspaceRoot: string,
  query = '',
  limit = 40,
  signal?: AbortSignal
): Promise<string[]> {
  if (!workspaceRoot || !existsSync(workspaceRoot)) return [];
  const results: string[] = [];
  const q = query.trim().toLowerCase();

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (depth > 6 || results.length >= limit) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (results.length >= limit) return;
      if (ent.name.startsWith('.') && ent.name !== '.env.example') continue;
      if (ent.isDirectory()) {
        if (!IGNORED_DIRS.has(ent.name)) {
          await walk(resolve(dir, ent.name), depth + 1);
        }
      } else if (ent.isFile()) {
        const rel = relative(workspaceRoot, resolve(dir, ent.name)).replace(/\\/g, '/');
        if (!q || rel.toLowerCase().includes(q)) {
          results.push(rel);
        }
      }
    }
  };

  await walk(workspaceRoot, 0);
  return results;
}

function guessLanguage(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'tsx',
    js: 'javascript',
    jsx: 'jsx',
    json: 'json',
    css: 'css',
    html: 'html',
    md: 'markdown',
    py: 'python',
    rs: 'rust',
    go: 'go',
    sh: 'bash',
    yaml: 'yaml',
    yml: 'yaml',
  };
  return map[ext] ?? 'text';
}

function runShellCommand(
  command: string,
  cwd: string,
  signal: AbortSignal,
  options?: {
    timeoutMs?: number;
    sandboxPolicy?: SandboxPolicyConfig;
    sandboxCapabilities?: SandboxCapabilities;
    bypassSandbox?: boolean;
  }
): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  sandboxed: boolean;
  sandboxBackend: SandboxBackend;
}> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS;
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }

  const spec = buildCommandSpawnSpec({
    command,
    workspaceRoot: cwd,
    policy: options?.sandboxPolicy,
    bypassSandbox: options?.bypassSandbox,
    capabilities: options?.sandboxCapabilities,
  });

  return new Promise((resolvePromise, rejectPromise) => {
    const isPosix = process.platform !== 'win32';
    const child = spec.shell
      ? spawn(spec.command, {
          cwd: spec.cwd,
          shell: true,
          env: spec.env,
          detached: isPosix,
          windowsHide: true,
        })
      : spawn(spec.command, spec.args, {
          cwd: spec.cwd,
          shell: false,
          env: spec.env,
          detached: isPosix,
          windowsHide: true,
        });

    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;
    let abortSettleTimer: ReturnType<typeof setTimeout> | null = null;

    const stdoutDecoder = new StringDecoder('utf-8');
    const stderrDecoder = new StringDecoder('utf-8');

    const scheduleForceKill = (delayMs = 2_000) => {
      if (killEscalationTimer) return;
      killEscalationTimer = setTimeout(() => {
        killEscalationTimer = null;
        if (child.exitCode === null && child.signalCode === null) {
          killProcessTree(child, 'SIGKILL');
        }
      }, delayMs);
      killEscalationTimer.unref?.();
    };

    let timeoutSettleTimer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      clearTimeout(timer);
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = null;
      }
      if (abortSettleTimer) {
        clearTimeout(abortSettleTimer);
        abortSettleTimer = null;
      }
      if (timeoutSettleTimer) {
        clearTimeout(timeoutSettleTimer);
        timeoutSettleTimer = null;
      }
      signal.removeEventListener('abort', onAbort);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, 'SIGTERM');
      scheduleForceKill(2_000);
      timeoutSettleTimer = setTimeout(() => {
        timeoutSettleTimer = null;
        if (settled) return;
        settled = true;
        killProcessTree(child, 'SIGKILL');
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {
          // Ignore stream destroy errors
        }
        cleanup();
        resolvePromise({
          stdout,
          stderr,
          exitCode: null,
          timedOut: true,
          sandboxed: spec.sandboxed,
          sandboxBackend: spec.backend,
        });
      }, 3_500);
      timeoutSettleTimer.unref?.();
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      killProcessTree(child, 'SIGTERM');
      scheduleForceKill(500);
      if (!abortSettleTimer) {
        abortSettleTimer = setTimeout(() => {
          abortSettleTimer = null;
          if (settled) return;
          settled = true;
          killProcessTree(child, 'SIGKILL');
          try {
            child.stdout?.destroy();
            child.stderr?.destroy();
          } catch {
            // Ignore stream destroy errors
          }
          cleanup();
          rejectPromise(new DOMException('Aborted', 'AbortError'));
        }, 1_200);
        abortSettleTimer.unref?.();
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });

    const appendBounded = (
      current: string,
      truncated: boolean,
      piece: string
    ): { next: string; truncated: boolean } => {
      if (truncated || !piece) return { next: current, truncated };
      const remaining = MAX_CMD_OUTPUT_CHARS - current.length;
      if (remaining <= 0) {
        return { next: `${current}\n[output truncated]`, truncated: true };
      }
      if (piece.length > remaining) {
        return { next: `${current}${piece.slice(0, remaining)}\n[output truncated]`, truncated: true };
      }
      return { next: current + piece, truncated: false };
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutTruncated) return;
      const res = appendBounded(stdout, stdoutTruncated, stdoutDecoder.write(chunk));
      stdout = res.next;
      stdoutTruncated = res.truncated;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrTruncated) return;
      const res = appendBounded(stderr, stderrTruncated, stderrDecoder.write(chunk));
      stderr = res.next;
      stderrTruncated = res.truncated;
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      stdout = appendBounded(stdout, stdoutTruncated, stdoutDecoder.end()).next;
      stderr = appendBounded(stderr, stderrTruncated, stderrDecoder.end()).next;
      if (aborted || signal.aborted) {
        rejectPromise(new DOMException('Aborted', 'AbortError'));
        return;
      }
      resolvePromise({
        stdout,
        stderr,
        exitCode: code,
        timedOut,
        sandboxed: spec.sandboxed,
        sandboxBackend: spec.backend,
      });
    });
  });
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Executes MVP workspace tools strictly clamped to `ctx.workspaceRoot`.
 * Pure Node.js implementation — zero Electron imports so it runs in unit tests and CLI too.
 */
export class LocalWorkspaceToolExecutor {
  async execute(
    toolName: string,
    args: Record<string, unknown>,
    ctx: ToolExecutionContext
  ): Promise<ToolExecutionOutput> {
    return raceWithAbort(this.executeInternal(toolName, args, ctx), ctx.signal);
  }

  private async executeInternal(
    toolName: string,
    args: Record<string, unknown>,
    ctx: ToolExecutionContext
  ): Promise<ToolExecutionOutput> {
    if (toolName.startsWith('mcp__')) {
      if (!ctx.mcp) {
        return {
          isError: true,
          summaryLabel: 'MCP 服务不可用',
          outputText: '当前运行环境未挂载 MCP 客户端管理器。',
        };
      }
      return ctx.mcp.manager.callNamespacedTool(toolName, args, ctx.signal);
    }

    if (toolName === 'use_skill') {
      if (!ctx.skills) {
        return {
          isError: true,
          summaryLabel: 'Skill 服务不可用',
          outputText: '当前运行环境未挂载本地 Skills 管理器。',
        };
      }
      const slug = String(args.slug ?? args.name ?? '').trim();
      const file = typeof args.file === 'string' && args.file.trim() ? args.file.trim() : undefined;
      return ctx.skills.manager.readSkillForTool({
        slug,
        file,
        workspaceRoot: ctx.skills.workspaceRoot ?? ctx.workspaceRoot,
      });
    }

    if (toolName === 'read_attachment_pages' || toolName === 'search_attachment_document') {
      if (!ctx.documents) {
        return {
          isError: true,
          summaryLabel: '本地文档解析服务不可用',
          outputText: '当前运行环境未挂载本地文档读取服务。',
        };
      }
      try {
        const docIdOrName = String(args.doc_id ?? args.docId ?? args.name ?? '').trim();
        if (toolName === 'read_attachment_pages') {
          const startPage = Number(args.start_page ?? args.startPage ?? 1);
          const endPageRaw = args.end_page ?? args.endPage;
          const endPage = endPageRaw !== undefined && endPageRaw !== null ? Number(endPageRaw) : undefined;
          const rawMode = String(args.mode ?? 'auto').toLowerCase();
          const mode = rawMode === 'text' || rawMode === 'vision' ? rawMode : 'auto';
          const out = await ctx.documents.store.readPages({
            docIdOrName,
            startPage,
            endPage,
            mode,
            supportsVision: ctx.documents.supportsVision,
            allowedDocIds: ctx.documents.allowedDocIds,
            signal: ctx.signal,
          });
          return {
            isError: out.isError,
            summaryLabel: out.summaryLabel,
            outputText: out.outputText,
            images: out.images,
          };
        }

        const query = String(args.query ?? '').trim();
        const out = await ctx.documents.store.searchDocumentAsync({
          docIdOrName,
          query,
          allowedDocIds: ctx.documents.allowedDocIds,
        });
        return {
          isError: out.isError,
          summaryLabel: out.summaryLabel,
          outputText: out.outputText,
        };
      } catch (err) {
        return {
          isError: true,
          summaryLabel: toolName === 'read_attachment_pages' ? '读取文档失败' : '检索文档失败',
          outputText: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (toolName === 'search_web' || toolName === 'scrape_web') {
      if (!ctx.webSearch) {
        return {
          isError: true,
          summaryLabel: toolName === 'search_web' ? '联网搜索不可用' : '网页抓取不可用',
          outputText: '当前未配置可用的联网搜索 API 提供商，请先在「设置 → 联网搜索」中完成配置。',
        };
      }
      try {
        if (toolName === 'search_web') {
          const query = String(args.query ?? '').trim();
          const result = await executeWebSearch({
            config: ctx.webSearch.config,
            credentials: ctx.webSearch.credentials,
            commonOptions: ctx.webSearch.commonOptions,
            args,
            signal: ctx.signal,
            fetchImpl: ctx.webSearch.fetchImpl,
          });
          const previewQuery = query.length > 44 ? `${query.slice(0, 44)}…` : query;
          return {
            isError: false,
            summaryLabel:
              result.items.length > 0
                ? `联网搜索 "${previewQuery}"（${result.items.length} 条结果）`
                : `联网搜索 "${previewQuery}"`,
            outputText: formatSearchResultForModel(result),
          };
        }

        const rawUrl = String(args.url ?? '').trim();
        let displayHost = rawUrl;
        try {
          displayHost = new URL(rawUrl).hostname || rawUrl;
        } catch {
          // keep rawUrl
        }
        const scraped = await executeWebScrape({
          config: ctx.webSearch.config,
          credentials: ctx.webSearch.credentials,
          commonOptions: ctx.webSearch.commonOptions,
          args,
          signal: ctx.signal,
          fetchImpl: ctx.webSearch.fetchImpl,
        });
        return {
          isError: false,
          summaryLabel: `抓取网页 ${displayHost}`,
          outputText: formatScrapedResultForModel(scraped),
        };
      } catch (err) {
        return {
          isError: true,
          summaryLabel: toolName === 'search_web' ? '联网搜索失败' : '抓取网页失败',
          outputText: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (toolName === 'update_focus') {
      const norm = normalizeFocusUpdate(args);
      if (!norm.ok) {
        return {
          isError: true,
          summaryLabel: '工作方向参数无效',
          outputText: norm.error,
        };
      }
      return {
        isError: false,
        summaryLabel: norm.value.focus,
        outputText: `已更新当前工作方向概览：${norm.value.focus}`,
        focusUpdate: norm.value.focus,
      };
    }

    if (toolName === 'update_todos') {
      const norm = normalizeTodoListSpec(args);
      if (!norm.ok) {
        return {
          isError: true,
          summaryLabel: '任务清单参数无效',
          outputText: norm.error,
        };
      }
      const total = norm.value.items.length;
      const done = norm.value.items.filter((it) => it.status === 'done').length;
      const inProgress = norm.value.items.filter((it) => it.status === 'in_progress').length;
      return {
        isError: false,
        summaryLabel: `更新任务清单 (${done}/${total})`,
        outputText: `已更新任务清单（已完成 ${done}/${total}${inProgress > 0 ? `，进行中 ${inProgress}` : ''}）。`,
        todoList: norm.value,
      };
    }

    if (toolName === 'render_chart' || toolName === 'render_widget') {
      const safeCallId = (
        ctx.callId ?? `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      ).replace(/[^a-zA-Z0-9_-]/g, '_');

      if (toolName === 'render_chart') {
        const norm = normalizeChartSpec(args);
        if (!norm.ok) {
          return {
            isError: true,
            summaryLabel: '图表参数无效',
            outputText: norm.error,
          };
        }
        const spec = norm.value;
        const artifact: ArtifactDoc = {
          id: `chart_${safeCallId}`,
          conversationId: ctx.conversationId,
          title: spec.title,
          kind: 'chart',
          content: JSON.stringify(spec),
          updatedAt: new Date().toISOString(),
        };
        return {
          isError: false,
          summaryLabel: `生成图表 ${spec.title}`,
          outputText: `已渲染交互式图表「${spec.title}」（类型：${spec.chartType}，${spec.series.length} 个系列）。`,
          artifact,
        };
      }

      const norm = normalizeWidgetSpec(args);
      if (!norm.ok) {
        return {
          isError: true,
          summaryLabel: '微件参数无效',
          outputText: norm.error,
        };
      }
      const spec = norm.value;
      const artifact: ArtifactDoc = {
        id: `widget_${safeCallId}`,
        conversationId: ctx.conversationId,
        title: spec.title,
        kind: 'widget',
        language: 'html',
        content: JSON.stringify(spec),
        updatedAt: new Date().toISOString(),
      };
      return {
        isError: false,
        summaryLabel: `生成交互微件 ${spec.title}`,
        outputText: `已渲染交互式画布微件「${spec.title}」。`,
        artifact,
      };
    }

    if (
      toolName === 'list_background_tasks' ||
      toolName === 'check_background_task' ||
      toolName === 'stop_background_task'
    ) {
      if (!ctx.backgroundTasks) {
        return {
          isError: true,
          summaryLabel: '后台任务服务不可用',
          outputText: '当前运行环境未挂载后台任务管理器。',
        };
      }

      if (toolName === 'list_background_tasks') {
        const includeCompleted = args.includeCompleted !== false;
        const tasks = ctx.backgroundTasks.listTasks(ctx.conversationId, includeCompleted);
        if (tasks.length === 0) {
          return {
            isError: false,
            summaryLabel: '后台任务列表（0 项）',
            outputText: includeCompleted
              ? '当前会话暂无后台任务。'
              : '当前会话暂无运行中的后台任务。',
          };
        }
        const lines = tasks.map((t) => {
          const dur =
            t.durationMs < 1000
              ? `${t.durationMs}ms`
              : `${(t.durationMs / 1000).toFixed(1)}s`;
          const exitPart = t.exitCode !== null ? ` · exit=${t.exitCode}` : '';
          const unreadPart = t.unreadChars > 0 ? ` · unread=${t.unreadChars} chars` : '';
          const tailPart = t.tailPreview ? `\n  tail: ${t.tailPreview}` : '';
          return `- [${t.taskId}] ${t.status}${exitPart} · ${dur} · "${t.label}" (lines=${t.lineCount}${unreadPart})\n  cmd: ${t.command}${tailPart}`;
        });
        return {
          isError: false,
          summaryLabel: `后台任务列表（${tasks.length} 项）`,
          outputText: lines.join('\n'),
        };
      }

      if (toolName === 'check_background_task') {
        const taskId = String(args.taskId ?? '').trim();
        if (!taskId) {
          return {
            isError: true,
            summaryLabel: '缺少 taskId',
            outputText: '请提供要查询的后台任务 ID（taskId）。',
          };
        }
        const res = await ctx.backgroundTasks.checkTask({
          conversationId: ctx.conversationId,
          taskId,
          waitSeconds: typeof args.waitSeconds === 'number' ? args.waitSeconds : undefined,
          waitForPattern: typeof args.waitForPattern === 'string' ? args.waitForPattern : undefined,
          onlyNew: args.onlyNew === true,
          tailLines: typeof args.tailLines === 'number' ? args.tailLines : undefined,
          filter: typeof args.filter === 'string' ? args.filter : undefined,
          signal: ctx.signal,
        });
        if (!res.ok) {
          return {
            isError: true,
            summaryLabel: `查看后台任务 ${taskId} 失败`,
            outputText: res.error,
          };
        }
        const snap = res.snapshot;
        const dur =
          snap.durationMs < 1000
            ? `${snap.durationMs}ms`
            : `${(snap.durationMs / 1000).toFixed(1)}s`;
        const exitPart = snap.exitCode !== null ? ` · exit=${snap.exitCode}` : '';
        const newPart = res.newChars > 0 ? ` (+${res.newChars} new chars)` : '';
        const waitPart = res.waitedMs >= 50 ? ` · waited ${(res.waitedMs / 1000).toFixed(1)}s` : '';
        const patternPart = res.matchedPattern ? ' · matched pattern' : '';
        const evictedPart =
          res.evictedChars > 0
            ? `\n[注意：有 ${res.evictedChars} 字符的更早输出因超过环形缓冲区上限已被覆盖]`
            : '';
        const header = `[${snap.taskId}] ${snap.status}${exitPart} · ${dur} · lines=${snap.lineCount}${newPart}${waitPart}${patternPart}\ncmd: ${snap.command}`;
        const body = res.outputText.trim()
          ? res.outputText
          : res.newChars === 0 && args.onlyNew === true
            ? '(暂无新增输出)'
            : '(暂无输出)';
        return {
          isError: snap.status === 'failed',
          summaryLabel: `查看后台 ${snap.taskId}（${snap.status}）`,
          outputText: `${header}${evictedPart}\n\n${body}${res.sandboxHint ?? ''}`,
          sandboxed: snap.sandboxed,
          sandboxBackend: snap.sandboxBackend,
          backgroundTaskId: snap.taskId,
        };
      }

      // stop_background_task
      const taskId = String(args.taskId ?? '').trim();
      if (!taskId) {
        return {
          isError: true,
          summaryLabel: '缺少 taskId',
          outputText: '请提供要停止的后台任务 ID（taskId）。',
        };
      }
      const stopRes = await ctx.backgroundTasks.stopTask(ctx.conversationId, taskId);
      if (!stopRes.ok) {
        return {
          isError: true,
          summaryLabel: `停止后台任务 ${taskId} 失败`,
          outputText: stopRes.error,
        };
      }
      const snap = stopRes.snapshot;
      const tailSection = stopRes.tailOutput.trim() ? `\n\n[tail output]\n${stopRes.tailOutput}` : '';
      return {
        isError: false,
        summaryLabel: `停止后台任务 ${snap.taskId}`,
        outputText: `[${snap.taskId}] status=${snap.status}${stopRes.wasRunning ? '（已终止运行）' : '（此前已结束）'}${tailSection}`,
        backgroundTaskId: snap.taskId,
      };
    }

    if (!ctx.workspaceRoot) {
      return {
        isError: true,
        summaryLabel: `${toolName} 失败`,
        outputText: '当前项目未绑定本地目录，请先在项目工作区中绑定本地路径。',
      };
    }

    try {
      switch (toolName) {
        case 'read_file': {
          const rawPath = String(args.path ?? '');
          const abs = resolveWorkspacePath(ctx.workspaceRoot, rawPath);
          const st = await stat(abs);
          let content: string;
          let sizeTruncated = false;
          if (st.size > MAX_READ_FILE_BYTES) {
            sizeTruncated = true;
            const fh = await openFile(abs, 'r');
            try {
              const buf = Buffer.allocUnsafe(MAX_READ_FILE_BYTES);
              const { bytesRead } = await fh.read(buf, 0, MAX_READ_FILE_BYTES, 0);
              content = buf.subarray(0, bytesRead).toString('utf-8');
            } finally {
              await fh.close();
            }
          } else {
            content = await readFile(abs, 'utf-8');
          }
          const lines = content.split(/\r?\n/);
          const start = typeof args.startLine === 'number' ? Math.max(1, args.startLine) : 1;
          const end = typeof args.endLine === 'number' ? Math.min(lines.length, args.endLine) : lines.length;
          const sliced = lines.slice(start - 1, end).join('\n');
          let truncated =
            sliced.length > MAX_READ_CHARS
              ? `${sliced.slice(0, MAX_READ_CHARS)}\n\n...[truncated ${sliced.length - MAX_READ_CHARS} chars]`
              : sliced;
          if (sizeTruncated) {
            truncated += `\n\n...[file exceeds ${Math.round(MAX_READ_FILE_BYTES / (1024 * 1024))}MB; read bounded to head]`;
          }
          return {
            isError: false,
            summaryLabel: `读取 ${rawPath}`,
            outputText: truncated,
          };
        }

        case 'list_dir': {
          const rawPath = String(args.path ?? '.');
          const abs = resolveWorkspacePath(ctx.workspaceRoot, rawPath);
          const dirEntries = await readdir(abs, { withFileTypes: true });
          const entries = dirEntries
            .filter((e) => !IGNORED_DIRS.has(e.name))
            .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
            .sort();
          return {
            isError: false,
            summaryLabel: `列出目录 ${rawPath}`,
            outputText: entries.join('\n') || '(空目录)',
          };
        }

        case 'grep_search': {
          const query = String(args.query ?? '').trim();
          const sub = String(args.path ?? '.');
          if (!query) {
            return { isError: true, summaryLabel: '检索参数为空', outputText: 'query 不能为空' };
          }
          const searchRoot = resolveWorkspacePath(ctx.workspaceRoot, sub);
          const files = await listWorkspaceFilesAsync(searchRoot, '', 300, ctx.signal);
          const hits: string[] = [];
          const qLower = query.toLowerCase();

          for (const rel of files) {
            if (ctx.signal.aborted) {
              throw new DOMException('Aborted', 'AbortError');
            }
            if (hits.length >= 60) break;
            const full = resolve(searchRoot, rel);
            try {
              const st = await stat(full);
              if (st.size > 512_000) continue;
              const lines = (await readFile(full, 'utf-8')).split(/\r?\n/);
              for (let i = 0; i < lines.length; i++) {
                if (lines[i]!.toLowerCase().includes(qLower)) {
                  hits.push(`${rel}:${i + 1}: ${lines[i]!.trim().slice(0, 140)}`);
                  if (hits.length >= 60) break;
                }
              }
            } catch (err) {
              if (err instanceof Error && err.name === 'AbortError') throw err;
              // ignore unreadable/binary files
            }
          }

          return {
            isError: false,
            summaryLabel: `检索 "${query}"（${hits.length} 处匹配）`,
            outputText: hits.length > 0 ? hits.join('\n') : '未找到匹配项',
          };
        }

        case 'write_file': {
          const rawPath = String(args.path ?? '');
          const content = String(args.content ?? '');
          if (Buffer.byteLength(content, 'utf-8') > MAX_EDIT_FILE_BYTES) {
            throw new Error(`写入内容超过 5 MB 大小上限（${rawPath}）`);
          }
          const abs = resolveWorkspacePath(ctx.workspaceRoot, rawPath);
          const existed = existsSync(abs);
          let before = '';
          if (existed) {
            try {
              const st = await stat(abs);
              if (st.isFile() && st.size <= MAX_EDIT_FILE_BYTES) {
                before = await readFile(abs, 'utf-8');
              }
            } catch {
              // ignore unreadable prior content
            }
          }
          await mkdir(dirname(abs), { recursive: true });
          await writeFile(abs, content, 'utf-8');

          const changeType: 'created' | 'modified' = existed ? 'modified' : 'created';
          const diffRes = computeLineDiff(before, content, rawPath);
          const lang = guessLanguage(rawPath);
          const artifactId = `file_${rawPath.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
          const artifact: ArtifactDoc = {
            id: artifactId,
            conversationId: ctx.conversationId,
            title: rawPath.split(/[\\/]/).pop() || rawPath,
            kind: lang === 'markdown' ? 'markdown' : 'code',
            language: lang,
            filePath: rawPath,
            content,
            changeType,
            addedLines: diffRes.addedLines,
            removedLines: diffRes.removedLines,
            diff: diffRes.diff,
            updatedAt: new Date().toISOString(),
          };
          return {
            isError: false,
            summaryLabel: `写入 ${rawPath}`,
            outputText: `已写入 ${rawPath}（${content.length} 字符，+${diffRes.addedLines}/-${diffRes.removedLines} 行）`,
            artifact,
            fileChange: {
              path: rawPath,
              changeType,
              addedLines: diffRes.addedLines,
              removedLines: diffRes.removedLines,
              artifactId,
            },
            diffPreview: diffRes.diff,
          };
        }

        case 'edit_file': {
          const rawPath = String(args.path ?? '');
          const target = String(args.target ?? '');
          const replacement = String(args.replacement ?? '');
          const abs = resolveWorkspacePath(ctx.workspaceRoot, rawPath);
          const st = await stat(abs);
          if (st.size > MAX_EDIT_FILE_BYTES) {
            return {
              isError: true,
              summaryLabel: `编辑 ${rawPath} 失败`,
              outputText: `文件过大（>${Math.round(MAX_EDIT_FILE_BYTES / (1024 * 1024))}MB），拒绝直接整文件编辑`,
            };
          }
          const before = await readFile(abs, 'utf-8');
          let effectiveTarget = target;
          let effectiveReplacement = replacement;
          if (!effectiveTarget || !before.includes(effectiveTarget)) {
            if (effectiveTarget && before.includes('\r\n') && !effectiveTarget.includes('\r\n')) {
              const crlfTarget = effectiveTarget.replace(/\n/g, '\r\n');
              if (before.includes(crlfTarget)) {
                effectiveTarget = crlfTarget;
                effectiveReplacement = replacement.replace(/\r?\n/g, '\r\n');
              } else {
                return {
                  isError: true,
                  summaryLabel: `编辑 ${rawPath} 失败`,
                  outputText: `未在 ${rawPath} 中找到精确匹配的目标片段`,
                };
              }
            } else {
              return {
                isError: true,
                summaryLabel: `编辑 ${rawPath} 失败`,
                outputText: `未在 ${rawPath} 中找到精确匹配的目标片段`,
              };
            }
          }
          // Use replacer function so `$&`, `$$`, `$'` sequences in `replacement` are never interpreted
          const after = before.replace(effectiveTarget, () => effectiveReplacement);
          await writeFile(abs, after, 'utf-8');

          const diffRes = computeLineDiff(before, after, rawPath);
          const lang = guessLanguage(rawPath);
          const artifactId = `file_${rawPath.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
          const artifact: ArtifactDoc = {
            id: artifactId,
            conversationId: ctx.conversationId,
            title: rawPath.split(/[\\/]/).pop() || rawPath,
            kind: lang === 'markdown' ? 'markdown' : 'code',
            language: lang,
            filePath: rawPath,
            content: after,
            changeType: 'modified',
            addedLines: diffRes.addedLines,
            removedLines: diffRes.removedLines,
            diff: diffRes.diff,
            updatedAt: new Date().toISOString(),
          };

          return {
            isError: false,
            summaryLabel: `编辑 ${rawPath}`,
            outputText: `已更新 ${rawPath}（+${diffRes.addedLines}/-${diffRes.removedLines} 行）`,
            artifact,
            fileChange: {
              path: rawPath,
              changeType: 'modified',
              addedLines: diffRes.addedLines,
              removedLines: diffRes.removedLines,
              artifactId,
            },
            diffPreview: diffRes.diff,
          };
        }

        case 'run_command': {
          const command = String(args.command ?? '').trim();
          if (!command) {
            return { isError: true, summaryLabel: '命令为空', outputText: 'command 不能为空' };
          }

          if (args.background === true) {
            if (!ctx.backgroundTasks) {
              return {
                isError: true,
                summaryLabel: '后台任务服务不可用',
                outputText: '当前运行环境未挂载后台任务管理器，无法以 background: true 运行命令。',
              };
            }
            const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim() : undefined;
            const waitSeconds =
              typeof args.waitSeconds === 'number' && Number.isFinite(args.waitSeconds)
                ? args.waitSeconds
                : undefined;
            const started = await ctx.backgroundTasks.startTask({
              conversationId: ctx.conversationId,
              command,
              label,
              workspaceRoot: ctx.workspaceRoot,
              waitSeconds,
              sandboxPolicy: ctx.sandboxPolicy,
              sandboxCapabilities: ctx.sandboxCapabilities,
              bypassSandbox: ctx.bypassSandbox,
              signal: ctx.signal,
            });
            if (!started.ok) {
              return {
                isError: true,
                summaryLabel: '启动后台任务失败',
                outputText: started.error,
              };
            }
            const snap = started.snapshot;
            const labelOrCmd = label || (command.length > 48 ? `${command.slice(0, 48)}…` : command);
            const summaryLabel =
              snap.status === 'running'
                ? `后台运行 ${labelOrCmd}`
                : snap.status === 'completed'
                  ? `后台任务已完成 ${labelOrCmd}`
                  : `后台任务失败 ${labelOrCmd}`;
            const outputSection = started.initialOutput.trim()
              ? `\n\n[initial output]\n${started.initialOutput.trim()}`
              : '\n\n[initial output]\n(暂无输出)';
            const guidance =
              snap.status === 'running'
                ? `\n\n提示：可使用 check_background_task(taskId="${snap.taskId}", waitSeconds=..., onlyNew=true) 定期查看输出进度，或使用 stop_background_task(taskId="${snap.taskId}") 停止任务。`
                : '';
            return {
              isError: snap.status === 'failed',
              summaryLabel,
              outputText: `[${snap.taskId}] status=${snap.status}${snap.exitCode !== null ? ` · exit=${snap.exitCode}` : ''} · label="${snap.label}"\ncmd: ${snap.command}${outputSection}${guidance}`,
              sandboxed: snap.sandboxed,
              sandboxBackend: snap.sandboxBackend,
              backgroundTaskId: snap.taskId,
            };
          }

          const rawTimeoutSec =
            typeof args.timeoutSeconds === 'number' && Number.isFinite(args.timeoutSeconds)
              ? Math.max(5, Math.min(300, args.timeoutSeconds))
              : DEFAULT_CMD_TIMEOUT_MS / 1000;
          const timeoutMs = Math.round(rawTimeoutSec * 1000);
          const res = await runShellCommand(command, ctx.workspaceRoot, ctx.signal, {
            timeoutMs,
            sandboxPolicy: ctx.sandboxPolicy,
            sandboxCapabilities: ctx.sandboxCapabilities,
            bypassSandbox: ctx.bypassSandbox,
          });
          const isError = res.exitCode !== 0 || res.timedOut;
          const parts = [
            res.stdout.trim() ? `[stdout]\n${res.stdout.trim()}` : '',
            res.stderr.trim() ? `[stderr]\n${res.stderr.trim()}` : '',
            res.timedOut
              ? `[timed out after ${Math.round(timeoutMs / 1000)}s — 如需长时间运行并持续查看输出，可改用 run_command(background: true)]`
              : '',
          ].filter(Boolean);

          const rawCombined = parts.join('\n\n');
          const sandboxHint =
            isError && res.sandboxed && isLikelySandboxRestrictionError(rawCombined)
              ? ctx.sandboxPolicy?.allowBypassInApproval !== false
                ? '\n\n[sandbox] 该命令在隔离沙盒内受限（只读文件系统、家目录隔离或已禁用网络）。如确需访问宿主机或外网，可在调用 run_command 时设置 bypassSandbox: true 并填写 bypassReason 向用户申请沙盒外运行。'
                : '\n\n[sandbox] 该命令在隔离沙盒内受限（只读文件系统、家目录隔离或已禁用网络）。当前安全设置已禁用「允许审批时单次绕过沙盒」，无法申请在沙盒外运行。'
              : '';

          const cmdPreview = command.length > 56 ? `${command.slice(0, 56)}…` : command;
          return {
            isError,
            summaryLabel: `执行命令 ${cmdPreview}`,
            outputText: (rawCombined || `(exit code ${res.exitCode ?? 0})`) + sandboxHint,
            sandboxed: res.sandboxed,
            sandboxBackend: res.sandboxBackend,
          };
        }

        default:
          return {
            isError: true,
            summaryLabel: `未知工具 ${toolName}`,
            outputText: `不支持的工具名：${toolName}`,
          };
      }
    } catch (err) {
      if (ctx.signal.aborted && err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      return {
        isError: true,
        summaryLabel: `${toolName} 出错`,
        outputText: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
