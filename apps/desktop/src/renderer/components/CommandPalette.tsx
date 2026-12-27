import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  BookOpen,
  Copy,
  Download,
  Folder,
  Globe,
  Maximize2,
  MessageSquare,
  Minimize2,
  Palette,
  PanelLeft,
  PanelRight,
  Plug,
  Plus,
  ScrollText,
  Search,
  Settings,
  Sparkles,
} from 'lucide-react';
import type { ThemeId } from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { formatModShortcut } from '../utils/platform';
import { writeTextToClipboard } from '../utils/clipboard';
import {
  downloadMarkdownFile,
  formatConversationAsMarkdown,
  loadConversationTurnsForExport,
} from '../utils/exportMarkdown';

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

import { useModalFocusTrap } from '../hooks/useModalFocusTrap';

export function CommandPalette() {
  const open = useAppStore((s) => s.commandPaletteOpen);
  if (!open) return null;
  return <CommandPaletteInner />;
}

function CommandPaletteInner() {
  const open = useAppStore((s) => s.commandPaletteOpen);
  const setOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const conversations = useAppStore((s) => s.conversations);
  const activeConvId = useAppStore((s) => s.activeConvId);
  const hasActiveTurns = useAppStore((s) =>
    s.activeConvId ? (s.turnsByConv[s.activeConvId]?.length ?? 0) > 0 : false
  );
  const runningId = useAppStore((s) => s.runningId);
  const projects = useAppStore((s) => s.projects);
  const agentMode = useAppStore((s) => s.settings.activeAgentMode);
  const artifactPaneOpen = useAppStore((s) => s.artifactPaneOpen);
  const selectConversation = useAppStore((s) => s.selectConversation);
  const selectProject = useAppStore((s) => s.selectProject);
  const startNewConversation = useAppStore((s) => s.startNewConversation);
  const generateConversationTitle = useAppStore((s) => s.generateConversationTitle);
  const openSettings = useAppStore((s) => s.openSettings);
  const setTheme = useAppStore((s) => s.setTheme);
  const setAgentMode = useAppStore((s) => s.setAgentMode);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const toggleArtifactPane = useAppStore((s) => s.toggleArtifactPane);
  const openConversationFind = useAppStore((s) => s.openConversationFind);
  const compactContext = useAppStore((s) => s.compactContext);
  const zenMode = useAppStore((s) => s.zenMode);
  const toggleZenMode = useAppStore((s) => s.toggleZenMode);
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
        meta: formatModShortcut('N'),
        onSelect: () => {
          startNewConversation();
          setOpen(false);
        },
      },
      ...(hasActiveTurns && activeConv
        ? [
            {
              id: 'act:find',
              group: '快捷操作' as const,
              label: '在当前对话中查找',
              meta: formatModShortcut('F'),
              onSelect: () => {
                setOpen(false);
                openConversationFind();
              },
            },
            {
              id: 'act:copy-md',
              group: '快捷操作' as const,
              label: '复制当前对话为 Markdown',
              meta: 'Markdown',
              onSelect: () => {
                const conv = activeConv;
                const projName = projects.find((p) => p.id === conv.projectId)?.name;
                setOpen(false);
                void (async () => {
                  try {
                    const turns = await loadConversationTurnsForExport(conv.id);
                    if (turns.length === 0) {
                      showToast('当前会话暂无可导出的消息内容');
                      return;
                    }
                    const md = formatConversationAsMarkdown({
                      title: conv.title,
                      projectName: projName,
                      turns,
                    });
                    await writeTextToClipboard(md);
                    showToast('已复制会话 Markdown');
                  } catch {
                    showToast('复制 Markdown 失败');
                  }
                })();
              },
            },
            {
              id: 'act:export-md',
              group: '快捷操作' as const,
              label: '导出当前对话为 Markdown (.md)',
              meta: '.md',
              onSelect: () => {
                const conv = activeConv;
                const projName = projects.find((p) => p.id === conv.projectId)?.name;
                setOpen(false);
                void (async () => {
                  try {
                    const turns = await loadConversationTurnsForExport(conv.id);
                    if (turns.length === 0) {
                      showToast('当前会话暂无可导出的消息内容');
                      return;
                    }
                    const md = formatConversationAsMarkdown({
                      title: conv.title,
                      projectName: projName,
                      turns,
                    });
                    const fileName = downloadMarkdownFile(conv.title, md);
                    showToast(`已导出「${fileName}」`);
                  } catch {
                    showToast('导出 Markdown 失败');
                  }
                })();
              },
            },
          ]
        : []),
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
      ...(activeConvId && !runningId
        ? [
            {
              id: 'act:compact',
              group: '快捷操作' as const,
              label: '压缩当前对话上下文',
              meta: '/compact',
              onSelect: () => {
                setOpen(false);
                showToast('正在压缩较早上下文…');
                void compactContext().then((res) => {
                  if (res.status === 'ok') {
                    showToast('已压缩较早上下文为高密度摘要');
                  } else {
                    showToast(res.message ?? '上下文已处于精简状态');
                  }
                });
              },
            },
          ]
        : []),
      {
        id: 'act:mode',
        group: '快捷操作',
        label: agentMode === 'chat' ? '切换至自主任务模式' : '切换至纯对话模式',
        meta: agentMode === 'chat' ? '任务' : '对话',
        onSelect: () => {
          setAgentMode(agentMode === 'chat' ? 'task' : 'chat');
          setOpen(false);
        },
      },
      {
        id: 'act:sidebar',
        group: '快捷操作',
        label: sidebarCollapsed ? '展开侧边栏' : '收起侧边栏',
        meta: formatModShortcut('B'),
        onSelect: () => {
          toggleSidebar();
          setOpen(false);
        },
      },
      {
        id: 'act:artifact',
        group: '快捷操作',
        label: artifactPaneOpen ? '关闭右侧产物分屏' : '打开右侧产物分屏',
        meta: formatModShortcut('\\'),
        onSelect: () => {
          toggleArtifactPane();
          setOpen(false);
        },
      },
      {
        id: 'act:zen',
        group: '快捷操作',
        label: zenMode ? '退出专注模式' : '进入专注模式',
        meta: formatModShortcut('.'),
        onSelect: () => {
          toggleZenMode();
          setOpen(false);
        },
      },
      {
        id: 'act:appearance',
        group: '快捷操作',
        label: '外观、主题与排版设置',
        meta: formatModShortcut(','),
        onSelect: () => {
          setOpen(false);
          openSettings('appearance');
        },
      },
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
    hasActiveTurns,
    runningId,
    projects,
    agentMode,
    artifactPaneOpen,
    selectConversation,
    selectProject,
    startNewConversation,
    generateConversationTitle,
    openSettings,
    setTheme,
    setAgentMode,
    setOpen,
    sidebarCollapsed,
    toggleSidebar,
    toggleArtifactPane,
    openConversationFind,
    compactContext,
    zenMode,
    toggleZenMode,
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

  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap(open, dialogRef);

  const safeSelectedIdx = entries.length > 0 ? Math.min(selectedIdx, entries.length - 1) : 0;

  return (
    <div
      className={`modal-backdrop${open ? ' open' : ''}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div
        ref={dialogRef}
        className="cmd-palette"
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          const isIme = e.nativeEvent.isComposing || e.keyCode === 229;
          if (isIme) return;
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
          } else if (e.key === 'Enter' && entries[safeSelectedIdx]) {
            e.preventDefault();
            entries[safeSelectedIdx]!.onSelect();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            setOpen(false);
          }
        }}
      >
        <div className="cmd-input-row">
          <Search size={15} strokeWidth={1.6} style={{ color: 'var(--text-muted)' }} />
          <input
            ref={inputRef}
            className="cmd-input"
            type="text"
            role="combobox"
            aria-expanded={open}
            aria-controls="cmd-palette-listbox"
            aria-activedescendant={entries[safeSelectedIdx] ? `cmd-opt-${safeSelectedIdx}` : undefined}
            value={query}
            placeholder="搜索会话、项目工作区、主题或设置…"
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIdx(0);
            }}
          />
          <span className="ctx-kbd">Esc</span>
        </div>

        <div
          ref={listRef}
          id="cmd-palette-listbox"
          role="listbox"
          aria-label="命令选项"
          className={`cmd-list${isKeyboardNav ? ' kb-nav' : ''}`}
        >
          {entries.length === 0 ? (
            <div style={{ padding: '18px 12px', textAlign: 'center', fontSize: 13, color: 'var(--text-muted)' }}>
              没有找到匹配项
            </div>
          ) : (
            entries.map((entry, idx) => (
              <Fragment key={entry.id}>
                {(idx === 0 || entries[idx - 1]!.group !== entry.group) && (
                  <div className="cmd-group-label">{entry.group}</div>
                )}
                <button
                  id={`cmd-opt-${idx}`}
                  role="option"
                  aria-selected={idx === safeSelectedIdx}
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  type="button"
                  className={`cmd-item${idx === safeSelectedIdx ? ' selected' : ''}`}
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
                    {entry.group === '会话' && <MessageSquare size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                    {(entry.group === '已归档会话' || entry.id === 'act:archived') && <Archive size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                    {entry.group === '项目工作区' && <Folder size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                    {entry.id === 'act:new' && <Plus size={14} strokeWidth={1.6} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                    {entry.id === 'act:find' && <Search size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                    {entry.id === 'act:copy-md' && <Copy size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                    {entry.id === 'act:export-md' && <Download size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                    {entry.id === 'act:compact' && <Minimize2 size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                    {entry.id === 'act:mode' && <Sparkles size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                    {entry.id === 'act:sidebar' && <PanelLeft size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                    {entry.id === 'act:artifact' && <PanelRight size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                    {entry.id === 'act:unarchive-current' && <ArchiveRestore size={14} strokeWidth={1.6} style={{ color: 'var(--accent)', flexShrink: 0 }} />}
                    {entry.id === 'act:generate-title' && <Sparkles size={14} strokeWidth={1.6} style={{ color: 'var(--accent)', flexShrink: 0 }} />}
                    {entry.id === 'act:zen' && (zenMode
                      ? <Minimize2 size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                      : <Maximize2 size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />)}
                    {(entry.id === 'act:appearance' || entry.id === 'act:providers') && <Settings size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                    {entry.id === 'act:search' && <Globe size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                    {entry.id === 'act:prompts' && <ScrollText size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                    {entry.id === 'act:skills' && <BookOpen size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                    {entry.id === 'act:mcp' && <Plug size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                    {entry.id.startsWith('theme:') && <Palette size={14} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                    <span className="truncate">{entry.label}</span>
                  </span>
                  {entry.meta && (
                    <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)', flexShrink: 0 }}>
                      {entry.meta}
                    </span>
                  )}
                </button>
              </Fragment>
            ))
          )}
        </div>

        <div className="cmd-footer" aria-hidden="true">
          <span>↑↓ 选择</span>
          <span aria-hidden="true">·</span>
          <span>Enter 执行</span>
          <span aria-hidden="true">·</span>
          <span>Esc 关闭</span>
        </div>
      </div>
    </div>
  );
}
