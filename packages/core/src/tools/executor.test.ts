import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  listWorkspaceFiles,
  LocalWorkspaceToolExecutor,
  resolveWorkspacePath,
} from './executor.js';

describe('LocalWorkspaceToolExecutor', () => {
  let root: string;
  const executor = new LocalWorkspaceToolExecutor();

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'quiet-agent-ws-'));
    writeFileSync(join(root, 'hello.md'), '# Hello\nQuiet Agent workspace\n', 'utf-8');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('blocks path traversal outside bound workspace root', () => {
    expect(() => resolveWorkspacePath(root, '../etc/passwd')).toThrow(/越界/);
    expect(() => resolveWorkspacePath(root, '/etc/hosts')).toThrow(/越界/);
  });

  it('executes read_file, list_dir, grep_search, write_file, edit_file, and run_command safely', async () => {
    const ctx = { workspaceRoot: root, conversationId: 'c1', signal: new AbortController().signal };

    const listRes = await executor.execute('list_dir', { path: '.' }, ctx);
    expect(listRes.isError).toBe(false);
    expect(listRes.outputText).toContain('hello.md');

    const readRes = await executor.execute('read_file', { path: 'hello.md' }, ctx);
    expect(readRes.outputText).toContain('Quiet Agent workspace');

    const grepRes = await executor.execute('grep_search', { query: 'Quiet' }, ctx);
    expect(grepRes.outputText).toContain('hello.md:2:');

    const writeRes = await executor.execute(
      'write_file',
      { path: 'notes/plan.md', content: '# Plan\nStep 1\n' },
      ctx
    );
    expect(writeRes.isError).toBe(false);
    expect(writeRes.artifact?.filePath).toBe('notes/plan.md');

    const editRes = await executor.execute(
      'edit_file',
      { path: 'notes/plan.md', target: 'Step 1', replacement: 'Step 1 (done)' },
      ctx
    );
    expect(editRes.isError).toBe(false);
    expect(editRes.artifact?.content).toContain('Step 1 (done)');

    const files = listWorkspaceFiles(root, 'plan');
    expect(files).toEqual(['notes/plan.md']);

    const cmdRes = await executor.execute('run_command', { command: 'echo quiet-ok' }, ctx);
    expect(cmdRes.isError).toBe(false);
    expect(cmdRes.outputText).toContain('quiet-ok');
  });

  it('rejects dangling symlinks pointing outside workspace, preserves $ tokens in edit_file, and honors pre-aborted run_command signals', async () => {
    symlinkSync(join(root, '../nonexistent-outside-target'), join(root, 'dangling-out'));
    expect(() => resolveWorkspacePath(root, 'dangling-out')).toThrow(/越界|符号链接/);

    writeFileSync(join(root, 'dollar.txt'), 'PREFIX Step 1 SUFFIX', 'utf-8');
    const ctx = { workspaceRoot: root, conversationId: 'c1', signal: new AbortController().signal };
    const replacement = "Cost $$5 and $& and $' tail";
    const editRes = await executor.execute(
      'edit_file',
      { path: 'dollar.txt', target: 'Step 1', replacement },
      ctx
    );
    expect(editRes.isError).toBe(false);
    expect(editRes.artifact?.content).toBe(`PREFIX ${replacement} SUFFIX`);

    const ac = new AbortController();
    ac.abort();
    const abortedCtx = { workspaceRoot: root, conversationId: 'c1', signal: ac.signal };
    await expect(
      executor.execute('run_command', { command: 'touch should-not-exist.txt' }, abortedCtx)
    ).rejects.toThrow(/Abort/);
    expect(existsSync(join(root, 'should-not-exist.txt'))).toBe(false);
  });
});
