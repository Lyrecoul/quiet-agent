import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BackgroundTaskManager } from './background-tasks.js';

describe('BackgroundTaskManager', () => {
  let root: string;
  let manager: BackgroundTaskManager;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'quiet-bg-tasks-'));
    manager = new BackgroundTaskManager({ changeThrottleMs: 0 });
  });

  afterEach(async () => {
    await manager.disposeAll();
    rmSync(root, { recursive: true, force: true });
  });

  it('starts a background command, tracks incremental progress via checkTask(onlyNew), and completes', async () => {
    const script =
      "console.log('step-1'); setTimeout(() => console.log('step-2'), 120); setTimeout(() => { console.log('step-3'); process.exit(0); }, 260);";
    const startRes = await manager.startTask({
      conversationId: 'conv_1',
      workspaceRoot: root,
      command: `node -e "${script}"`,
      label: '多阶段构建',
      waitSeconds: 0.05,
    });

    expect(startRes.ok).toBe(true);
    if (!startRes.ok) return;
    expect(startRes.snapshot.taskId).toBe('bg_1');
    expect(startRes.snapshot.status).toBe('running');
    expect(startRes.snapshot.label).toBe('多阶段构建');

    const firstCheck = await manager.checkTask({
      conversationId: 'conv_1',
      taskId: 'bg_1',
      waitSeconds: 1.5,
      waitForPattern: 'step-2',
      onlyNew: true,
    });
    expect(firstCheck.ok).toBe(true);
    if (!firstCheck.ok) return;
    expect(firstCheck.matchedPattern).toBe(true);
    expect(firstCheck.outputText).toContain('step-2');

    const finalCheck = await manager.checkTask({
      conversationId: 'conv_1',
      taskId: 'bg_1',
      waitSeconds: 3,
      onlyNew: true,
    });
    expect(finalCheck.ok).toBe(true);
    if (!finalCheck.ok) return;
    expect(finalCheck.snapshot.status).toBe('completed');
    expect(finalCheck.snapshot.exitCode).toBe(0);
    expect(finalCheck.outputText).toContain('step-3');
    expect(finalCheck.outputText).not.toContain('step-1');
  });

  it('aborts checkTask wait without killing the underlying background process', async () => {
    const startRes = await manager.startTask({
      conversationId: 'conv_abort_check',
      workspaceRoot: root,
      command: 'node -e "setInterval(() => {}, 1000)"',
      waitSeconds: 0.05,
    });
    expect(startRes.ok).toBe(true);
    if (!startRes.ok) return;

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 60);

    await expect(
      manager.checkTask({
        conversationId: 'conv_abort_check',
        taskId: startRes.snapshot.taskId,
        waitSeconds: 5,
        signal: ac.signal,
      })
    ).rejects.toThrow(/Abort/);

    const list = manager.listTasks('conv_abort_check');
    expect(list).toHaveLength(1);
    expect(list[0]?.status).toBe('running');
  });

  it('stops a running background task cleanly and records stopped status', async () => {
    const startRes = await manager.startTask({
      conversationId: 'conv_stop',
      workspaceRoot: root,
      command: 'node -e "console.log(\'alive\'); setInterval(() => {}, 1000)"',
      waitSeconds: 0.15,
    });
    expect(startRes.ok).toBe(true);
    if (!startRes.ok) return;

    const stopRes = await manager.stopTask('conv_stop', startRes.snapshot.taskId);
    expect(stopRes.ok).toBe(true);
    if (!stopRes.ok) return;
    expect(stopRes.wasRunning).toBe(true);
    expect(stopRes.snapshot.status).toBe('stopped');
  });

  it('supports filter, tailLines, rolling buffer eviction, conversation isolation, and non-destructive UI snapshots', async () => {
    const tinyManager = new BackgroundTaskManager({
      maxOutputChars: 120,
      changeThrottleMs: 0,
    });
    try {
      const startRes = await tinyManager.startTask({
        conversationId: 'conv_iso_a',
        workspaceRoot: root,
        command:
          'node -e "for (let i = 1; i <= 20; i++) console.log(\'LINE_\' + i + (i % 5 === 0 ? \' ERROR\' : \' ok\'));"',
        waitSeconds: 3,
      });
      expect(startRes.ok).toBe(true);
      if (!startRes.ok) return;

      // Cross-conversation access is rejected
      const denied = await tinyManager.checkTask({
        conversationId: 'conv_iso_b',
        taskId: startRes.snapshot.taskId,
      });
      expect(denied.ok).toBe(false);

      // Non-destructive UI snapshot preserves output tail
      const uiSnap = tinyManager.getOutputSnapshot(startRes.snapshot.taskId, 5);
      expect(uiSnap).not.toBeNull();
      expect(uiSnap?.truncated).toBe(true);
      expect(uiSnap?.outputText).toContain('LINE_20');

      const filtered = await tinyManager.checkTask({
        conversationId: 'conv_iso_a',
        taskId: startRes.snapshot.taskId,
        tailLines: 20,
        filter: 'ERROR',
      });
      expect(filtered.ok).toBe(true);
      if (!filtered.ok) return;
      expect(filtered.outputText).toContain('ERROR');
      expect(filtered.outputText).not.toContain('LINE_19 ok');
    } finally {
      await tinyManager.disposeAll();
    }
  });

  it('builds ambient status section only when running or unacknowledged finished tasks exist', async () => {
    expect(manager.buildAmbientStatusSection('conv_amb')).toBeUndefined();

    const startRes = await manager.startTask({
      conversationId: 'conv_amb',
      workspaceRoot: root,
      command: 'node -e "setTimeout(() => console.log(\'done\'), 120)"',
      label: '测试任务',
      waitSeconds: 0.05,
    });
    expect(startRes.ok).toBe(true);
    if (!startRes.ok) return;

    const ambientRunning = manager.buildAmbientStatusSection('conv_amb');
    expect(ambientRunning).toContain('<background_tasks_status>');
    expect(ambientRunning).toContain(startRes.snapshot.taskId);
    expect(ambientRunning).toContain('测试任务');

    await manager.checkTask({
      conversationId: 'conv_amb',
      taskId: startRes.snapshot.taskId,
      waitSeconds: 2,
    });

    // Once finished and acknowledged by checkTask, ambient section disappears
    expect(manager.buildAmbientStatusSection('conv_amb')).toBeUndefined();
  });

  it('guards compileMatcher against catastrophic ReDoS patterns', async () => {
    const { compileMatcher } = await import('./background-tasks.js');
    const matcher = compileMatcher('(a+)+$');
    const t0 = Date.now();
    expect(matcher('a'.repeat(40) + '!')).toBe(false);
    expect(Date.now() - t0).toBeLessThan(100);
  });
});
