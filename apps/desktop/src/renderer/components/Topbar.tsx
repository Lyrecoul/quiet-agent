import { memo, useEffect, useRef, useState } from 'react';
import { ArchiveRestore, Check, ChevronDown, Folder, GitBranch, PanelLeft, PanelRight, Pencil, Plus, Sparkles } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { formatModShortcut } from '../utils/platform';

export const Topbar = memo(function Topbar() {
  const projects = useAppStore((s) => s.projects);
  const conversations = useAppStore((s) => s.conversations);
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const activeConvId = useAppStore((s) => s.activeConvId);
  const convArtifactCount = useAppStore((s) => {
    if (!s.activeConvId) return 0;
    let count = 0;
    for (const a of Object.values(s.artifacts)) {
      if (a.conversationId === s.activeConvId) count += 1;
    }
    return count;
  });
  const activePopover = useAppStore((s) => s.activePopover);
  const artifactPaneOpen = useAppStore((s) => s.artifactPaneOpen);
  const zenMode = useAppStore((s) => s.zenMode);
  const generatingTitleConvIds = useAppStore((s) => s.generatingTitleConvIds);

  const setActivePopover = useAppStore((s) => s.setActivePopover);
  const selectProject = useAppStore((s) => s.selectProject);
  const createProject = useAppStore((s) => s.createProject);
  const renameConversation = useAppStore((s) => s.renameConversation);
  const generateConversationTitle = useAppStore((s) => s.generateConversationTitle);
  const unarchiveConversation = useAppStore((s) => s.unarchiveConversation);
  const toggleArtifactPane = useAppStore((s) => s.toggleArtifactPane);
  const toggleZenMode = useAppStore((s) => s.toggleZenMode);
  const showToast = useAppStore((s) => s.showToast);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? projects[0] ?? null;
  const activeConv = conversations.find((c) => c.id === activeConvId) ?? null;
  const displayTitle = activeConv ? activeConv.title : '新对话';
  const isGeneratingTitle = Boolean(activeConv && generatingTitleConvIds[activeConv.id]);

  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(displayTitle);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const newProjInputRef = useRef<HTMLInputElement | null>(null);
  const ignoreBlurCommitRef = useRef(false);
  const [creatingInPopover, setCreatingInPopover] = useState(false);
  const [newProjName, setNewProjName] = useState('');

  useEffect(() => {
    setIsEditingTitle(false);
    setTitleDraft(displayTitle);
  }, [activeConvId]);

  useEffect(() => {
    if (!isEditingTitle) {
      setTitleDraft(displayTitle);
    }
  }, [displayTitle, isEditingTitle]);

  useEffect(() => {
    if (isEditingTitle && titleInputRef.current) {
      titleInputRef.current.focus();
      titleInputRef.current.select();
    }
  }, [isEditingTitle]);

  const startEdit = () => {
    if (!activeConv) return;
    setTitleDraft(activeConv.title);
    setIsEditingTitle(true);
  };

  const commitEdit = () => {
    if (!isEditingTitle) return;
    if (ignoreBlurCommitRef.current) {
      ignoreBlurCommitRef.current = false;
      return;
    }
    if (activeConv && titleDraft.trim()) {
      renameConversation(activeConv.id, titleDraft.trim());
    }
    setIsEditingTitle(false);
  };

  const cancelEdit = () => {
    setTitleDraft(displayTitle);
    setIsEditingTitle(false);
  };

  const handleCreateProject = () => {
    const clean = newProjName.trim();
    if (!clean) return;
    createProject(clean);
    setNewProjName('');
    setCreatingInPopover(false);
    setActivePopover(null);
  };

  const handleBindLocalProject = async () => {
    setActivePopover(null);
    setCreatingInPopover(false);
    if (!window.quietAgent?.pickLocalDirectory) return;
    const dir = await window.quietAgent.pickLocalDirectory();
    if (dir) {
      const seg = dir.split(/[\\/]/).filter(Boolean).pop() ?? '本地工作区';
      createProject(seg, dir);
    }
  };

  const projectMenuOpen = activePopover === 'project';

  useEffect(() => {
    if (!projectMenuOpen) {
      setCreatingInPopover(false);
      setNewProjName('');
    }
  }, [projectMenuOpen]);

  return (
    <header className="topbar">
      <div className="topbar-left">
        {zenMode && (
          <button
            type="button"
            className="canvas-icon-btn"
            style={{ width: 28, height: 28 }}
            title={`退出专注模式 (${formatModShortcut('.')})`}
            aria-label="退出专注模式"
            onClick={toggleZenMode}
          >
            <PanelLeft size={15} strokeWidth={1.6} />
          </button>
        )}
        <nav className="breadcrumb" aria-label="项目与会话导航">
          {/* Left Segment: Project Switcher */}
          <div className="bc-project-wrap">
            <button
              type="button"
              className={`bc-project-btn${projectMenuOpen ? ' open' : ''}`}
              title="切换项目工作区"
              aria-label="切换项目工作区"
              aria-expanded={projectMenuOpen}
              onClick={(e) => {
                e.stopPropagation();
                setActivePopover(projectMenuOpen ? null : 'project');
              }}
            >
              <Folder className="bc-folder" size={13.5} strokeWidth={1.6} />
              <span className="bc-morph-slot">
                <span key={activeProject?.id ?? 'none'} className="bc-morph-text entering">
                  {activeProject?.shortName ?? '未选择项目'}
                </span>
              </span>
              <ChevronDown className="bc-chevron" size={11.5} strokeWidth={1.8} />
            </button>

            <div
              className={`popover elevated-popover project-popover${projectMenuOpen ? ' open' : ''}`}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="project-pop-head">切换项目工作区</div>
              <div>
                {projects.map((p) => {
                  const active = p.id === activeProjectId;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={`project-opt${active ? ' active' : ''}`}
                      onClick={() => selectProject(p.id)}
                    >
                      <div className="project-opt-left">
                        <Folder size={15} strokeWidth={1.55} />
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div className="project-opt-name truncate">{p.name}</div>
                          <div className="project-opt-meta">
                            <GitBranch size={10.5} strokeWidth={1.8} aria-hidden="true" />
                            <span className="truncate">{p.gitBranch ?? '纯写作'}</span>
                          </div>
                        </div>
                      </div>
                      <span className="project-opt-check">
                        {active && <Check size={13.5} strokeWidth={2} />}
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="ctx-sep" />
              {creatingInPopover ? (
                <div className="ws-create-row" style={{ padding: '4px 6px' }}>
                  <input
                    ref={newProjInputRef}
                    type="text"
                    className="ws-create-input"
                    placeholder="输入文件夹名称…"
                    value={newProjName}
                    onChange={(e) => setNewProjName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleCreateProject();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        setCreatingInPopover(false);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="ws-create-btn confirm"
                    disabled={!newProjName.trim()}
                    onClick={handleCreateProject}
                    title="创建"
                  >
                    <Check size={13} strokeWidth={2} />
                  </button>
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    className="ctx-item"
                    onClick={() => {
                      setCreatingInPopover(true);
                      requestAnimationFrame(() => newProjInputRef.current?.focus());
                    }}
                  >
                    <span className="ctx-item-left">
                      <Plus size={13.5} strokeWidth={1.6} />
                      新建文件夹…
                    </span>
                  </button>
                  {window.quietAgent?.pickLocalDirectory && (
                    <button
                      type="button"
                      className="ctx-item"
                      onClick={() => void handleBindLocalProject()}
                    >
                      <span className="ctx-item-left">
                        <Folder size={13.5} strokeWidth={1.55} />
                        绑定本地目录…
                      </span>
                    </button>
                  )}
                </>
              )}
            </div>
          </div>

          <span className="bc-sep" aria-hidden="true">/</span>

          {/* Right Segment: Hover-Editable Title Field */}
          <div
            className={`bc-title-field${isEditingTitle ? ' editing' : ''}${isGeneratingTitle ? ' generating' : ''}`}
            title={
              activeConv
                ? activeConv.titleSource === 'manual'
                  ? '点击编辑当前对话标题（已手动命名，不会自动覆盖）'
                  : '点击或悬停编辑当前对话标题'
                : '新对话'
            }
            onClick={() => {
              if (!isEditingTitle) startEdit();
            }}
          >
            <span className="bc-morph-slot bc-title-slot">
              <span
                key={`${activeConvId ?? 'empty'}:${displayTitle}`}
                className="bc-morph-text entering breadcrumb-current truncate"
              >
                {displayTitle}
              </span>
            </span>
            <input
              ref={titleInputRef}
              className="bc-title-input"
              type="text"
              aria-label="编辑对话标题"
              value={titleDraft}
              style={{ width: `${Math.max(8, Math.min(34, titleDraft.length + 2))}ch` }}
              onChange={(e) => setTitleDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitEdit();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  cancelEdit();
                }
              }}
              onBlur={commitEdit}
              onClick={(e) => e.stopPropagation()}
            />
            {activeConv && !isEditingTitle && (
              <button
                type="button"
                className={`bc-edit-btn bc-title-gen-btn${isGeneratingTitle ? ' generating' : ''}`}
                disabled={isGeneratingTitle}
                title={
                  isGeneratingTitle
                    ? '正在生成会话标题…'
                    : activeConv.titleSource === 'manual'
                      ? 'AI 重新生成标题（将覆盖手动标题）'
                      : 'AI 生成标题'
                }
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  e.stopPropagation();
                  void generateConversationTitle(activeConv.id, { force: true });
                }}
              >
                <Sparkles size={12.5} strokeWidth={1.7} />
              </button>
            )}
            {activeConv && (
              <button
                type="button"
                className="bc-edit-btn"
                title={isEditingTitle ? '保存标题' : '重命名当前对话'}
                onMouseDown={(e) => {
                  e.preventDefault();
                  if (isEditingTitle) ignoreBlurCommitRef.current = true;
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  if (isEditingTitle) {
                    ignoreBlurCommitRef.current = false;
                    commitEdit();
                  } else {
                    startEdit();
                  }
                }}
              >
                <Pencil className="ico-pencil" size={12.5} strokeWidth={1.7} />
                <Check className="ico-check" size={13} strokeWidth={2} />
              </button>
            )}
          </div>

          {activeConv?.archived && (
            <button
              type="button"
              className="bc-archived-pill"
              title="此会话已归档，点击立即恢复到侧边栏"
              onClick={() => {
                unarchiveConversation(activeConv.id);
                showToast(`已取消归档「${activeConv.title}」`);
              }}
            >
              <ArchiveRestore size={12} strokeWidth={1.7} />
              <span>已归档 · 恢复</span>
            </button>
          )}
        </nav>
      </div>

      <div className="topbar-right">
        <button
          type="button"
          className={`canvas-icon-btn topbar-artifact-btn${artifactPaneOpen ? ' active' : ''}`}
          aria-label="切换右侧产物分屏"
          aria-pressed={artifactPaneOpen}
          title={
            convArtifactCount > 0
              ? `切换右侧产物分屏 · 当前会话 ${convArtifactCount} 项 (${formatModShortcut('\\')})`
              : `切换右侧产物分屏 (${formatModShortcut('\\')})`
          }
          onClick={() => toggleArtifactPane()}
        >
          <PanelRight size={16} strokeWidth={1.5} />
          {convArtifactCount > 0 && (
            <span className="topbar-artifact-count mono">{convArtifactCount}</span>
          )}
        </button>
      </div>
    </header>
  );
});
