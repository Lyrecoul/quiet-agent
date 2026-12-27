import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  Copy,
  Download,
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
import {
  downloadMarkdownFile,
  formatConversationAsMarkdown,
  loadConversationTurnsForExport,
} from '../utils/exportMarkdown';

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

  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: ctx.x, top: ctx.y });
  const [confirmAction, setConfirmAction] = useState<'delete-project' | 'delete-conv' | null>(null);

  useEffect(() => {
    setConfirmAction(null);
  }, [ctx.open, ctx.convId, ctx.projectId]);

  useLayoutEffect(() => {
    if (!ctx.open || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const left = Math.max(8, Math.min(ctx.x, window.innerWidth - rect.width - 8));
    const top = Math.max(8, Math.min(ctx.y, window.innerHeight - rect.height - 8));
    setPos({ left, top });
    const firstItem = menuRef.current.querySelector<HTMLButtonElement>('button:not([disabled])');
    firstItem?.focus();
  }, [ctx.open, ctx.x, ctx.y, ctx.convId, ctx.projectId, confirmAction]);

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-hidden={!ctx.open}
      inert={!ctx.open || undefined}
      className={`context-menu glass-surface${ctx.open ? ' open' : ''}`}
      style={{ left: pos.left, top: pos.top }}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
        const items = Array.from(
          menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not([disabled])') ?? []
        );
        if (items.length === 0) return;
        e.preventDefault();
        const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
        if (e.key === 'Home') items[0]!.focus();
        else if (e.key === 'End') items[items.length - 1]!.focus();
        else if (e.key === 'ArrowDown') items[(curIdx + 1) % items.length]!.focus();
        else items[(curIdx - 1 + items.length) % items.length]!.focus();
      }}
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
                className={`ctx-item danger${confirmAction === 'delete-project' ? ' confirming' : ''}`}
                onClick={() => {
                  if (confirmAction !== 'delete-project') {
                    setConfirmAction('delete-project');
                    return;
                  }
                  const name = targetProject.name;
                  deleteProject(targetProject.id);
                  closeContextMenu();
                  showToast(`已删除文件夹「${name}」`);
                }}
              >
                <span className="ctx-item-left">
                  <Trash2 size={14} strokeWidth={1.5} />
                  {confirmAction === 'delete-project' ? '确认删除文件夹？' : '删除文件夹'}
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
              <div style={{ maxHeight: 168, overflowY: 'auto' }}>
                {otherProjects.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    role="menuitem"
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
              </div>
            </>
          )}

          <div className="ctx-sep" />

          <button
            type="button"
            className="ctx-item"
            onClick={() => {
              const conv = targetConv;
              const projName = projects.find((p) => p.id === conv.projectId)?.name;
              closeContextMenu();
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
                  await navigator.clipboard.writeText(md);
                  showToast('已复制会话 Markdown');
                } catch {
                  showToast('复制 Markdown 失败');
                }
              })();
            }}
          >
            <span className="ctx-item-left">
              <Copy size={14} strokeWidth={1.5} />
              复制为 Markdown
            </span>
          </button>

          <button
            type="button"
            className="ctx-item"
            onClick={() => {
              const conv = targetConv;
              const projName = projects.find((p) => p.id === conv.projectId)?.name;
              closeContextMenu();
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
            }}
          >
            <span className="ctx-item-left">
              <Download size={14} strokeWidth={1.5} />
              导出 Markdown (.md)
            </span>
          </button>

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
            className={`ctx-item danger${confirmAction === 'delete-conv' ? ' confirming' : ''}`}
            onClick={() => {
              if (confirmAction !== 'delete-conv') {
                setConfirmAction('delete-conv');
                return;
              }
              deleteConversation(targetConv.id);
              closeContextMenu();
              showToast(`已删除会话：${targetConv.title}`);
            }}
          >
            <span className="ctx-item-left">
              <Trash2 size={14} strokeWidth={1.5} />
              {confirmAction === 'delete-conv' ? '再次点击永久删除' : '删除会话'}
            </span>
          </button>
        </>
      )}
    </div>
  );
}
