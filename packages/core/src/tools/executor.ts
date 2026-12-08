import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import type { LocalDocumentStore } from '../documents/service.js';
import type { McpServerManager } from '../mcp/manager.js';
import type { LocalSkillsManager } from '../skills/manager.js';
import type { ArtifactDoc } from '../protocol/domain.js';
import type { ToolResultImage } from '../protocol/items.js';
import type { SandboxBackend, SandboxCapabilities, SandboxPolicyConfig } from '../protocol/models.js';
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
  signal: AbortSignal;
  sandboxPolicy?: SandboxPolicyConfig;
  sandboxCapabilities?: SandboxCapabilities;
  bypassSandbox?: boolean;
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
  images?: ToolResultImage[];
  sandboxed?: boolean;
  sandboxBackend?: SandboxBackend;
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
const MAX_CMD_OUTPUT_CHARS = 16_000;
const DEFAULT_CMD_TIMEOUT_MS = 30_000;

/**
 * Resolves a relative path strictly inside `workspaceRoot`.
 * Rejects path traversal (`..`) and symlink escapes outside the bound workspace.
 */
export function resolveWorkspacePath(workspaceRoot: string, rawPath: string): string {
  const canonicalRoot = existsSync(workspaceRoot) ? realpathSync(workspaceRoot) : resolve(workspaceRoot);
  const candidate = resolve(canonicalRoot, rawPath);

  const isInside = (target: string) =>
    target === canonicalRoot || target.startsWith(`${canonicalRoot}${sep}`);

  if (!isInside(candidate)) {
    throw new Error(`路径越界：拒绝访问工作区外部路径 "${rawPath}"`);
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
  const spec = buildCommandSpawnSpec({
    command,
    workspaceRoot: cwd,
    policy: options?.sandboxPolicy,
    bypassSandbox: options?.bypassSandbox,
    capabilities: options?.sandboxCapabilities,
  });

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spec.shell
      ? spawn(spec.command, {
          cwd: spec.cwd,
          shell: true,
          env: spec.env,
        })
      : spawn(spec.command, spec.args, {
          cwd: spec.cwd,
          shell: false,
          env: spec.env,
        });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);

    const onAbort = () => {
      child.kill('SIGTERM');
    };
    signal.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_CMD_OUTPUT_CHARS) {
        stdout += chunk.toString('utf-8');
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_CMD_OUTPUT_CHARS) {
        stderr += chunk.toString('utf-8');
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      rejectPromise(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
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
        const out = ctx.documents.store.searchDocument({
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
          const content = readFileSync(abs, 'utf-8');
          const lines = content.split('\n');
          const start = typeof args.startLine === 'number' ? Math.max(1, args.startLine) : 1;
          const end = typeof args.endLine === 'number' ? Math.min(lines.length, args.endLine) : lines.length;
          const sliced = lines.slice(start - 1, end).join('\n');
          const truncated =
            sliced.length > MAX_READ_CHARS
              ? `${sliced.slice(0, MAX_READ_CHARS)}\n\n...[truncated ${sliced.length - MAX_READ_CHARS} chars]`
              : sliced;
          return {
            isError: false,
            summaryLabel: `读取 ${rawPath}`,
            outputText: truncated,
          };
        }

        case 'list_dir': {
          const rawPath = String(args.path ?? '.');
          const abs = resolveWorkspacePath(ctx.workspaceRoot, rawPath);
          const entries = readdirSync(abs, { withFileTypes: true })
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
          const files = listWorkspaceFiles(searchRoot, '', 300);
          const hits: string[] = [];
          const qLower = query.toLowerCase();

          for (const rel of files) {
            if (hits.length >= 60) break;
            const full = resolve(searchRoot, rel);
            try {
              const st = statSync(full);
              if (st.size > 512_000) continue;
              const lines = readFileSync(full, 'utf-8').split('\n');
              for (let i = 0; i < lines.length; i++) {
                if (lines[i]!.toLowerCase().includes(qLower)) {
                  hits.push(`${rel}:${i + 1}: ${lines[i]!.trim().slice(0, 140)}`);
                  if (hits.length >= 60) break;
                }
              }
            } catch {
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
          const abs = resolveWorkspacePath(ctx.workspaceRoot, rawPath);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, content, 'utf-8');

          const lang = guessLanguage(rawPath);
          const artifact: ArtifactDoc = {
            id: `file_${rawPath.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
            conversationId: ctx.conversationId,
            title: rawPath.split('/').pop() || rawPath,
            kind: lang === 'markdown' ? 'markdown' : 'code',
            language: lang,
            filePath: rawPath,
            content,
            updatedAt: new Date().toISOString(),
          };
          return {
            isError: false,
            summaryLabel: `写入 ${rawPath}`,
            outputText: `已写入 ${rawPath}（${content.length} 字符）`,
            artifact,
          };
        }

        case 'edit_file': {
          const rawPath = String(args.path ?? '');
          const target = String(args.target ?? '');
          const replacement = String(args.replacement ?? '');
          const abs = resolveWorkspacePath(ctx.workspaceRoot, rawPath);
          const before = readFileSync(abs, 'utf-8');
          if (!target || !before.includes(target)) {
            return {
              isError: true,
              summaryLabel: `编辑 ${rawPath} 失败`,
              outputText: `未在 ${rawPath} 中找到精确匹配的目标片段`,
            };
          }
          const after = before.replace(target, replacement);
          writeFileSync(abs, after, 'utf-8');

          const lang = guessLanguage(rawPath);
          const artifact: ArtifactDoc = {
            id: `file_${rawPath.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
            conversationId: ctx.conversationId,
            title: rawPath.split('/').pop() || rawPath,
            kind: lang === 'markdown' ? 'markdown' : 'code',
            language: lang,
            filePath: rawPath,
            content: after,
            updatedAt: new Date().toISOString(),
          };

          return {
            isError: false,
            summaryLabel: `编辑 ${rawPath}`,
            outputText: `已更新 ${rawPath}`,
            artifact,
          };
        }

        case 'run_command': {
          const command = String(args.command ?? '').trim();
          if (!command) {
            return { isError: true, summaryLabel: '命令为空', outputText: 'command 不能为空' };
          }
          const res = await runShellCommand(command, ctx.workspaceRoot, ctx.signal, {
            sandboxPolicy: ctx.sandboxPolicy,
            sandboxCapabilities: ctx.sandboxCapabilities,
            bypassSandbox: ctx.bypassSandbox,
          });
          const isError = res.exitCode !== 0 || res.timedOut;
          const parts = [
            res.stdout.trim() ? `[stdout]\n${res.stdout.trim()}` : '',
            res.stderr.trim() ? `[stderr]\n${res.stderr.trim()}` : '',
            res.timedOut ? '[timed out after 30s]' : '',
          ].filter(Boolean);

          const rawCombined = parts.join('\n\n');
          const sandboxHint =
            isError && res.sandboxed && isLikelySandboxRestrictionError(rawCombined)
              ? '\n\n[sandbox] 该命令在隔离沙盒内受限（只读文件系统或已禁用网络）。如需访问宿主机或外网，可在审批时勾选「沙盒外执行」。'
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
      return {
        isError: true,
        summaryLabel: `${toolName} 出错`,
        outputText: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
