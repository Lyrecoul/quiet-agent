import { memo, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  Circle,
  ListTodo,
  MinusCircle,
  XCircle,
} from 'lucide-react';
import type { TodoItemStatus, TodoListSpec } from '@quiet-agent/core';

interface TodoChecklistCardProps {
  todoList: TodoListSpec;
  turnStatus?: 'streaming' | 'completed' | 'error' | 'cancelled';
  /** True when a later turn in the same conversation has a newer To-Do list. */
  superseded?: boolean;
}

function renderStatusIcon(status: TodoItemStatus, isLiveTurn: boolean) {
  switch (status) {
    case 'done':
      return <CheckCircle2 size={14} strokeWidth={1.8} className="todo-status-ico done" />;
    case 'in_progress':
      if (!isLiveTurn) {
        return <Circle size={14} strokeWidth={1.6} className="todo-status-ico pending" />;
      }
      return (
        <span className="todo-pulse-grid" role="status" aria-label="进行中">
          <span />
          <span />
          <span />
          <span />
        </span>
      );
    case 'skipped':
      return <MinusCircle size={14} strokeWidth={1.6} className="todo-status-ico skipped" />;
    case 'failed':
      return <XCircle size={14} strokeWidth={1.8} className="todo-status-ico failed" />;
    case 'pending':
    default:
      return <Circle size={14} strokeWidth={1.6} className="todo-status-ico pending" />;
  }
}

/**
 * Inline structured To-Do checklist card rendered per turn inside ConversationStage.
 */
export const TodoChecklistCard = memo(function TodoChecklistCard({
  todoList,
  turnStatus,
  superseded = false,
}: TodoChecklistCardProps) {
  const items = todoList.items;
  const isLiveTurn = turnStatus === 'streaming';
  const doneCount = items.filter((it) => it.status === 'done').length;
  const totalCount = items.length;
  const progressPct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;
  const allDone = totalCount > 0 && doneCount === totalCount;
  const isSettled = !isLiveTurn || allDone || superseded;

  const [collapsed, setCollapsed] = useState<boolean>(() => isSettled);
  const prevSettledRef = useRef(isSettled);

  useEffect(() => {
    if (isSettled && !prevSettledRef.current) {
      setCollapsed(true);
    } else if (!isSettled && prevSettledRef.current) {
      setCollapsed(false);
    }
    prevSettledRef.current = isSettled;
  }, [isSettled]);

  if (items.length === 0) return null;

  return (
    <div
      className={`todo-card${collapsed ? ' is-collapsed' : ''}${allDone ? ' is-all-done' : ''}${superseded ? ' is-superseded' : ''}`}
    >
      <button
        type="button"
        className="todo-card-head"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((prev) => !prev)}
      >
        <div className="todo-card-title-wrap">
          <ListTodo size={13.5} strokeWidth={1.7} className="todo-card-head-ico" />
          <span className="todo-card-title truncate">{todoList.title || '任务清单'}</span>
        </div>
        <div className="todo-card-meta">
          {superseded && <span className="todo-card-superseded-tag">历史进度</span>}
          <span className="todo-card-count mono">
            {doneCount}/{totalCount}
          </span>
          <span className="todo-card-progress" aria-hidden="true">
            <span className="todo-card-progress-fill" style={{ width: `${progressPct}%` }} />
          </span>
          <ChevronDown size={13} strokeWidth={1.6} className="todo-card-chevron" />
        </div>
      </button>

      <div className="todo-card-body-shell" aria-hidden={collapsed}>
        <div className="todo-card-body-inner">
          <ul className="todo-card-list">
            {items.map((item) => {
              const visualStatus: TodoItemStatus =
                item.status === 'in_progress' && !isLiveTurn
                  ? turnStatus === 'error'
                    ? 'failed'
                    : turnStatus === 'cancelled'
                      ? 'skipped'
                      : 'pending'
                  : item.status;
              return (
                <li key={item.id} className={`todo-item is-${visualStatus}`}>
                  <span className="todo-item-ico-slot">
                    {renderStatusIcon(visualStatus, isLiveTurn)}
                  </span>
                  <span className="todo-item-title">{item.title}</span>
                  {item.note && (
                    <span className="todo-item-note truncate" title={item.note}>
                      {item.note}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>
  );
});
