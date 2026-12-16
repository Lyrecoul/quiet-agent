import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { computeLineDiff } from './diff.js';
import { LocalWorkspaceToolExecutor } from './executor.js';

describe('computeLineDiff and executor output metadata', () => {
  let root: string;
  const executor = new LocalWorkspaceToolExecutor();

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'quiet-agent-diff-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('computes accurate additions, removals, and unified diff hunks', () => {
    const created = computeLineDiff('', 'line 1\nline 2\nline 3\n', 'src/new.ts');
    expect(created.addedLines).toBe(3);
    expect(created.removedLines).toBe(0);
    expect(created.diff).toContain('--- a/src/new.ts');
    expect(created.diff).toContain('+++ b/src/new.ts');
    expect(created.diff).toContain('+line 1');

    const edited = computeLineDiff(
      'a\nb\nc\nd\ne\nf\ng\n',
      'a\nb\nc_mod\nd\ne\nf\ng\nh\n',
      'src/app.ts'
    );
    expect(edited.addedLines).toBe(2);
    expect(edited.removedLines).toBe(1);
    expect(edited.diff).toContain('-c');
    expect(edited.diff).toContain('+c_mod');
    expect(edited.diff).toContain('+h');
  });

  it('normalizes CRLF and truncates oversized diffs safely', () => {
    const crlf = computeLineDiff('a\r\nb\r\n', 'a\r\nb2\r\n', 'win.txt');
    expect(crlf.addedLines).toBe(1);
    expect(crlf.removedLines).toBe(1);

    const bigAfter = Array.from({ length: 400 }, (_, i) => `line_${i}_payload_content`).join('\n');
    const truncated = computeLineDiff('', bigAfter, 'big.txt', { maxDiffChars: 600 });
    expect(truncated.truncated).toBe(true);
    expect(truncated.diff).toContain('diff truncated');
    expect(truncated.diff.length).toBeLessThanOrEqual(600);
  });

  it('populates fileChange and artifact.diff on write_file and edit_file, and executes focus/todo tools', async () => {
    const ctx = { workspaceRoot: root, conversationId: 'c_diff', signal: new AbortController().signal };

    const writeNew = await executor.execute(
      'write_file',
      { path: 'notes.md', content: '# Title\nLine A\n' },
      ctx
    );
    expect(writeNew.isError).toBe(false);
    expect(writeNew.fileChange).toEqual({
      path: 'notes.md',
      changeType: 'created',
      addedLines: 2,
      removedLines: 0,
      artifactId: 'file_notes_md',
    });
    expect(writeNew.artifact?.changeType).toBe('created');
    expect(writeNew.artifact?.addedLines).toBe(2);
    expect(writeNew.artifact?.diff).toContain('+# Title');

    const editRes = await executor.execute(
      'edit_file',
      { path: 'notes.md', target: 'Line A', replacement: 'Line A1\nLine A2' },
      ctx
    );
    expect(editRes.isError).toBe(false);
    expect(editRes.fileChange).toEqual({
      path: 'notes.md',
      changeType: 'modified',
      addedLines: 2,
      removedLines: 1,
      artifactId: 'file_notes_md',
    });
    expect(editRes.artifact?.diff).toContain('-Line A');
    expect(editRes.artifact?.diff).toContain('+Line A1');

    writeFileSync(join(root, 'existing.txt'), 'old1\nold2\n', 'utf-8');
    const overwriteRes = await executor.execute(
      'write_file',
      { path: 'existing.txt', content: 'old1\nnew2\nnew3\n' },
      ctx
    );
    expect(overwriteRes.fileChange?.changeType).toBe('modified');
    expect(overwriteRes.fileChange?.addedLines).toBe(2);
    expect(overwriteRes.fileChange?.removedLines).toBe(1);

    const focusRes = await executor.execute('update_focus', { focus: '正在核对 diff 输出' }, ctx);
    expect(focusRes.isError).toBe(false);
    expect(focusRes.focusUpdate).toBe('正在核对 diff 输出');

    const todoRes = await executor.execute(
      'update_todos',
      {
        title: '验证任务',
        items: [
          { title: '生成文件', status: 'done' },
          { title: '运行测试', status: 'in_progress' },
        ],
      },
      ctx
    );
    expect(todoRes.isError).toBe(false);
    expect(todoRes.todoList?.items).toHaveLength(2);
  });
});
