import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type {
  BackgroundTaskOutputSnapshot,
  BackgroundTaskSnapshot,
  BackgroundTaskStatus,
} from '../protocol/domain.js';
import type {
  SandboxBackend,
  SandboxCapabilities,
  SandboxPolicyConfig,
} from '../protocol/models.js';
import {
  buildCommandSpawnSpec,
  isLikelySandboxRestrictionError,
} from '../sandbox/sandbox.js';
import { killProcessTree } from './process-tree.js';

export interface BackgroundTaskManagerOptions {
  maxRunningPerConversation?: number;
  maxRetainedPerConversation?: number;
  maxOutputChars?: number;
  changeThrottleMs?: number;
  onChanged?: () => void;
}

export interface StartBackgroundTaskInput {
  conversationId: string;
  command: string;
  label?: string;
  workspaceRoot: string;
  waitSeconds?: number;
  sandboxPolicy?: SandboxPolicyConfig;
  sandboxCapabilities?: SandboxCapabilities;
  bypassSandbox?: boolean;
  signal?: AbortSignal;
}

export type StartBackgroundTaskResult =
  | {
      ok: true;
      snapshot: BackgroundTaskSnapshot;
      initialOutput: string;
      exitedEarly: boolean;
    }
  | {
      ok: false;
      error: string;
    };

export interface CheckBackgroundTaskInput {
  conversationId: string;
  taskId: string;
  waitSeconds?: number;
  waitForPattern?: string;
  onlyNew?: boolean;
  tailLines?: number;
  filter?: string;
  signal?: AbortSignal;
}

export type CheckBackgroundTaskResult =
  | {
      ok: true;
      snapshot: BackgroundTaskSnapshot;
      outputText: string;
      newChars: number;
      evictedChars: number;
      waitedMs: number;
      matchedPattern: boolean;
      truncated: boolean;
      sandboxHint?: string;
    }
  | {
      ok: false;
      error: string;
    };

export type StopBackgroundTaskResult =
  | {
      ok: true;
      snapshot: BackgroundTaskSnapshot;
      tailOutput: string;
      wasRunning: boolean;
    }
  | {
      ok: false;
      error: string;
    };

interface ManagedBackgroundTask {
  taskId: string;
  conversationId: string;
  command: string;
  label: string;
  cwd: string;
  status: BackgroundTaskStatus;
  pid?: number;
  startedAt: string;
  startedAtMs: number;
  endedAt?: string;
  endedAtMs?: number;
  exitCode: number | null;
  signal: string | null;
  sandboxed: boolean;
  sandboxBackend: SandboxBackend;
  sandboxAllowBypassInApproval: boolean;
  child: ChildProcess;
  buffer: string;
  baseOffset: number;
  totalOutputChars: number;
  newlineCount: number;
  lastCharWasNewline: boolean;
  agentReadOffset: number;
  agentNotifiedTerminal: boolean;
  stopRequested: boolean;
  waiters: Set<() => void>;
  closePromise: Promise<void>;
  resolveClose: () => void;
}

const DEFAULT_MAX_RUNNING_PER_CONV = 8;
const DEFAULT_MAX_RETAINED_PER_CONV = 20;
const DEFAULT_MAX_OUTPUT_CHARS = 256_000;
const DEFAULT_CHANGE_THROTTLE_MS = 350;
const MAX_CHECK_RETURN_CHARS = 16_000;
const MAX_INITIAL_OUTPUT_CHARS = 8_000;

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.max(min, Math.min(max, n));
}

const MAX_MATCH_PATTERN_CHARS = 256;
const MAX_GLOBAL_RETAINED_TASKS = 64;
const UNSAFE_NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*?{]|\{[0-9]+,?\}\s*\)?\s*[+*?{]/;

export function compileMatcher(pattern: string): (text: string) => boolean {
  const safePattern = pattern.slice(0, MAX_MATCH_PATTERN_CHARS);
  if (UNSAFE_NESTED_QUANTIFIER_RE.test(safePattern)) {
    const lower = safePattern.toLowerCase();
    return (text: string) => text.toLowerCase().includes(lower);
  }
  try {
    const re = new RegExp(safePattern, 'i');
    return (text: string) => re.test(text);
  } catch {
    const lower = safePattern.toLowerCase();
    return (text: string) => text.toLowerCase().includes(lower);
  }
}

function splitOutputLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function buildTailPreview(buffer: string, maxChars = 180): string {
  let end = buffer.length;
  while (end > 0) {
    const nl = buffer.lastIndexOf('\n', end - 1);
    const lineStart = nl === -1 ? 0 : nl + 1;
    const rawLine = buffer.slice(lineStart, end);
    const trimmed = rawLine.trim();
    if (trimmed) {
      return trimmed.length > maxChars ? `…${trimmed.slice(-maxChars)}` : trimmed;
    }
    end = nl === -1 ? 0 : nl;
  }
  return '';
}

function defaultTaskLabel(command: string): string {
  const singleLine = command.trim().replace(/\s+/g, ' ');
  return singleLine.length > 42 ? `${singleLine.slice(0, 42)}…` : singleLine;
}

function formatDurationShort(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m${secs}s`;
}

/**
 * Manages long-running background shell tasks with rolling output capture,
 * incremental/pattern-based progress inspection, per-conversation isolation,
 * and OS process-tree cleanup. Pure Node.js — zero Electron imports.
 */
export class BackgroundTaskManager {
  private readonly maxRunningPerConversation: number;
  private readonly maxRetainedPerConversation: number;
  private readonly maxOutputChars: number;
  private readonly changeThrottleMs: number;
  private readonly onChanged?: () => void;

  private seq = 0;
  private readonly tasks = new Map<string, ManagedBackgroundTask>();
  private notifyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: BackgroundTaskManagerOptions = {}) {
    this.maxRunningPerConversation =
      options.maxRunningPerConversation ?? DEFAULT_MAX_RUNNING_PER_CONV;
    this.maxRetainedPerConversation =
      options.maxRetainedPerConversation ?? DEFAULT_MAX_RETAINED_PER_CONV;
    this.maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    this.changeThrottleMs = options.changeThrottleMs ?? DEFAULT_CHANGE_THROTTLE_MS;
    this.onChanged = options.onChanged;
  }

  private scheduleNotify(immediate = false): void {
    if (!this.onChanged) return;
    if (immediate || this.changeThrottleMs <= 0) {
      if (this.notifyTimer) {
        clearTimeout(this.notifyTimer);
        this.notifyTimer = null;
      }
      this.onChanged();
      return;
    }
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      this.onChanged?.();
    }, this.changeThrottleMs);
    this.notifyTimer.unref?.();
  }

  private computeLineCount(task: ManagedBackgroundTask): number {
    if (task.totalOutputChars === 0) return 0;
    return task.lastCharWasNewline ? task.newlineCount : task.newlineCount + 1;
  }

  private appendOutput(task: ManagedBackgroundTask, chunk: string): void {
    if (!chunk) return;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk.charCodeAt(i) === 10) {
        task.newlineCount++;
      }
    }
    task.lastCharWasNewline = chunk.charCodeAt(chunk.length - 1) === 10;
    task.totalOutputChars += chunk.length;
    task.buffer += chunk;

    if (task.buffer.length > this.maxOutputChars) {
      const dropped = task.buffer.length - this.maxOutputChars;
      task.buffer = task.buffer.slice(dropped);
      task.baseOffset += dropped;
    }

    for (const wake of Array.from(task.waiters)) {
      wake();
    }
    this.scheduleNotify(false);
  }

  private toSnapshot(task: ManagedBackgroundTask): BackgroundTaskSnapshot {
    const endMs = task.endedAtMs ?? Date.now();
    return {
      taskId: task.taskId,
      conversationId: task.conversationId,
      command: task.command,
      label: task.label,
      cwd: task.cwd,
      status: task.status,
      pid: task.pid,
      startedAt: task.startedAt,
      endedAt: task.endedAt,
      durationMs: Math.max(0, endMs - task.startedAtMs),
      exitCode: task.exitCode,
      signal: task.signal,
      sandboxed: task.sandboxed,
      sandboxBackend: task.sandboxBackend,
      totalOutputChars: task.totalOutputChars,
      lineCount: this.computeLineCount(task),
      tailPreview: buildTailPreview(task.buffer),
      unreadChars: Math.max(0, task.totalOutputChars - task.agentReadOffset),
    };
  }

  private pruneFinishedForConversation(conversationId: string): void {
    const convTasks = Array.from(this.tasks.values()).filter(
      (t) => t.conversationId === conversationId
    );
    if (convTasks.length > this.maxRetainedPerConversation) {
      const finishedOldestFirst = convTasks
        .filter((t) => t.status !== 'running')
        .sort((a, b) => (a.endedAtMs ?? a.startedAtMs) - (b.endedAtMs ?? b.startedAtMs));

      let excess = convTasks.length - this.maxRetainedPerConversation;
      for (const victim of finishedOldestFirst) {
        if (excess <= 0) break;
        this.tasks.delete(victim.taskId);
        excess--;
      }
    }

    if (this.tasks.size > MAX_GLOBAL_RETAINED_TASKS) {
      const globalFinished = Array.from(this.tasks.values())
        .filter((t) => t.status !== 'running')
        .sort((a, b) => (a.endedAtMs ?? a.startedAtMs) - (b.endedAtMs ?? b.startedAtMs));
      let globalExcess = this.tasks.size - MAX_GLOBAL_RETAINED_TASKS;
      for (const victim of globalFinished) {
        if (globalExcess <= 0) break;
        this.tasks.delete(victim.taskId);
        globalExcess--;
      }
    }
  }

  async startTask(input: StartBackgroundTaskInput): Promise<StartBackgroundTaskResult> {
    if (input.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const command = input.command.trim();
    if (!command) {
      return { ok: false, error: '后台命令不能为空。' };
    }
    if (!input.workspaceRoot) {
      return { ok: false, error: '当前项目未绑定本地目录，无法启动后台任务。' };
    }

    const runningCount = Array.from(this.tasks.values()).filter(
      (t) => t.conversationId === input.conversationId && t.status === 'running'
    ).length;
    if (runningCount >= this.maxRunningPerConversation) {
      return {
        ok: false,
        error: `当前会话已有 ${runningCount} 个运行中的后台任务（上限 ${this.maxRunningPerConversation}），请先使用 stop_background_task 停止部分任务后再启动新任务。`,
      };
    }

    const spec = buildCommandSpawnSpec({
      command,
      workspaceRoot: input.workspaceRoot,
      policy: input.sandboxPolicy,
      bypassSandbox: input.bypassSandbox,
      capabilities: input.sandboxCapabilities,
    });

    const isPosix = process.platform !== 'win32';
    const child = spec.shell
      ? spawn(spec.command, {
          cwd: spec.cwd,
          shell: true,
          env: spec.env,
          detached: isPosix,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      : spawn(spec.command, spec.args, {
          cwd: spec.cwd,
          shell: false,
          env: spec.env,
          detached: isPosix,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

    let resolveClose!: () => void;
    const closePromise = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });

    const nowMs = Date.now();
    const taskId = `bg_${++this.seq}`;
    const task: ManagedBackgroundTask = {
      taskId,
      conversationId: input.conversationId,
      command,
      label: input.label?.trim() || defaultTaskLabel(command),
      cwd: input.workspaceRoot,
      status: 'running',
      pid: child.pid,
      startedAt: new Date(nowMs).toISOString(),
      startedAtMs: nowMs,
      exitCode: null,
      signal: null,
      sandboxed: spec.sandboxed,
      sandboxBackend: spec.backend,
      sandboxAllowBypassInApproval: input.sandboxPolicy?.allowBypassInApproval !== false,
      child,
      buffer: '',
      baseOffset: 0,
      totalOutputChars: 0,
      newlineCount: 0,
      lastCharWasNewline: false,
      agentReadOffset: 0,
      agentNotifiedTerminal: false,
      stopRequested: false,
      waiters: new Set(),
      closePromise,
      resolveClose,
    };

    this.tasks.set(taskId, task);
    this.pruneFinishedForConversation(input.conversationId);

    const stdoutDecoder = new StringDecoder('utf-8');
    const stderrDecoder = new StringDecoder('utf-8');
    let settled = false;

    const finalizeTask = (
      status: BackgroundTaskStatus,
      exitCode: number | null,
      sig: NodeJS.Signals | null
    ) => {
      if (settled) return;
      settled = true;
      const tailStdout = stdoutDecoder.end();
      const tailStderr = stderrDecoder.end();
      if (tailStdout) this.appendOutput(task, tailStdout);
      if (tailStderr) this.appendOutput(task, tailStderr);

      const endMs = Date.now();
      task.endedAtMs = endMs;
      task.endedAt = new Date(endMs).toISOString();
      task.exitCode = exitCode;
      task.signal = sig;
      task.status = status;

      for (const wake of Array.from(task.waiters)) {
        wake();
      }
      task.resolveClose();
      this.scheduleNotify(true);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      this.appendOutput(task, stdoutDecoder.write(chunk));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      this.appendOutput(task, stderrDecoder.write(chunk));
    });
    child.on('error', (err) => {
      this.appendOutput(task, `\n[spawn error] ${err.message}\n`);
      finalizeTask(task.stopRequested ? 'stopped' : 'failed', null, null);
    });
    child.on('close', (code, sig) => {
      const nextStatus: BackgroundTaskStatus = task.stopRequested
        ? 'stopped'
        : code === 0
          ? 'completed'
          : 'failed';
      finalizeTask(nextStatus, code, sig);
    });

    this.scheduleNotify(true);

    const waitSeconds = clampNumber(input.waitSeconds, 1, 0, 15);
    const waitMs = Math.round(waitSeconds * 1000);

    if (waitMs > 0 && task.status === 'running') {
      try {
        await this.waitForTaskCondition(task, waitMs, input.signal, () => task.status !== 'running');
      } catch (err) {
        if (input.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          await this.stopTask(undefined, task.taskId);
          throw err;
        }
        throw err;
      }
    } else if (input.signal?.aborted) {
      await this.stopTask(undefined, task.taskId);
      throw new DOMException('Aborted', 'AbortError');
    }

    const initialOutput =
      task.buffer.length > MAX_INITIAL_OUTPUT_CHARS
        ? `…[showing last ${MAX_INITIAL_OUTPUT_CHARS} chars]\n${task.buffer.slice(-MAX_INITIAL_OUTPUT_CHARS)}`
        : task.buffer;

    task.agentReadOffset = task.totalOutputChars;
    task.agentNotifiedTerminal = task.status !== 'running';
    this.scheduleNotify(true);

    return {
      ok: true,
      snapshot: this.toSnapshot(task),
      initialOutput,
      exitedEarly: task.status !== 'running',
    };
  }

  private waitForTaskCondition(
    task: ManagedBackgroundTask,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    predicate: () => boolean
  ): Promise<void> {
    if (predicate()) return Promise.resolve();
    if (signal?.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }

    return new Promise<void>((resolve, reject) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        task.waiters.delete(check);
        signal?.removeEventListener('abort', onAbort);
      };

      const check = () => {
        if (done) return;
        if (predicate()) {
          done = true;
          cleanup();
          resolve();
        }
      };

      const onAbort = () => {
        if (done) return;
        done = true;
        cleanup();
        reject(new DOMException('Aborted', 'AbortError'));
      };

      task.waiters.add(check);
      signal?.addEventListener('abort', onAbort, { once: true });

      timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        resolve();
      }, timeoutMs);
      timer.unref?.();
    });
  }

  async checkTask(input: CheckBackgroundTaskInput): Promise<CheckBackgroundTaskResult> {
    const task = this.tasks.get(input.taskId);
    if (!task) {
      return { ok: false, error: `未找到后台任务 "${input.taskId}"。` };
    }
    if (task.conversationId !== input.conversationId) {
      return { ok: false, error: `后台任务 "${input.taskId}" 不属于当前会话，拒绝访问。` };
    }
    if (input.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const waitSeconds = clampNumber(input.waitSeconds, 0, 0, 30);
    const waitMsLimit = Math.round(waitSeconds * 1000);
    const patternStr = input.waitForPattern?.trim() || undefined;
    const patternMatcher = patternStr ? compileMatcher(patternStr) : undefined;
    let scanCursor = Math.max(task.baseOffset, task.agentReadOffset);
    const waitStartMs = Date.now();

    const hasPatternMatch = () => {
      if (!patternMatcher) return false;
      const overlap = 512;
      const effectiveStart = Math.max(task.baseOffset, scanCursor - overlap);
      const rel = Math.max(0, effectiveStart - task.baseOffset);
      if (rel >= task.buffer.length) return false;
      const hit = patternMatcher(task.buffer.slice(rel));
      scanCursor = task.baseOffset + task.buffer.length;
      return hit;
    };

    let matchedPattern = hasPatternMatch();
    if (task.status === 'running' && waitMsLimit > 0 && !matchedPattern) {
      await this.waitForTaskCondition(task, waitMsLimit, input.signal, () => {
        if (task.status !== 'running') return true;
        if (hasPatternMatch()) {
          matchedPattern = true;
          return true;
        }
        return false;
      });
    }
    if (patternMatcher && !matchedPattern) {
      matchedPattern = hasPatternMatch();
    }

    const waitedMs = Date.now() - waitStartMs;
    const prevReadOffset = task.agentReadOffset;
    const onlyNew = input.onlyNew === true;
    const tailLines = Math.round(clampNumber(input.tailLines, 80, 1, 400));
    const evictedChars =
      onlyNew && prevReadOffset < task.baseOffset ? task.baseOffset - prevReadOffset : 0;

    let rawText: string;
    if (onlyNew) {
      const startIdx = Math.max(0, prevReadOffset - task.baseOffset);
      rawText = task.buffer.slice(startIdx);
    } else {
      const lines = splitOutputLines(task.buffer);
      rawText = lines.slice(-tailLines).join('\n');
    }

    const filterStr = input.filter?.trim() || undefined;
    if (filterStr && rawText) {
      const lineMatcher = compileMatcher(filterStr);
      rawText = splitOutputLines(rawText).filter((line) => lineMatcher(line)).join('\n');
    }

    let truncated = false;
    let outputText = rawText;
    if (outputText.length > MAX_CHECK_RETURN_CHARS) {
      truncated = true;
      outputText = `…[output truncated, showing last ${MAX_CHECK_RETURN_CHARS} chars]\n${outputText.slice(
        -MAX_CHECK_RETURN_CHARS
      )}`;
    }

    const newChars = Math.max(0, task.totalOutputChars - prevReadOffset);
    task.agentReadOffset = task.totalOutputChars;
    task.agentNotifiedTerminal = task.status !== 'running';
    this.scheduleNotify(true);

    const sandboxHint =
      task.status === 'failed' &&
      task.sandboxed &&
      isLikelySandboxRestrictionError(task.buffer)
        ? task.sandboxAllowBypassInApproval
          ? '\n\n[sandbox] 该后台任务在隔离沙盒内受限（只读文件系统、家目录隔离或已禁用网络）。如确需访问宿主机或外网，可在调用 run_command 时设置 bypassSandbox: true 并填写 bypassReason 向用户申请沙盒外运行。'
          : '\n\n[sandbox] 该后台任务在隔离沙盒内受限，当前安全设置已禁用「允许审批时单次绕过沙盒」。'
        : undefined;

    return {
      ok: true,
      snapshot: this.toSnapshot(task),
      outputText,
      newChars,
      evictedChars,
      waitedMs,
      matchedPattern,
      truncated,
      sandboxHint,
    };
  }

  async stopTask(
    conversationId: string | undefined,
    taskId: string
  ): Promise<StopBackgroundTaskResult> {
    const task = this.tasks.get(taskId);
    if (!task) {
      return { ok: false, error: `未找到后台任务 "${taskId}"。` };
    }
    if (conversationId !== undefined && task.conversationId !== conversationId) {
      return { ok: false, error: `后台任务 "${taskId}" 不属于当前会话，拒绝停止。` };
    }

    const wasRunning = task.status === 'running';
    if (wasRunning) {
      task.stopRequested = true;
      killProcessTree(task.child, 'SIGTERM');

      const killTimer = setTimeout(() => {
        if (task.child.exitCode === null && task.child.signalCode === null) {
          killProcessTree(task.child, 'SIGKILL');
        }
      }, 1_500);
      killTimer.unref?.();

      let waitTimeout: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        task.closePromise,
        new Promise<void>((resolve) => {
          waitTimeout = setTimeout(resolve, 2_000);
          waitTimeout.unref?.();
        }),
      ]);
      clearTimeout(killTimer);
      if (waitTimeout) clearTimeout(waitTimeout);

      if (task.status === 'running') {
        const endMs = Date.now();
        task.status = 'stopped';
        task.endedAtMs = endMs;
        task.endedAt = new Date(endMs).toISOString();
        try {
          task.child.stdout?.destroy();
          task.child.stderr?.destroy();
        } catch {
          // ignore stream destroy errors
        }
      }
    }

    task.agentReadOffset = task.totalOutputChars;
    task.agentNotifiedTerminal = true;
    this.scheduleNotify(true);

    const tailLines = splitOutputLines(task.buffer).slice(-40).join('\n');
    const tailOutput =
      tailLines.length > 4_000 ? `…\n${tailLines.slice(-4_000)}` : tailLines;

    return {
      ok: true,
      snapshot: this.toSnapshot(task),
      tailOutput,
      wasRunning,
    };
  }

  listTasks(conversationId?: string, includeCompleted = true): BackgroundTaskSnapshot[] {
    const out: BackgroundTaskSnapshot[] = [];
    for (const task of this.tasks.values()) {
      if (conversationId !== undefined && task.conversationId !== conversationId) {
        continue;
      }
      if (!includeCompleted && task.status !== 'running') {
        continue;
      }
      out.push(this.toSnapshot(task));
    }
    return out.sort((a, b) => {
      if (a.status === 'running' && b.status !== 'running') return -1;
      if (a.status !== 'running' && b.status === 'running') return 1;
      return b.startedAt.localeCompare(a.startedAt);
    });
  }

  getOutputSnapshot(taskId: string, tailLines = 200): BackgroundTaskOutputSnapshot | null {
    const task = this.tasks.get(taskId);
    if (!task) return null;
    const safeTail = Math.round(clampNumber(tailLines, 200, 1, 1000));
    const lines = splitOutputLines(task.buffer);
    const sliced = lines.slice(-safeTail).join('\n');
    const truncated = lines.length > safeTail || task.baseOffset > 0;
    const endMs = task.endedAtMs ?? Date.now();

    return {
      taskId: task.taskId,
      status: task.status,
      outputText: sliced,
      totalOutputChars: task.totalOutputChars,
      lineCount: this.computeLineCount(task),
      truncated,
      durationMs: Math.max(0, endMs - task.startedAtMs),
      exitCode: task.exitCode,
    };
  }

  removeTask(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task || task.status === 'running') return false;
    this.tasks.delete(taskId);
    this.scheduleNotify(true);
    return true;
  }

  async stopAllForConversation(conversationId: string): Promise<void> {
    const runningIds = Array.from(this.tasks.values())
      .filter((t) => t.conversationId === conversationId && t.status === 'running')
      .map((t) => t.taskId);
    await Promise.allSettled(runningIds.map((id) => this.stopTask(undefined, id)));
  }

  async disposeAll(): Promise<void> {
    if (this.notifyTimer) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
    }
    const runningIds = Array.from(this.tasks.values())
      .filter((t) => t.status === 'running')
      .map((t) => t.taskId);
    await Promise.allSettled(runningIds.map((id) => this.stopTask(undefined, id)));
  }

  /**
   * Builds a compact ambient status section for the active conversation so the agent
   * stays aware of running or unacknowledged finished background tasks across turns.
   * Returns `undefined` when there are none (zero token overhead on normal turns).
   */
  buildAmbientStatusSection(conversationId: string): string | undefined {
    const relevant: BackgroundTaskSnapshot[] = [];
    for (const task of this.tasks.values()) {
      if (task.conversationId !== conversationId) continue;
      if (task.status === 'running' || !task.agentNotifiedTerminal) {
        relevant.push(this.toSnapshot(task));
      }
    }
    if (relevant.length === 0) return undefined;

    const lines = relevant.map((t) => {
      const dur = formatDurationShort(t.durationMs);
      const exitPart = t.exitCode !== null ? ` exit=${t.exitCode}` : '';
      const unreadPart = t.unreadChars > 0 ? ` unread=${t.unreadChars} chars` : ' unread=0';
      return `- [${t.taskId}] ${t.status}${exitPart} · ${dur} · "${t.label}" (cmd: \`${t.command}\`, lines=${t.lineCount},${unreadPart})`;
    });

    return [
      '<background_tasks_status>',
      ...lines,
      'Use `check_background_task(taskId, ...)` to inspect latest/unread output or wait for progress, and `stop_background_task(taskId)` to stop a running task.',
      '</background_tasks_status>',
    ].join('\n');
  }
}
