import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  ArchiveRestore,
  Check,
  ChevronDown,
  Clock,
  Folder,
  FolderOpen,
  FolderPlus,
  ListChecks,
  ListFilter,
  Minus,
  MoreVertical,
  PanelLeft,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings,
  StopCircle,
  Trash2,
  X,
} from 'lucide-react';
import type { ConversationTitleSource } from '@quiet-agent/core';
import { useAppStore, type SidebarFilter } from '../store/useAppStore';
import { useSmoothWheelScroll } from '../hooks/useQuietScroll';
import { AnimatedFolderIcon, BrandStarIcon } from './icons/BrandAndProviderIcons';
import { formatConvTimeZh } from '../utils/time';
import { formatModShortcut } from '../utils/platform';

interface HoverCardState {
  convId: string;
  title: string;
  titleSource?: ConversationTitleSource;
  projectName: string;
  updatedAt: string;
  pinned: boolean;
  archived: boolean;
  working: boolean;
  awaitingApproval: boolean;
  top: number;
  left: number;
}

const FILTER_LABELS: Record<SidebarFilter, string> = {
  all: '全部会话',
  pinned: '仅置顶',
  working: '进行中',
  archived: '已归档',
};

export function Sidebar() {
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const projects = useAppStore((s) => s.projects);
  const conversations = useAppStore((s) => s.conversations);
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const activeConvId = useAppStore((s) => s.activeConvId);
  const runningConvId = useAppStore((s) => s.runningConvId);
  const pendingApprovalConvId = useAppStore((s) => s.pendingApprovalConvId);
  const pendingQuestionConvId = useAppStore((s) => s.pendingQuestionConvId);
  const generatingTitleConvIds = useAppStore((s) => s.generatingTitleConvIds);
  const collapsedProjects = useAppStore((s) => s.collapsedProjects);
  const sidebarRenameTarget = useAppStore((s) => s.sidebarRenameTarget);

  const toggleProjectCollapse = useAppStore((s) => s.toggleProjectCollapse);
  const selectConversation = useAppStore((s) => s.selectConversation);
  const startNewConversation = useAppStore((s) => s.startNewConversation);
  const startNewConversationInProject = useAppStore((s) => s.startNewConversationInProject);
  const createProject = useAppStore((s) => s.createProject);
  const updateProject = useAppStore((s) => s.updateProject);
  const renameConversation = useAppStore((s) => s.renameConversation);
  const togglePinConversation = useAppStore((s) => s.togglePinConversation);
  const unarchiveConversation = useAppStore((s) => s.unarchiveConversation);
  const unarchiveConversations = useAppStore((s) => s.unarchiveConversations);
  const deleteConversations = useAppStore((s) => s.deleteConversations);
  const stopGeneration = useAppStore((s) => s.stopGeneration);
  const openSettings = useAppStore((s) => s.openSettings);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const openContextMenu = useAppStore((s) => s.openContextMenu);
  const setSidebarRenameTarget = useAppStore((s) => s.setSidebarRenameTarget);
  const showToast = useAppStore((s) => s.showToast);

  const filterMode = useAppStore((s) => s.sidebarFilter);
  const setFilterMode = useAppStore((s) => s.setSidebarFilter);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [newFolderPath, setNewFolderPath] = useState<string | undefined>(undefined);
  const [renameDraft, setRenameDraft] = useState('');
  const [hoverCard, setHoverCard] = useState<HoverCardState | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedConvIds, setSelectedConvIds] = useState<string[]>([]);
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const lastSelectedIdRef = useRef<string | null>(null);

  const projectListRef = useRef<HTMLDivElement | null>(null);
  const newFolderInputRef = useRef<HTMLInputElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useSmoothWheelScroll(projectListRef, {
    isSidebarFade: true,
    rebindKey: `${projects.length}-${conversations.length}-${filterMode}`,
  });

  useEffect(() => {
    if (!creatingFolder) return;
    const raf = requestAnimationFrame(() => newFolderInputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [creatingFolder]);

  useEffect(() => {
    if (!sidebarRenameTarget) return;
    setRenameDraft(sidebarRenameTarget.initialValue);
    const raf = requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
    return () => cancelAnimationFrame(raf);
  }, [sidebarRenameTarget]);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    };
  }, []);

  // Sync the sliding vertical highlight pill (`.conv-active-pill`) inside each workspace group
  useLayoutEffect(() => {
    const list = projectListRef.current;
    if (!list) return;
    const groups = list.querySelectorAll<HTMLElement>('.project-group');
    groups.forEach((group) => {
      const inner = group.querySelector<HTMLElement>('.project-items-inner');
      const pill = inner?.querySelector<HTMLElement>('.conv-active-pill');
      const activeItem = inner?.querySelector<HTMLElement>('.conv-item.active');
      if (!pill) return;
      if (activeItem && !sidebarCollapsed) {
        pill.style.transform = `translate3d(0, ${activeItem.offsetTop}px, 0)`;
        pill.style.height = `${activeItem.offsetHeight}px`;
        pill.classList.add('visible');
      } else {
        pill.classList.remove('visible');
      }
    });
  }, [activeConvId, activeProjectId, conversations, collapsedProjects, sidebarCollapsed, filterMode]);

  const clearHoverCard = () => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setHoverCard(null);
  };

  const scheduleHoverCard = (
    el: HTMLElement,
    info: Omit<HoverCardState, 'top' | 'left'>
  ) => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = null;
      if (!el.isConnected) return;
      const rect = el.getBoundingClientRect();
      const top = Math.min(Math.max(12, rect.top - 10), window.innerHeight - 132);
      setHoverCard({
        ...info,
        top,
        left: rect.right + 12,
      });
    }, 420);
  };

  const handlePickLocalDirForNewFolder = async () => {
    if (!window.quietAgent?.pickLocalDirectory) return;
    const dir = await window.quietAgent.pickLocalDirectory();
    if (!dir) return;
    setNewFolderPath(dir);
    if (!newFolderName.trim()) {
      const seg = dir.split(/[\\/]/).filter(Boolean).pop() ?? '本地工作区';
      setNewFolderName(seg);
    }
    requestAnimationFrame(() => newFolderInputRef.current?.focus());
  };

  const submitNewFolder = () => {
    const clean = newFolderName.trim();
    if (!clean) return;
    createProject(clean, newFolderPath);
    setCreatingFolder(false);
    setNewFolderName('');
    setNewFolderPath(undefined);
  };

  const commitInlineRename = () => {
    if (!sidebarRenameTarget) return;
    const trimmed = renameDraft.trim();
    if (trimmed) {
      if (sidebarRenameTarget.kind === 'project') {
        updateProject(sidebarRenameTarget.id, { name: trimmed });
      } else {
        renameConversation(sidebarRenameTarget.id, trimmed);
      }
    }
    setSidebarRenameTarget(null);
  };

  const cycleFilter = () => {
    setFilterMode(
      filterMode === 'all'
        ? 'pinned'
        : filterMode === 'pinned'
          ? 'working'
          : filterMode === 'working'
            ? 'archived'
            : 'all'
    );
  };

  const archivedCount = useMemo(
    () => conversations.filter((c) => c.archived).length,
    [conversations]
  );

  const groupedVisibleConversations = useMemo(() => {
    return projects.map((proj) => {
      const projConvs =
        filterMode === 'archived'
          ? conversations
              .filter((c) => c.projectId === proj.id && c.archived)
              .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
          : conversations
              .filter((c) => c.projectId === proj.id && !c.archived)
              .filter((c) => {
                if (filterMode === 'pinned') return c.pinned;
                if (filterMode === 'working') return c.id === runningConvId;
                return true;
              })
              .sort((a, b) => {
                const pinDiff = Number(b.pinned) - Number(a.pinned);
                if (pinDiff !== 0) return pinDiff;
                return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
              });
      return { proj, projConvs };
    });
  }, [projects, conversations, filterMode, runningConvId]);

  // Ordered visible conversation IDs across expanded folders (for Shift+Click range selection & Select All)
  const visibleOrderedConvIds = useMemo(() => {
    const ids: string[] = [];
    for (const { projConvs } of groupedVisibleConversations) {
      for (const c of projConvs) ids.push(c.id);
    }
    return ids;
  }, [groupedVisibleConversations]);

  const selectedSet = useMemo(() => new Set(selectedConvIds), [selectedConvIds]);

  const exitSelectMode = useCallback(() => {
    setSelectMode(false);
    setSelectedConvIds([]);
    setConfirmBatchDelete(false);
    lastSelectedIdRef.current = null;
  }, []);

  const toggleSelectMode = () => {
    clearHoverCard();
    if (selectMode) {
      exitSelectMode();
    } else {
      setCreatingFolder(false);
      setSidebarRenameTarget(null);
      setSelectMode(true);
      setSelectedConvIds([]);
      setConfirmBatchDelete(false);
      lastSelectedIdRef.current = null;
    }
  };

  const toggleConvSelection = (convId: string, shiftKey = false) => {
    setConfirmBatchDelete(false);
    if (shiftKey && lastSelectedIdRef.current) {
      const a = visibleOrderedConvIds.indexOf(lastSelectedIdRef.current);
      const b = visibleOrderedConvIds.indexOf(convId);
      if (a !== -1 && b !== -1) {
        const [start, end] = a < b ? [a, b] : [b, a];
        const rangeIds = visibleOrderedConvIds.slice(start, end + 1);
        setSelectedConvIds((prev) => Array.from(new Set([...prev, ...rangeIds])));
        lastSelectedIdRef.current = convId;
        return;
      }
    }
    setSelectedConvIds((prev) =>
      prev.includes(convId) ? prev.filter((id) => id !== convId) : [...prev, convId]
    );
    lastSelectedIdRef.current = convId;
  };

  const toggleProjectGroupSelection = (groupConvIds: string[]) => {
    if (groupConvIds.length === 0) return;
    setConfirmBatchDelete(false);
    setSelectedConvIds((prev) => {
      const prevSet = new Set(prev);
      const allSelected = groupConvIds.every((id) => prevSet.has(id));
      if (allSelected) {
        const removeSet = new Set(groupConvIds);
        return prev.filter((id) => !removeSet.has(id));
      }
      return Array.from(new Set([...prev, ...groupConvIds]));
    });
  };

  const handleBatchDeleteConfirm = () => {
    if (selectedConvIds.length === 0) return;
    deleteConversations(selectedConvIds);
    exitSelectMode();
  };

  // Drop IDs that are no longer visible in the active filter, and clear selection when switching filters
  useEffect(() => {
    if (!selectMode) return;
    const valid = new Set(visibleOrderedConvIds);
    setSelectedConvIds((prev) => {
      const filtered = prev.filter((id) => valid.has(id));
      return filtered.length === prev.length ? prev : filtered;
    });
  }, [visibleOrderedConvIds, selectMode]);

  useEffect(() => {
    setSelectedConvIds([]);
    setConfirmBatchDelete(false);
    lastSelectedIdRef.current = null;
  }, [filterMode]);

  useEffect(() => {
    if (sidebarCollapsed && selectMode) {
      exitSelectMode();
    }
  }, [sidebarCollapsed, selectMode, exitSelectMode]);

  useEffect(() => {
    if (!selectMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        exitSelectMode();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectMode, exitSelectMode]);

  const formatExactTime = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const today = new Date();
    const isToday =
      d.getFullYear() === today.getFullYear() &&
      d.getMonth() === today.getMonth() &&
      d.getDate() === today.getDate();
    if (isToday) {
      return `更新于 ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    }
    return `更新于 ${d.getMonth() + 1}月${d.getDate()}日 ${d.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    })}`;
  };

  return (
    <aside
      className={`sidebar${sidebarCollapsed ? ' collapsed' : ''}${selectMode ? ' multi-select-mode' : ''}`}
      id="sidebar"
    >
      <div className="sidebar-header">
        <div className="brand-mark">
          <div
            className="brand-logo"
            title="Quiet Agent（收起时点击可展开侧边栏）"
            onClick={() => {
              if (sidebarCollapsed) toggleSidebar();
            }}
          >
            <BrandStarIcon />
          </div>
          <span className="brand-text">
            Quiet<em>Agent</em>
          </span>
        </div>
        <div className="sidebar-header-actions">
          <button
            type="button"
            className="icon-btn"
            title={`全局搜索 (${formatModShortcut('K')})`}
            onClick={() => setCommandPaletteOpen(true)}
          >
            <Search size={15} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title="收起为图标轨"
            onClick={toggleSidebar}
          >
            <PanelLeft size={15} strokeWidth={1.5} />
          </button>
        </div>
      </div>

      <button
        type="button"
        className="new-chat-btn"
        onClick={startNewConversation}
        title="新建对话"
      >
        <Plus size={15} strokeWidth={1.7} />
        <span className="nav-label">新对话</span>
      </button>

      {sidebarCollapsed && (
        <button
          type="button"
          className="nav-item rail-only-item"
          onClick={() => setCommandPaletteOpen(true)}
          title={`全局搜索 (${formatModShortcut('K')})`}
        >
          <Search size={16} strokeWidth={1.5} />
        </button>
      )}

      <div className="section-heading">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          项目工作区
          {filterMode !== 'all' && (
            <button
              type="button"
              className="ws-filter-badge"
              title="点击清除筛选"
              onClick={() => setFilterMode('all')}
            >
              {FILTER_LABELS[filterMode]}
              <X size={10} strokeWidth={2} />
            </button>
          )}
        </span>
        <div className="section-heading-actions">
          <button
            type="button"
            className={`icon-btn${selectMode ? ' active-tint' : ''}`}
            style={{ width: 22, height: 22 }}
            title={
              selectMode
                ? '退出多选模式 (Esc)'
                : `多选会话（支持批量删除 · 也可用 ${formatModShortcut('点击')}）`
            }
            onClick={toggleSelectMode}
          >
            <ListChecks size={13.5} strokeWidth={1.6} />
          </button>
          <button
            type="button"
            className={`icon-btn${filterMode !== 'all' ? ' active-tint' : ''}`}
            style={{ width: 22, height: 22 }}
            title={`筛选会话（当前：${FILTER_LABELS[filterMode]}）`}
            onClick={cycleFilter}
          >
            <ListFilter size={13} strokeWidth={1.6} />
          </button>
          <button
            type="button"
            className={`icon-btn${creatingFolder ? ' active-tint' : ''}`}
            style={{ width: 22, height: 22 }}
            title="新建文件夹 / 工作区"
            onClick={() => {
              if (selectMode) exitSelectMode();
              setCreatingFolder((v) => !v);
              setNewFolderName('');
              setNewFolderPath(undefined);
            }}
          >
            <FolderPlus size={13.5} strokeWidth={1.6} />
          </button>
        </div>
      </div>

      {creatingFolder && !sidebarCollapsed && (
        <div className="ws-create-box" onClick={(e) => e.stopPropagation()}>
          <div className="ws-create-row">
            <input
              ref={newFolderInputRef}
              type="text"
              className="ws-create-input"
              placeholder="输入文件夹名称…"
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  submitNewFolder();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setCreatingFolder(false);
                }
              }}
            />
            {window.quietAgent?.pickLocalDirectory && (
              <button
                type="button"
                className={`ws-create-btn${newFolderPath ? ' active' : ''}`}
                title={newFolderPath ? `已绑定目录：${newFolderPath}` : '可选：绑定本地代码目录'}
                onClick={() => void handlePickLocalDirForNewFolder()}
              >
                <FolderOpen size={13} strokeWidth={1.6} />
              </button>
            )}
            <button
              type="button"
              className="ws-create-btn confirm"
              title="创建文件夹 (Enter)"
              disabled={!newFolderName.trim()}
              onClick={submitNewFolder}
            >
              <Check size={13} strokeWidth={2} />
            </button>
          </div>
          {newFolderPath && (
            <div className="ws-create-path truncate mono" title={newFolderPath}>
              {newFolderPath}
            </div>
          )}
        </div>
      )}

      <div
        className="project-list"
        ref={projectListRef}
        onScroll={clearHoverCard}
      >
        {groupedVisibleConversations.map(({ proj, projConvs }) => {
          if (filterMode !== 'all' && projConvs.length === 0) return null;

          const isCollapsed = Boolean(collapsedProjects[proj.id]);
          const hasActive = projConvs.some((c) => c.id === activeConvId);
          const isRenamingProject =
            sidebarRenameTarget?.kind === 'project' && sidebarRenameTarget.id === proj.id;

          return (
            <div
              key={proj.id}
              className={`project-group${isCollapsed ? ' collapsed' : ''}${hasActive ? ' has-active' : ''}`}
              data-project={proj.id}
            >
              <div
                className="project-header"
                onClick={() => {
                  if (!isRenamingProject) toggleProjectCollapse(proj.id);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  clearHoverCard();
                  openContextMenu(e.clientX, e.clientY, null, proj.name, proj.id);
                }}
                title={proj.rootPath ? `${proj.name} · ${proj.rootPath}` : `展开/折叠「${proj.name}」`}
              >
                <div className="project-header-left">
                  <AnimatedFolderIcon />
                  {isRenamingProject ? (
                    <input
                      ref={renameInputRef}
                      type="text"
                      className="ws-inline-rename"
                      value={renameDraft}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onBlur={commitInlineRename}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitInlineRename();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setSidebarRenameTarget(null);
                        }
                      }}
                    />
                  ) : (
                    <span className="truncate">{proj.name}</span>
                  )}
                </div>
                {!isRenamingProject && (
                  <div className="project-header-right">
                    {selectMode ? (
                      projConvs.length > 0 && (() => {
                        const groupIds = projConvs.map((c) => c.id);
                        const selectedInGroup = groupIds.filter((id) => selectedSet.has(id)).length;
                        const allInGroup = selectedInGroup === groupIds.length;
                        const partialInGroup = selectedInGroup > 0 && !allInGroup;
                        return (
                          <button
                            type="button"
                            className={`ws-group-select-btn${allInGroup || partialInGroup ? ' active' : ''}`}
                            title={allInGroup ? `取消全选「${proj.name}」` : `全选「${proj.name}」中的会话`}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleProjectGroupSelection(groupIds);
                            }}
                          >
                            <span
                              className={`conv-select-box${allInGroup ? ' checked' : partialInGroup ? ' partial' : ''}`}
                              aria-hidden="true"
                            >
                              {allInGroup ? (
                                <Check size={10} strokeWidth={2.8} />
                              ) : partialInGroup ? (
                                <Minus size={10} strokeWidth={2.8} />
                              ) : null}
                            </span>
                          </button>
                        );
                      })()
                    ) : (
                      <>
                        <div className="project-hover-actions" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            className="ws-row-action"
                            title="文件夹选项"
                            onClick={(e) => {
                              e.stopPropagation();
                              clearHoverCard();
                              const rect = e.currentTarget.getBoundingClientRect();
                              openContextMenu(rect.left, rect.bottom + 4, null, proj.name, proj.id);
                            }}
                          >
                            <MoreVertical size={13} strokeWidth={1.6} />
                          </button>
                          <button
                            type="button"
                            className="ws-row-action"
                            title={`在「${proj.name}」中新建对话`}
                            onClick={(e) => {
                              e.stopPropagation();
                              startNewConversationInProject(proj.id);
                            }}
                          >
                            <Plus size={13.5} strokeWidth={1.7} />
                          </button>
                        </div>
                        <span className="project-rest-meta">
                          <span className="project-active-dot" aria-hidden="true" />
                          <ChevronDown className="project-chevron" size={12} strokeWidth={1.8} />
                        </span>
                      </>
                    )}
                  </div>
                )}
              </div>

              <div className="project-items-shell">
                <div className="project-items-inner">
                  {projConvs.length > 0 ? (
                    <>
                      <div className="conv-active-pill" aria-hidden="true" />
                      {projConvs.map((conv) => {
                        const isRunning = runningConvId === conv.id;
                        const isAwaitingApproval =
                          pendingApprovalConvId === conv.id || pendingQuestionConvId === conv.id;
                        const isGeneratingTitle = Boolean(generatingTitleConvIds[conv.id]);
                        const isSelected = selectMode && selectedSet.has(conv.id);
                        const isRenamingConv =
                          sidebarRenameTarget?.kind === 'conv' && sidebarRenameTarget.id === conv.id;
                        return (
                          <div
                            key={conv.id}
                            className={`conv-item${conv.id === activeConvId ? ' active' : ''}${
                              isSelected ? ' is-selected' : ''
                            }${isRunning ? ' is-working' : ''}${
                              isAwaitingApproval ? ' is-awaiting-approval' : ''
                            }${conv.pinned ? ' is-pinned' : ''}${
                              conv.archived ? ' is-archived' : ''
                            }`}
                            data-conv={conv.id}
                            onClick={(e) => {
                              if (isRenamingConv) return;
                              if (selectMode) {
                                e.preventDefault();
                                toggleConvSelection(conv.id, e.shiftKey);
                                return;
                              }
                              if (e.ctrlKey || e.metaKey) {
                                e.preventDefault();
                                clearHoverCard();
                                setCreatingFolder(false);
                                setSidebarRenameTarget(null);
                                setSelectMode(true);
                                setSelectedConvIds([conv.id]);
                                setConfirmBatchDelete(false);
                                lastSelectedIdRef.current = conv.id;
                                return;
                              }
                              clearHoverCard();
                              selectConversation(conv.id);
                            }}
                            onMouseEnter={(e) => {
                              if (!sidebarCollapsed && !isRenamingConv && !selectMode) {
                                scheduleHoverCard(e.currentTarget, {
                                  convId: conv.id,
                                  title: conv.title,
                                  titleSource: conv.titleSource,
                                  projectName: proj.name,
                                  updatedAt: conv.updatedAt,
                                  pinned: conv.pinned,
                                  archived: conv.archived,
                                  working: isRunning,
                                  awaitingApproval: isAwaitingApproval,
                                });
                              }
                            }}
                            onMouseLeave={clearHoverCard}
                            onContextMenu={(e) => {
                              if (selectMode) {
                                e.preventDefault();
                                return;
                              }
                              e.preventDefault();
                              e.stopPropagation();
                              clearHoverCard();
                              openContextMenu(e.clientX, e.clientY, conv.id, conv.title, proj.id);
                            }}
                          >
                            {isRenamingConv ? (
                              <input
                                ref={renameInputRef}
                                type="text"
                                className="ws-inline-rename"
                                value={renameDraft}
                                onClick={(e) => e.stopPropagation()}
                                onChange={(e) => setRenameDraft(e.target.value)}
                                onBlur={commitInlineRename}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    commitInlineRename();
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault();
                                    setSidebarRenameTarget(null);
                                  }
                                }}
                              />
                            ) : (
                              <>
                                <span
                                  className={`conv-select-slot${selectMode ? ' visible' : ''}`}
                                  aria-hidden="true"
                                >
                                  <span
                                    className={`conv-select-box${isSelected ? ' checked' : ''}`}
                                  >
                                    {isSelected && <Check size={10} strokeWidth={2.8} />}
                                  </span>
                                </span>
                                <span
                                  className={`conv-title truncate${isGeneratingTitle ? ' title-generating' : ''}`}
                                >
                                  {conv.title}
                                </span>

                                <div className="conv-meta-rest">
                                  {isAwaitingApproval ? (
                                    <span className="conv-approval-dot" title="等待工具调用审批" />
                                  ) : isRunning ? (
                                    <span className="conv-working-dot" title="正在执行作业" />
                                  ) : (
                                    <>
                                      {conv.pinned && (
                                        <Pin
                                          size={10.5}
                                          strokeWidth={1.9}
                                          className="conv-pin-mark"
                                        />
                                      )}
                                      <span className="conv-time">
                                        {formatConvTimeZh(conv.updatedAt)}
                                      </span>
                                    </>
                                  )}
                                </div>

                                <div className="conv-hover-actions" onClick={(e) => e.stopPropagation()}>
                                  <button
                                    type="button"
                                    className="ws-row-action"
                                    title="更多操作"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      clearHoverCard();
                                      const rect = e.currentTarget.getBoundingClientRect();
                                      openContextMenu(rect.left, rect.bottom + 4, conv.id, conv.title, proj.id);
                                    }}
                                  >
                                    <MoreVertical size={13} strokeWidth={1.6} />
                                  </button>
                                  {conv.archived ? (
                                    <button
                                      type="button"
                                      className="ws-row-action"
                                      title="取消归档"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        clearHoverCard();
                                        unarchiveConversation(conv.id);
                                        showToast(`已取消归档「${conv.title}」`);
                                      }}
                                    >
                                      <ArchiveRestore size={12.5} strokeWidth={1.7} />
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      className={`ws-row-action${conv.pinned ? ' pinned' : ''}`}
                                      title={conv.pinned ? '取消置顶' : '固定置顶'}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        togglePinConversation(conv.id);
                                      }}
                                    >
                                      <Pin size={12.5} strokeWidth={1.7} />
                                    </button>
                                  )}
                                  {isRunning && (
                                    <button
                                      type="button"
                                      className="ws-row-action stop"
                                      title="暂停 / 停止当前作业"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        clearHoverCard();
                                        void stopGeneration();
                                      }}
                                    >
                                      <StopCircle size={13.5} strokeWidth={1.7} />
                                    </button>
                                  )}
                                </div>
                              </>
                            )}
                          </div>
                        );
                      })}
                    </>
                  ) : (
                    <div className="empty-project-hint">暂无会话</div>
                  )}
                </div>
              </div>
            </div>
          );
        })}

        {filterMode !== 'all' && visibleOrderedConvIds.length === 0 && (
          <div className="empty-project-hint" style={{ paddingLeft: 12, paddingTop: 10 }}>
            {filterMode === 'pinned'
              ? '暂无已置顶会话'
              : filterMode === 'working'
                ? '当前没有进行中的作业'
                : '暂无已归档会话'}
          </div>
        )}
      </div>

      {/* Zero-Hitch Pure CSS Grid Batch Selection Bar (No native confirm dialogs) */}
      <div
        className={`sidebar-batch-shell${selectMode && !sidebarCollapsed ? ' open' : ''}`}
        aria-hidden={!selectMode || sidebarCollapsed}
      >
        <div className="sidebar-batch-inner">
          <div className="sidebar-batch-pad">
            <div className="sidebar-batch-bar">
              <div className="sidebar-batch-top">
                <span className="sidebar-batch-count">
                  已选 <strong>{selectedConvIds.length}</strong> 项
                </span>
                <div className="sidebar-batch-links">
                  {filterMode === 'archived' && selectedConvIds.length > 0 && (
                    <button
                      type="button"
                      className="sidebar-batch-link"
                      tabIndex={selectMode ? 0 : -1}
                      onClick={() => {
                        const count = selectedConvIds.length;
                        unarchiveConversations(selectedConvIds);
                        showToast(`已取消归档 ${count} 个会话`);
                        exitSelectMode();
                      }}
                    >
                      恢复
                    </button>
                  )}
                  <button
                    type="button"
                    className="sidebar-batch-link"
                    tabIndex={selectMode ? 0 : -1}
                    onClick={() => {
                      setConfirmBatchDelete(false);
                      if (
                        visibleOrderedConvIds.length > 0 &&
                        selectedConvIds.length >= visibleOrderedConvIds.length
                      ) {
                        setSelectedConvIds([]);
                      } else {
                        setSelectedConvIds(visibleOrderedConvIds);
                      }
                    }}
                  >
                    {visibleOrderedConvIds.length > 0 &&
                    selectedConvIds.length >= visibleOrderedConvIds.length
                      ? '取消全选'
                      : '全选'}
                  </button>
                  <button
                    type="button"
                    className="sidebar-batch-link"
                    tabIndex={selectMode ? 0 : -1}
                    onClick={exitSelectMode}
                  >
                    完成
                  </button>
                </div>
              </div>

              <div className={`sidebar-batch-actions${confirmBatchDelete ? ' confirming' : ''}`}>
                <div className="sidebar-batch-cancel-cell">
                  <button
                    type="button"
                    className="sidebar-batch-btn secondary"
                    tabIndex={selectMode && confirmBatchDelete ? 0 : -1}
                    onClick={() => setConfirmBatchDelete(false)}
                  >
                    取消
                  </button>
                </div>
                <button
                  type="button"
                  className={`sidebar-batch-btn ${confirmBatchDelete ? 'danger-solid' : 'danger'}`}
                  tabIndex={selectMode ? 0 : -1}
                  disabled={selectedConvIds.length === 0}
                  onClick={() => {
                    if (confirmBatchDelete) {
                      handleBatchDeleteConfirm();
                    } else {
                      setConfirmBatchDelete(true);
                    }
                  }}
                >
                  <Trash2 size={12.5} strokeWidth={confirmBatchDelete ? 1.8 : 1.7} />
                  <span>
                    {confirmBatchDelete
                      ? `确认删除 (${selectedConvIds.length})`
                      : selectedConvIds.length > 0
                        ? `删除所选 (${selectedConvIds.length})`
                        : '请选择要删除的会话'}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="sidebar-footer">
        {sidebarCollapsed && (
          <button
            type="button"
            className="nav-item"
            onClick={toggleSidebar}
            title="展开侧边栏"
          >
            <PanelLeft size={16} strokeWidth={1.5} />
          </button>
        )}
        {(archivedCount > 0 || filterMode === 'archived') && (
          <button
            type="button"
            className={`nav-item${filterMode === 'archived' ? ' active' : ''}`}
            onClick={() => {
              if (sidebarCollapsed) {
                toggleSidebar();
                setFilterMode('archived');
              } else {
                setFilterMode(filterMode === 'archived' ? 'all' : 'archived');
              }
            }}
            title={filterMode === 'archived' ? '返回全部会话' : `查看已归档会话 (${archivedCount})`}
          >
            <Archive size={16} strokeWidth={1.5} />
            <span className="nav-label">已归档</span>
            {archivedCount > 0 && (
              <span className="nav-meta sidebar-archive-count">{archivedCount}</span>
            )}
          </button>
        )}
        <button
          type="button"
          className="nav-item"
          onClick={() => openSettings('appearance')}
          title="偏好与外观设置"
        >
          <Settings size={16} strokeWidth={1.5} />
          <span className="nav-label">设置与外观</span>
        </button>
      </div>

      {hoverCard &&
        !sidebarCollapsed &&
        createPortal(
          <div
            className="conv-hover-card elevated-popover"
            style={{ top: hoverCard.top, left: hoverCard.left }}
            aria-hidden="true"
          >
            <div className="conv-hover-title">{hoverCard.title}</div>
            <div className="conv-hover-meta">
              <Folder size={12} strokeWidth={1.6} />
              <span className="truncate">{hoverCard.projectName}</span>
            </div>
            <div className="conv-hover-meta">
              <Clock size={12} strokeWidth={1.6} />
              <span>{formatExactTime(hoverCard.updatedAt)}</span>
            </div>
            {hoverCard.awaitingApproval ? (
              <div className="conv-hover-meta approval">
                <span className="conv-approval-dot" />
                <span>等待工具审批 · Action Required</span>
              </div>
            ) : hoverCard.working && (
              <div className="conv-hover-meta working">
                <span className="conv-working-dot" />
                <span>进行中 · Working</span>
              </div>
            )}
            {hoverCard.archived && (
              <div className="conv-hover-meta">
                <Archive size={11.5} strokeWidth={1.6} />
                <span>已归档 · 可随时恢复</span>
              </div>
            )}
            {hoverCard.pinned && !hoverCard.working && !hoverCard.archived && (
              <div className="conv-hover-meta">
                <Pin size={11.5} strokeWidth={1.7} />
                <span>已固定置顶</span>
              </div>
            )}
            {hoverCard.titleSource === 'manual' && (
              <div className="conv-hover-meta">
                <Pencil size={11.5} strokeWidth={1.6} />
                <span>已手动命名 · 不自动覆盖</span>
              </div>
            )}
          </div>,
          document.body
        )}
    </aside>
  );
}
