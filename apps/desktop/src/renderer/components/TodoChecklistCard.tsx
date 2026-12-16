import { memo, useState } from 'react';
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
}

function renderStatusIcon(status: TodoItemStatus) {
  switch (status) {
    case 'done':
      return <CheckCircle2 size={14} strokeWidth={1.8} className="todo-status-ico done" />;
    case 'in_progress':
      return (
        <span className="todo-pulse-grid" aria-label="进行中">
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
export const TodoChecklistCard = memo(function TodoChecklistCard({ todoList }: TodoChecklistCardProps) {
  const [collapsed, setCollapsed] = useState(false);

  const items = todoList.items;
  if (items.length === 0) return null;

  const doneCount = items.filter((it) => it.status === 'done').length;
  const totalCount = items.length;
  const progressPct = Math.round((doneCount / totalCount) * 100);
  const allDone = doneCount === totalCount;

  return (
    <div className={`todo-card${collapsed ? ' is-collapsed' : ''}${allDone ? ' is-all-done' : ''}`}>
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
            {items.map((item) => (
              <li key={item.id} className={`todo-item is-${item.status}`}>
                <span className="todo-item-ico-slot">{renderStatusIcon(item.status)}</span>
                <span className="todo-item-title">{item.title}</span>
                {item.note && (
                  <span className="todo-item-note truncate" title={item.note}>
                    {item.note}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
});
