import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Archive, ArchiveRestore, Folder, MessageSquare, Palette, Plus, Search, Settings, Sparkles } from 'lucide-react';
import type { ThemeId } from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';

interface CommandEntry {
  id: string;
  group: '会话' | '已归档会话' | '项目工作区' | '快捷操作';
  label: string;
  meta?: string;
  onSelect: () => void;
}

const THEME_NAMES: Record<ThemeId, string> = {
  default: '默认·雾蓝',
  warm: '暖米',
  xuan: '宣纸',
  bamboo: '竹青',
  mist: '雾灰',
  ink: '墨石暗夜',
};

export function CommandPalette() {
  const open = useAppStore((s) => s.commandPaletteOpen);
  const setOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const conversations = useAppStore((s) => s.conversations);
  const activeConvId = useAppStore((s) => s.activeConvId);
  const projects = useAppStore((s) => s.projects);
  const selectConversation = useAppStore((s) => s.selectConversation);
  const selectProject = useAppStore((s) => s.selectProject);
  const startNewConversation = useAppStore((s) => s.startNewConversation);
  const generateConversationTitle = useAppStore((s) => s.generateConversationTitle);
  const openSettings = useAppStore((s) => s.openSettings);
  const setTheme = useAppStore((s) => s.setTheme);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const setSidebarFilter = useAppStore((s) => s.setSidebarFilter);
  const unarchiveConversation = useAppStore((s) => s.unarchiveConversation);
  const showToast = useAppStore((s) => s.showToast);

  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [isKeyboardNav, setIsKeyboardNav] = useState(false);
  const [kbScrollTick, setKbScrollTick] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const pendingKeyboardScrollRef = useRef(false);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedIdx(0);
      setIsKeyboardNav(false);
      pendingKeyboardScrollRef.current = false;
      lastPointerPosRef.current = null;
      if (listRef.current) {
        listRef.current.scrollTop = 0;
      }
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  const entries = useMemo<CommandEntry[]>(() => {
    if (!open) return [];
    const q = query.trim().toLowerCase();
    const activeConv = activeConvId ? conversations.find((c) => c.id === activeConvId) ?? null : null;

    const activeConvEntries: CommandEntry[] = conversations
      .filter((c) => !c.archived)
      .map((c) => ({
        id: `conv:${c.id}`,
        group: '会话' as const,
        label: c.title,
        meta: projects.find((p) => p.id === c.projectId)?.shortName,
        onSelect: () => {
          selectConversation(c.id);
          setOpen(false);
        },
      }));

    const archivedConvEntries: CommandEntry[] = conversations
      .filter((c) => c.archived)
      .map((c) => {
        const shortName = projects.find((p) => p.id === c.projectId)?.shortName;
        return {
          id: `conv:${c.id}`,
          group: '已归档会话' as const,
          label: c.title,
          meta: shortName ? `已归档 · ${shortName}` : '已归档',
          onSelect: () => {
            selectConversation(c.id);
            setOpen(false);
          },
        };
      });

    const projectEntries: CommandEntry[] = projects.map((p) => ({
      id: `proj:${p.id}`,
      group: '项目工作区' as const,
      label: p.name,
      meta: p.gitBranch ?? '工作区',
      onSelect: () => {
        selectProject(p.id);
        setOpen(false);
      },
    }));

    const actionEntries: CommandEntry[] = [
      {
        id: 'act:new',
        group: '快捷操作',
        label: '新建空白对话',
        meta: '新对话',
        onSelect: () => {
          startNewConversation();
          setOpen(false);
        },
      },
      ...(archivedConvEntries.length > 0
        ? [
            {
              id: 'act:archived',
              group: '快捷操作' as const,
              label: '查看已归档会话',
              meta: `${archivedConvEntries.length} 个`,
              onSelect: () => {
                if (sidebarCollapsed) toggleSidebar();
                setSidebarFilter('archived');
                setOpen(false);
              },
            },
          ]
        : []),
      ...(activeConv?.archived
        ? [
            {
              id: 'act:unarchive-current',
              group: '快捷操作' as const,
              label: '取消归档当前会话',
              meta: '恢复',
              onSelect: () => {
                unarchiveConversation(activeConv.id);
                showToast(`已取消归档「${activeConv.title}」`);
                setOpen(false);
              },
            },
          ]
        : []),
      ...(activeConvId
        ? [
            {
              id: 'act:generate-title',
              group: '快捷操作' as const,
              label: 'AI 生成当前对话标题',
              meta: '标题',
              onSelect: () => {
                setOpen(false);
                void generateConversationTitle(activeConvId, { force: true });
              },
            },
          ]
        : []),
      {
        id: 'act:providers',
        group: '快捷操作',
        label: '配置模型提供方与 API Key',
        meta: 'BYOK',
        onSelect: () => {
          setOpen(false);
          openSettings('providers');
        },
      },
      {
        id: 'act:search',
        group: '快捷操作',
        label: '配置联网搜索 API（Tavily / Exa / 博查 / SearXNG…）',
        meta: '搜索',
        onSelect: () => {
          setOpen(false);
          openSettings('search');
        },
      },
      {
        id: 'act:prompts',
        group: '快捷操作',
        label: '管理系统提示词（Agent / 标题生成 / 上下文压缩 / 决策模型）',
        meta: '提示词',
        onSelect: () => {
          setOpen(false);
          openSettings('prompts');
        },
      },
      {
        id: 'act:skills',
        group: '快捷操作',
        label: '管理 Agent Skills（安装、更新、编辑与调用技能）',
        meta: 'Skills',
        onSelect: () => {
          setOpen(false);
          openSettings('skills');
        },
      },
      {
        id: 'act:mcp',
        group: '快捷操作',
        label: '配置 MCP 服务器（stdio / Streamable HTTP / SSE 工具接入）',
        meta: 'MCP',
        onSelect: () => {
          setOpen(false);
          openSettings('mcp');
        },
      },
      ...(Object.keys(THEME_NAMES) as ThemeId[]).map((tid) => ({
        id: `theme:${tid}`,
        group: '快捷操作' as const,
        label: `切换主题：${THEME_NAMES[tid]}`,
        meta: tid,
        onSelect: () => {
          setTheme(tid);
          setOpen(false);
        },
      })),
    ];

    if (!q) {
      return [...activeConvEntries, ...projectEntries, ...actionEntries, ...archivedConvEntries];
    }
    const list = [...activeConvEntries, ...archivedConvEntries, ...projectEntries, ...actionEntries];
    return list.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        (item.meta && item.meta.toLowerCase().includes(q)) ||
        item.group.includes(q)
    );
  }, [
    open,
    query,
    conversations,
    activeConvId,
    projects,
    selectConversation,
    selectProject,
    startNewConversation,
    generateConversationTitle,
    openSettings,
    setTheme,
    setOpen,
    sidebarCollapsed,
    toggleSidebar,
    setSidebarFilter,
    unarchiveConversation,
    showToast,
  ]);

  useEffect(() => {
    setSelectedIdx(0);
    pendingKeyboardScrollRef.current = false;
    if (listRef.current) {
      listRef.current.scrollTop = 0;
    }
  }, [query]);

  useEffect(() => {
    if (entries.length === 0) return;
    setSelectedIdx((i) => Math.min(i, entries.length - 1));
  }, [entries.length]);

  itemRefs.current.length = entries.length;

  useLayoutEffect(() => {
    if (!open || !pendingKeyboardScrollRef.current) return;
    pendingKeyboardScrollRef.current = false;
    const list = listRef.current;
    const item = itemRefs.current[selectedIdx];
    if (!list || !item) return;

    const pad = 8; // matches .cmd-list padding
    const itemTop = item.offsetTop;
    const itemBottom = itemTop + item.offsetHeight;
    const viewTop = list.scrollTop;
    const viewBottom = viewTop + list.clientHeight;

    if (selectedIdx === 0) {
      list.scrollTop = 0;
    } else if (itemTop - pad < viewTop) {
      list.scrollTop = Math.max(0, itemTop - pad);
    } else if (itemBottom + pad > viewBottom) {
      list.scrollTop = itemBottom + pad - list.clientHeight;
    }
  }, [open, selectedIdx, kbScrollTick, entries.length]);

  const moveSelectionByKeyboard = (updater: (cur: number) => number) => {
    if (entries.length === 0) return;
    pendingKeyboardScrollRef.current = true;
    setIsKeyboardNav(true);
    setKbScrollTick((t) => t + 1);
    setSelectedIdx((cur) => {
      const next = Math.max(0, Math.min(entries.length - 1, updater(cur)));
      return next;
    });
  };

  return (
    <div
      className={`modal-backdrop${open ? ' open' : ''}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div className="cmd-palette" onClick={(e) => e.stopPropagation()}>
        <div className="cmd-input-row">
          <Search size={15} strokeWidth={1.6} style={{ color: 'var(--text-muted)' }} />
          <input
            ref={inputRef}
            className="cmd-input"
            type="text"
            value={query}
            placeholder="搜索会话、项目工作区、主题或设置…"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                moveSelectionByKeyboard((i) => i + 1);
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                moveSelectionByKeyboard((i) => i - 1);
              } else if (e.key === 'PageDown') {
                e.preventDefault();
                moveSelectionByKeyboard((i) => i + 8);
              } else if (e.key === 'PageUp') {
                e.preventDefault();
                moveSelectionByKeyboard((i) => i - 8);
              } else if (e.key === 'Enter' && entries[selectedIdx]) {
                e.preventDefault();
                entries[selectedIdx]!.onSelect();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setOpen(false);
              }
            }}
          />
          <span className="ctx-kbd">Esc</span>
        </div>

        <div ref={listRef} className={`cmd-list${isKeyboardNav ? ' kb-nav' : ''}`}>
          {entries.length === 0 ? (
            <div style={{ padding: '18px 12px', textAlign: 'center', fontSize: 13, color: 'var(--text-muted)' }}>
              没有找到匹配项
            </div>
          ) : (
            entries.map((entry, idx) => (
              <button
                key={entry.id}
                ref={(el) => {
                  itemRefs.current[idx] = el;
                }}
                type="button"
                className={`cmd-item${idx === selectedIdx ? ' selected' : ''}`}
                onMouseMove={(e) => {
                  const prev = lastPointerPosRef.current;
                  if (prev && prev.x === e.clientX && prev.y === e.clientY) return;
                  lastPointerPosRef.current = { x: e.clientX, y: e.clientY };
                  if (isKeyboardNav) setIsKeyboardNav(false);
                  if (selectedIdx !== idx) {
                    pendingKeyboardScrollRef.current = false;
                    setSelectedIdx(idx);
                  }
                }}
                onClick={entry.onSelect}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                  {entry.group === '会话' && <MessageSquare size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)' }} />}
                  {(entry.group === '已归档会话' || entry.id === 'act:archived') && <Archive size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)' }} />}
                  {entry.group === '项目工作区' && <Folder size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)' }} />}
                  {entry.id === 'act:new' && <Plus size={14} strokeWidth={1.6} style={{ color: 'var(--text-muted)' }} />}
                  {entry.id === 'act:unarchive-current' && <ArchiveRestore size={14} strokeWidth={1.6} style={{ color: 'var(--accent)' }} />}
                  {entry.id === 'act:generate-title' && <Sparkles size={14} strokeWidth={1.6} style={{ color: 'var(--accent)' }} />}
                  {entry.id === 'act:providers' && <Settings size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)' }} />}
                  {entry.id.startsWith('theme:') && <Palette size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)' }} />}
                  <span className="truncate">{entry.label}</span>
                </span>
                {entry.meta && (
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)', flexShrink: 0 }}>
                    {entry.meta}
                  </span>
                )}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
