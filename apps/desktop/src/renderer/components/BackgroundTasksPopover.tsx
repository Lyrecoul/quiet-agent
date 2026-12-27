import { useCallback, useEffect, useState } from 'react';
import { ChevronRight, Shield, Square, Terminal, X } from 'lucide-react';
import type { BackgroundTaskOutputSnapshot } from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { formatCompactDuration } from '../data/seedData';
import { useTransientFlag } from '../hooks/useTransientFlag';
import { CopyIconMorph } from './CopyIconMorph';
import { writeTextToClipboard } from '../utils/clipboard';

const STATUS_LABELS: Record<string, string> = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
};

export function BackgroundTasksPopover() {
  const activeConvId = useAppStore((s) => s.activeConvId);
  const backgroundTasks = useAppStore((s) => s.backgroundTasks);
  const activePopover = useAppStore((s) => s.activePopover);
  const setActivePopover = useAppStore((s) => s.setActivePopover);
  const stopBackgroundTask = useAppStore((s) => s.stopBackgroundTask);
  const removeBackgroundTask = useAppStore((s) => s.removeBackgroundTask);

  const convTasks = activeConvId
    ? backgroundTasks.filter((t) => t.conversationId === activeConvId)
    : [];

  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [outputSnap, setOutputSnap] = useState<BackgroundTaskOutputSnapshot | null>(null);
  const [copiedTaskId, setCopiedTaskId] = useState<string | null>(null);
  const [copiedFlag, triggerCopiedFlag] = useTransientFlag(1600);

  const isOpen = activePopover === 'bgTasks';
  const runningCount = convTasks.filter((t) => t.status === 'running').length;

  useEffect(() => {
    if (!isOpen) {
      setExpandedTaskId(null);
      setOutputSnap(null);
    }
  }, [isOpen]);

  const handleCopyTaskOutput = async (taskId: string, text: string) => {
    try {
      await writeTextToClipboard(text);
      setCopiedTaskId(taskId);
      triggerCopiedFlag();
    } catch {
      useAppStore.getState().showToast('复制失败，请检查剪贴板权限');
    }
  };

  const fetchOutput = useCallback(async (taskId: string) => {
    if (!window.quietAgent?.getBackgroundTaskOutput) return;
    const snap = await window.quietAgent.getBackgroundTaskOutput(taskId, 200);
    setOutputSnap((prev) => {
      if (!snap) return null;
      if (
        prev &&
        prev.taskId === snap.taskId &&
        prev.totalOutputChars === snap.totalOutputChars &&
        prev.status === snap.status
      ) {
        return prev;
      }
      return snap;
    });
  }, []);

  useEffect(() => {
    if (!isOpen || !expandedTaskId) return;
    const exists = convTasks.some((t) => t.taskId === expandedTaskId);
    if (!exists) {
      setExpandedTaskId(null);
      setOutputSnap(null);
      return;
    }
    void fetchOutput(expandedTaskId);
    const expandedTask = convTasks.find((t) => t.taskId === expandedTaskId);
    if (expandedTask?.status !== 'running') return;
    const timer = setInterval(() => {
      void fetchOutput(expandedTaskId);
    }, 1000);
    return () => clearInterval(timer);
  }, [isOpen, expandedTaskId, convTasks, fetchOutput]);

  if (!activeConvId || convTasks.length === 0) {
    return null;
  }

  return (
    <div className="bg-tasks-anchor">
      <button
        type="button"
        className={`bg-tasks-pill${isOpen ? ' open' : ''}${runningCount > 0 ? ' has-running' : ''}`}
        title={
          runningCount > 0
            ? `${runningCount} 个后台任务运行中（共 ${convTasks.length} 个），点击查看输出与管理`
            : `${convTasks.length} 个后台任务，点击查看输出`
        }
        onClick={(e) => {
          e.stopPropagation();
          setActivePopover(isOpen ? null : 'bgTasks');
        }}
      >
        <span className={`bg-tasks-dot${runningCount > 0 ? ' running' : ''}`} aria-hidden="true" />
        <span className="bg-tasks-pill-label">
          后台 {runningCount > 0 ? runningCount : convTasks.length}
        </span>
      </button>

      <div
        className={`bg-tasks-popover elevated-popover${isOpen ? ' open' : ''}`}
        role="dialog"
        aria-label="后台任务列表"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="bg-tasks-pop-head">
          <span>后台任务</span>
          <span className="bg-tasks-pop-meta mono">
            {runningCount > 0 ? `${runningCount} 运行中 · ` : ''}
            {convTasks.length} 项
          </span>
        </div>

        <div className="bg-tasks-list">
          {convTasks.map((task) => {
            const isExpanded = expandedTaskId === task.taskId;
            const isRunning = task.status === 'running';
            const durLabel = formatCompactDuration(task.durationMs) ?? '<1s';
            const outText =
              isExpanded && outputSnap?.taskId === task.taskId
                ? outputSnap.outputText
                : task.tailPreview;

            return (
              <div
                key={task.taskId}
                className={`bg-task-item${isExpanded ? ' is-expanded' : ''}`}
              >
                <div className="bg-task-row">
                  <button
                    type="button"
                    className="bg-task-toggle"
                    aria-expanded={isExpanded}
                    onClick={() => {
                      const nextId = isExpanded ? null : task.taskId;
                      setExpandedTaskId(nextId);
                      if (nextId) void fetchOutput(nextId);
                    }}
                  >
                    <ChevronRight
                      size={12}
                      strokeWidth={1.6}
                      className={`bg-task-chevron${isExpanded ? ' open' : ''}`}
                    />
                    <span
                      className={`bg-task-status-dot ${task.status}`}
                      title={STATUS_LABELS[task.status] ?? task.status}
                    />
                    <span className="bg-task-label truncate" title={task.command}>
                      {task.label}
                    </span>
                    <span className="bg-task-id mono">{task.taskId}</span>
                    {task.sandboxed && (
                      <span
                        className="bg-task-shield"
                        title={`运行于 ${task.sandboxBackend} 沙盒`}
                      >
                        <Shield size={11} strokeWidth={1.6} />
                      </span>
                    )}
                    <span className="bg-task-dur mono">{durLabel}</span>
                    {task.exitCode !== null && (
                      <span
                        className={`bg-task-exit mono${task.exitCode !== 0 ? ' err' : ''}`}
                      >
                        #{task.exitCode}
                      </span>
                    )}
                  </button>

                  {isRunning ? (
                    <button
                      type="button"
                      className="bg-task-action stop"
                      title="停止该后台任务"
                      onClick={() => void stopBackgroundTask(task.taskId)}
                    >
                      <Square size={10.5} fill="currentColor" strokeWidth={0} />
                      <span>停止</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="bg-task-action remove"
                      title="从列表移除"
                      onClick={() => void removeBackgroundTask(task.taskId)}
                    >
                      <X size={12} strokeWidth={1.6} />
                    </button>
                  )}
                </div>

                <div className={`bg-task-detail-shell${isExpanded ? ' open' : ''}`} aria-hidden={!isExpanded}>
                  <div className="bg-task-detail-inner">
                    <div className="bg-task-detail">
                      <div className="bg-task-cmd-line mono">
                        <Terminal size={11} strokeWidth={1.6} style={{ flexShrink: 0 }} />
                        <span className="truncate" style={{ flex: 1, minWidth: 0 }} title={task.command}>
                          {task.command}
                        </span>
                        <button
                          type="button"
                          className="bg-task-copy-btn"
                          tabIndex={isExpanded ? 0 : -1}
                          title={copiedFlag && copiedTaskId === task.taskId ? '已复制' : '复制输出内容'}
                          aria-label="复制输出内容"
                          onClick={() => void handleCopyTaskOutput(task.taskId, outText || task.command)}
                        >
                          <CopyIconMorph
                            copied={copiedFlag && copiedTaskId === task.taskId}
                            size={11.5}
                          />
                        </button>
                      </div>
                      <pre className="bg-task-output mono">
                        {outText?.trim() ? outText : '(暂无输出)'}
                      </pre>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
