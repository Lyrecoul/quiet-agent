import {
  Archive,
  ArchiveRestore,
  FolderInput,
  FolderOpen,
  Pencil,
  Pin,
  Plus,
  Sparkles,
  StopCircle,
  Trash2,
} from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { TRASH_NOUN } from '../utils/platform';

export function ContextMenu() {
  const ctx = useAppStore((s) => s.contextMenu);
  const projects = useAppStore((s) => s.projects);
  const conversations = useAppStore((s) => s.conversations);
  const runningConvId = useAppStore((s) => s.runningConvId);
  const generatingTitleConvIds = useAppStore((s) => s.generatingTitleConvIds);

  const closeContextMenu = useAppStore((s) => s.closeContextMenu);
  const togglePinConversation = useAppStore((s) => s.togglePinConversation);
  const generateConversationTitle = useAppStore((s) => s.generateConversationTitle);
  const moveConversationToProject = useAppStore((s) => s.moveConversationToProject);
  const archiveConversation = useAppStore((s) => s.archiveConversation);
  const unarchiveConversation = useAppStore((s) => s.unarchiveConversation);
  const deleteConversation = useAppStore((s) => s.deleteConversation);
  const startNewConversationInProject = useAppStore((s) => s.startNewConversationInProject);
  const updateProject = useAppStore((s) => s.updateProject);
  const deleteProject = useAppStore((s) => s.deleteProject);
  const stopGeneration = useAppStore((s) => s.stopGeneration);
  const setSidebarRenameTarget = useAppStore((s) => s.setSidebarRenameTarget);
  const showToast = useAppStore((s) => s.showToast);

  const targetConv = ctx.convId ? conversations.find((c) => c.id === ctx.convId) ?? null : null;
  const targetProject =
    !ctx.convId && ctx.projectId ? projects.find((p) => p.id === ctx.projectId) ?? null : null;
  const isConvRunning = Boolean(targetConv && runningConvId === targetConv.id);
  const isConvGeneratingTitle = Boolean(targetConv && generatingTitleConvIds[targetConv.id]);
  const otherProjects = targetConv ? projects.filter((p) => p.id !== targetConv.projectId) : [];

  return (
    <div
      className={`context-menu glass-surface${ctx.open ? ' open' : ''}`}
      style={{ left: ctx.x, top: ctx.y }}
      onClick={(e) => e.stopPropagation()}
    >
      {/* Project Folder Menu */}
      {targetProject && (
        <>
          <button
            type="button"
            className="ctx-item"
            onClick={() => {
              startNewConversationInProject(targetProject.id);
              closeContextMenu();
            }}
          >
            <span className="ctx-item-left">
              <Plus size={14} strokeWidth={1.6} />
              在此新建对话
            </span>
          </button>

          <button
            type="button"
            className="ctx-item"
            onClick={() => {
              closeContextMenu();
              setSidebarRenameTarget({
                kind: 'project',
                id: targetProject.id,
                initialValue: targetProject.name,
              });
            }}
          >
            <span className="ctx-item-left">
              <Pencil size={14} strokeWidth={1.5} />
              重命名文件夹
            </span>
          </button>

          {window.quietAgent?.pickLocalDirectory && (
            <button
              type="button"
              className="ctx-item"
              onClick={async () => {
                closeContextMenu();
                const dir = await window.quietAgent?.pickLocalDirectory?.();
                if (dir) {
                  updateProject(targetProject.id, { rootPath: dir });
                }
              }}
            >
              <span className="ctx-item-left">
                <FolderOpen size={14} strokeWidth={1.5} />
                {targetProject.rootPath ? '更换本地目录…' : '绑定本地目录…'}
              </span>
            </button>
          )}

          {projects.length > 1 && (
            <>
              <div className="ctx-sep" />
              <button
                type="button"
                className="ctx-item danger"
                onClick={() => {
                  const name = targetProject.name;
                  deleteProject(targetProject.id);
                  closeContextMenu();
                  showToast(`已删除文件夹「${name}」`);
                }}
              >
                <span className="ctx-item-left">
                  <Trash2 size={14} strokeWidth={1.5} />
                  删除文件夹
                </span>
              </button>
            </>
          )}
        </>
      )}

      {/* Conversation Menu */}
      {targetConv && (
        <>
          {isConvRunning && (
            <>
              <button
                type="button"
                className="ctx-item danger"
                onClick={() => {
                  void stopGeneration();
                  closeContextMenu();
                }}
              >
                <span className="ctx-item-left">
                  <StopCircle size={14} strokeWidth={1.6} />
                  暂停 / 停止当前作业
                </span>
              </button>
              <div className="ctx-sep" />
            </>
          )}

          {!targetConv.archived && (
            <button
              type="button"
              className="ctx-item"
              onClick={() => {
                togglePinConversation(targetConv.id);
                closeContextMenu();
              }}
            >
              <span className="ctx-item-left">
                <Pin size={14} strokeWidth={1.5} />
                {targetConv.pinned ? '取消置顶' : '固定置顶'}
              </span>
            </button>
          )}

          <button
            type="button"
            className="ctx-item"
            onClick={() => {
              closeContextMenu();
              setSidebarRenameTarget({
                kind: 'conv',
                id: targetConv.id,
                initialValue: targetConv.title,
              });
            }}
          >
            <span className="ctx-item-left">
              <Pencil size={14} strokeWidth={1.5} />
              重命名
            </span>
          </button>

          <button
            type="button"
            className="ctx-item"
            disabled={isConvGeneratingTitle}
            onClick={() => {
              closeContextMenu();
              void generateConversationTitle(targetConv.id, { force: true });
            }}
          >
            <span className="ctx-item-left">
              <Sparkles size={14} strokeWidth={1.5} />
              {isConvGeneratingTitle ? '正在生成标题…' : 'AI 生成标题'}
            </span>
          </button>

          {otherProjects.length > 0 && (
            <>
              <div className="ctx-sep" />
              <div className="ctx-section-label">移动到工作区</div>
              {otherProjects.slice(0, 5).map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className="ctx-item"
                  onClick={() => {
                    moveConversationToProject(targetConv.id, p.id);
                    closeContextMenu();
                  }}
                >
                  <span className="ctx-item-left truncate">
                    <FolderInput size={13.5} strokeWidth={1.5} />
                    <span className="truncate">{p.name}</span>
                  </span>
                </button>
              ))}
            </>
          )}

          <div className="ctx-sep" />

          {targetConv.archived ? (
            <button
              type="button"
              className="ctx-item"
              onClick={() => {
                unarchiveConversation(targetConv.id);
                closeContextMenu();
                showToast(`已取消归档「${targetConv.title}」`);
              }}
            >
              <span className="ctx-item-left">
                <ArchiveRestore size={14} strokeWidth={1.5} />
                取消归档
              </span>
            </button>
          ) : (
            <button
              type="button"
              className="ctx-item"
              onClick={() => {
                archiveConversation(targetConv.id);
                closeContextMenu();
                showToast(`已归档「${targetConv.title}」`);
              }}
            >
              <span className="ctx-item-left">
                <Archive size={14} strokeWidth={1.5} />
                归档
              </span>
            </button>
          )}

          <button
            type="button"
            className="ctx-item danger"
            onClick={() => {
              deleteConversation(targetConv.id);
              closeContextMenu();
              showToast(`已移至${TRASH_NOUN}：${targetConv.title}`);
            }}
          >
            <span className="ctx-item-left">
              <Trash2 size={14} strokeWidth={1.5} />
              移到{TRASH_NOUN}
            </span>
          </button>
        </>
      )}
    </div>
  );
}
