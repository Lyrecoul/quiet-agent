import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  ClipboardPaste,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FolderInput,
  FolderOpen,
  Link2,
  Pencil,
  Pin,
  Plus,
  Reply,
  Scissors,
  Sparkles,
  StopCircle,
  TextSelect,
  Trash2,
} from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import {
  buildQuoteExcerpt,
  formatTurnProseForCopy,
  type ChatTurn,
} from '../data/seedData';
import {
  downloadMarkdownFile,
  formatConversationAsMarkdown,
  loadConversationTurnsForExport,
} from '../utils/exportMarkdown';
import { writeTextToClipboard } from '../utils/clipboard';
import { formatModShortcut } from '../utils/platform';
import { parseLocalFileHref } from '../utils/localLinks';
import {
  getCapturedContextTarget,
  restoreEditableFocusAndSelection,
  selectContentsOf,
} from '../utils/contextMenuTarget';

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
  const setQuotedReply = useAppStore((s) => s.setQuotedReply);
  const requestEditTurn = useAppStore((s) => s.requestEditTurn);
  const activeConvId = useAppStore((s) => s.activeConvId);
  const turnsByConv = useAppStore((s) => s.turnsByConv);
  const runningId = useAppStore((s) => s.runningId);
  const openLocalFilePreview = useAppStore((s) => s.openLocalFilePreview);
  const requestOpenExternalLink = useAppStore((s) => s.requestOpenExternalLink);
  const showToast = useAppStore((s) => s.showToast);

  const isSidebarMenu = ctx.kind === 'sidebar';
  const targetConv =
    isSidebarMenu && ctx.convId ? conversations.find((c) => c.id === ctx.convId) ?? null : null;
  const targetProject =
    isSidebarMenu && !ctx.convId && ctx.projectId
      ? projects.find((p) => p.id === ctx.projectId) ?? null
      : null;
  const targetTurn: ChatTurn | null =
    (ctx.kind === 'assistant' || ctx.kind === 'user_message') && ctx.turnId && activeConvId
      ? (turnsByConv[activeConvId] ?? []).find((t) => t.id === ctx.turnId) ?? null
      : null;
  const isConvRunning = Boolean(targetConv && runningConvId === targetConv.id);
  const isConvGeneratingTitle = Boolean(targetConv && generatingTitleConvIds[targetConv.id]);
  const otherProjects = targetConv ? projects.filter((p) => p.id !== targetConv.projectId) : [];

  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: ctx.x, top: ctx.y });
  const [confirmAction, setConfirmAction] = useState<'delete-project' | 'delete-conv' | null>(null);

  useEffect(() => {
    setConfirmAction(null);
  }, [ctx.open, ctx.kind, ctx.convId, ctx.projectId, ctx.turnId]);

  useLayoutEffect(() => {
    if (!ctx.open || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const left = Math.max(8, Math.min(ctx.x, window.innerWidth - rect.width - 8));
    const top = Math.max(8, Math.min(ctx.y, window.innerHeight - rect.height - 8));
    setPos({ left, top });
    // Keep active text selections highlighted inside prose/inputs while menu is open
    if (ctx.kind === 'sidebar') {
      const firstItem = menuRef.current.querySelector<HTMLButtonElement>('button:not([disabled])');
      firstItem?.focus();
    }
  }, [ctx.open, ctx.kind, ctx.x, ctx.y, ctx.convId, ctx.projectId, ctx.turnId, confirmAction]);

  const handleCopySafe = async (text: string, errorLabel = '复制失败，请检查剪贴板权限') => {
    try {
      await writeTextToClipboard(text);
    } catch {
      showToast(errorLabel);
    }
  };

  const handleOpenLink = (href: string, label?: string) => {
    if (parseLocalFileHref(href)) {
      void openLocalFilePreview(href, label);
    } else {
      requestOpenExternalLink(href, label);
    }
  };

  const hasSelection = Boolean(ctx.selectedText && ctx.selectedText.trim().length > 0);
  const assistantProse = targetTurn ? formatTurnProseForCopy(targetTurn) : '';
  const canQuoteFullAssistant = Boolean(
    targetTurn && targetTurn.status !== 'streaming' && assistantProse.trim().length > 0
  );
  const hasSelectAllContainer = Boolean(getCapturedContextTarget()?.selectAllContainer);

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-hidden={!ctx.open}
      inert={!ctx.open || undefined}
      className={`context-menu glass-surface${ctx.kind !== 'sidebar' ? ' compact' : ''}${ctx.open ? ' open' : ''}`}
      style={{ left: pos.left, top: pos.top }}
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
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
                  await writeTextToClipboard(md);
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

      {/* Editable Input / Textarea Menu */}
      {ctx.kind === 'editable' && (
        <>
          <button
            type="button"
            className={`ctx-item${!ctx.canCut ? ' disabled' : ''}`}
            disabled={!ctx.canCut}
            onClick={() => {
              const el = restoreEditableFocusAndSelection();
              closeContextMenu();
              if (!el) return;
              if (window.quietAgent?.performEditAction) {
                void window.quietAgent.performEditAction('cut');
              } else {
                try {
                  document.execCommand('cut');
                } catch {
                  // ignore
                }
              }
            }}
          >
            <span className="ctx-item-left">
              <Scissors size={14} strokeWidth={1.5} />
              剪切
            </span>
            <span className="ctx-kbd">{formatModShortcut('X')}</span>
          </button>
          <button
            type="button"
            className={`ctx-item${!ctx.canCopy ? ' disabled' : ''}`}
            disabled={!ctx.canCopy}
            onClick={() => {
              const text = ctx.selectedText ?? '';
              closeContextMenu();
              if (text) void handleCopySafe(text);
            }}
          >
            <span className="ctx-item-left">
              <Copy size={14} strokeWidth={1.5} />
              复制
            </span>
            <span className="ctx-kbd">{formatModShortcut('C')}</span>
          </button>
          <button
            type="button"
            className={`ctx-item${!ctx.canPaste ? ' disabled' : ''}`}
            disabled={!ctx.canPaste}
            onClick={() => {
              const el = restoreEditableFocusAndSelection();
              closeContextMenu();
              if (!el) return;
              if (window.quietAgent?.performEditAction) {
                void window.quietAgent.performEditAction('paste');
              } else if (navigator.clipboard?.readText) {
                void navigator.clipboard
                  .readText()
                  .then((clip) => {
                    if (clip) document.execCommand('insertText', false, clip);
                  })
                  .catch(() => {
                    showToast('粘贴失败，请检查剪贴板权限');
                  });
              }
            }}
          >
            <span className="ctx-item-left">
              <ClipboardPaste size={14} strokeWidth={1.5} />
              粘贴
            </span>
            <span className="ctx-kbd">{formatModShortcut('V')}</span>
          </button>
          <div className="ctx-sep" />
          <button
            type="button"
            className={`ctx-item${!ctx.canSelectAll ? ' disabled' : ''}`}
            disabled={!ctx.canSelectAll}
            onClick={() => {
              const el = getCapturedContextTarget()?.editableEl ?? null;
              closeContextMenu();
              if (el && el.isConnected) {
                el.focus({ preventScroll: true });
                el.select();
              }
            }}
          >
            <span className="ctx-item-left">
              <TextSelect size={14} strokeWidth={1.5} />
              全选
            </span>
            <span className="ctx-kbd">{formatModShortcut('A')}</span>
          </button>
        </>
      )}

      {/* Assistant Reply Menu (Telegram-style Quote Reply + Copy + Links + Select All) */}
      {ctx.kind === 'assistant' && (
        <>
          {hasSelection ? (
            <>
              <button
                type="button"
                className="ctx-item is-accent"
                disabled={!ctx.turnId}
                onClick={() => {
                  const raw = ctx.selectedText ?? '';
                  const turnId = ctx.turnId;
                  closeContextMenu();
                  if (!turnId || !raw.trim()) return;
                  setQuotedReply({
                    turnId,
                    role: 'assistant',
                    excerpt: buildQuoteExcerpt(raw, 1200),
                    isPartialSelection: true,
                  });
                  window.getSelection()?.removeAllRanges();
                }}
              >
                <span className="ctx-item-left">
                  <Reply size={14} strokeWidth={1.6} />
                  引用回复选中内容
                </span>
              </button>
              <button
                type="button"
                className="ctx-item"
                onClick={() => {
                  const text = ctx.selectedText ?? '';
                  closeContextMenu();
                  if (text) void handleCopySafe(text);
                }}
              >
                <span className="ctx-item-left">
                  <Copy size={14} strokeWidth={1.5} />
                  复制
                </span>
                <span className="ctx-kbd">{formatModShortcut('C')}</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className={`ctx-item is-accent${!canQuoteFullAssistant ? ' disabled' : ''}`}
                disabled={!canQuoteFullAssistant}
                onClick={() => {
                  const turnId = targetTurn?.id;
                  const excerpt = buildQuoteExcerpt(assistantProse, 600);
                  closeContextMenu();
                  if (!turnId || !excerpt) return;
                  setQuotedReply({
                    turnId,
                    role: 'assistant',
                    excerpt,
                    isPartialSelection: false,
                  });
                }}
              >
                <span className="ctx-item-left">
                  <Reply size={14} strokeWidth={1.6} />
                  引用回复此条回答
                </span>
              </button>
              <button
                type="button"
                className={`ctx-item${!assistantProse.trim() ? ' disabled' : ''}`}
                disabled={!assistantProse.trim()}
                onClick={() => {
                  const text = assistantProse;
                  closeContextMenu();
                  if (text) void handleCopySafe(text);
                }}
              >
                <span className="ctx-item-left">
                  <Copy size={14} strokeWidth={1.5} />
                  复制此条回答
                </span>
              </button>
              {ctx.codeText && (
                <button
                  type="button"
                  className="ctx-item"
                  onClick={() => {
                    const code = ctx.codeText ?? '';
                    closeContextMenu();
                    if (code) void handleCopySafe(code);
                  }}
                >
                  <span className="ctx-item-left">
                    <Code2 size={14} strokeWidth={1.5} />
                    复制代码块
                  </span>
                </button>
              )}
            </>
          )}

          {ctx.linkHref && (
            <>
              <div className="ctx-sep" />
              <button
                type="button"
                className="ctx-item"
                onClick={() => {
                  const href = ctx.linkHref ?? '';
                  const label = ctx.linkLabel;
                  closeContextMenu();
                  if (href) handleOpenLink(href, label);
                }}
              >
                <span className="ctx-item-left">
                  <ExternalLink size={14} strokeWidth={1.5} />
                  打开链接
                </span>
              </button>
              <button
                type="button"
                className="ctx-item"
                onClick={() => {
                  const href = ctx.linkHref ?? '';
                  closeContextMenu();
                  if (href) void handleCopySafe(href);
                }}
              >
                <span className="ctx-item-left">
                  <Link2 size={14} strokeWidth={1.5} />
                  复制链接
                </span>
              </button>
            </>
          )}

          {hasSelectAllContainer && (
            <>
              <div className="ctx-sep" />
              <button
                type="button"
                className="ctx-item"
                onClick={() => {
                  const container = getCapturedContextTarget()?.selectAllContainer ?? null;
                  closeContextMenu();
                  selectContentsOf(container);
                }}
              >
                <span className="ctx-item-left">
                  <TextSelect size={14} strokeWidth={1.5} />
                  全选
                </span>
                <span className="ctx-kbd">{formatModShortcut('A')}</span>
              </button>
            </>
          )}
        </>
      )}

      {/* User Message Menu */}
      {ctx.kind === 'user_message' && (
        <>
          {hasSelection ? (
            <button
              type="button"
              className="ctx-item"
              onClick={() => {
                const text = ctx.selectedText ?? '';
                closeContextMenu();
                if (text) void handleCopySafe(text);
              }}
            >
              <span className="ctx-item-left">
                <Copy size={14} strokeWidth={1.5} />
                复制
              </span>
              <span className="ctx-kbd">{formatModShortcut('C')}</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                className={`ctx-item${!targetTurn?.userText ? ' disabled' : ''}`}
                disabled={!targetTurn?.userText}
                onClick={() => {
                  const text = targetTurn?.userText ?? '';
                  closeContextMenu();
                  if (text) void handleCopySafe(text);
                }}
              >
                <span className="ctx-item-left">
                  <Copy size={14} strokeWidth={1.5} />
                  复制消息
                </span>
              </button>
              <button
                type="button"
                className={`ctx-item${Boolean(runningId) || !targetTurn ? ' disabled' : ''}`}
                disabled={Boolean(runningId) || !targetTurn}
                onClick={() => {
                  const turnId = targetTurn?.id ?? null;
                  closeContextMenu();
                  if (turnId) requestEditTurn(turnId);
                }}
              >
                <span className="ctx-item-left">
                  <Pencil size={14} strokeWidth={1.5} />
                  编辑并重新发送
                </span>
              </button>
            </>
          )}

          {hasSelectAllContainer && (
            <>
              <div className="ctx-sep" />
              <button
                type="button"
                className="ctx-item"
                onClick={() => {
                  const container = getCapturedContextTarget()?.selectAllContainer ?? null;
                  closeContextMenu();
                  selectContentsOf(container);
                }}
              >
                <span className="ctx-item-left">
                  <TextSelect size={14} strokeWidth={1.5} />
                  全选
                </span>
                <span className="ctx-kbd">{formatModShortcut('A')}</span>
              </button>
            </>
          )}
        </>
      )}

      {/* General Text Selection / Link / Code / Artifact Menu */}
      {ctx.kind === 'selection' && (
        <>
          {hasSelection && (
            <button
              type="button"
              className="ctx-item"
              onClick={() => {
                const text = ctx.selectedText ?? '';
                closeContextMenu();
                if (text) void handleCopySafe(text);
              }}
            >
              <span className="ctx-item-left">
                <Copy size={14} strokeWidth={1.5} />
                复制
              </span>
              <span className="ctx-kbd">{formatModShortcut('C')}</span>
            </button>
          )}
          {!hasSelection && ctx.codeText && (
            <button
              type="button"
              className="ctx-item"
              onClick={() => {
                const code = ctx.codeText ?? '';
                closeContextMenu();
                if (code) void handleCopySafe(code);
              }}
            >
              <span className="ctx-item-left">
                <Code2 size={14} strokeWidth={1.5} />
                复制代码块
              </span>
            </button>
          )}
          {ctx.linkHref && (
            <>
              {(hasSelection || ctx.codeText) && <div className="ctx-sep" />}
              <button
                type="button"
                className="ctx-item"
                onClick={() => {
                  const href = ctx.linkHref ?? '';
                  const label = ctx.linkLabel;
                  closeContextMenu();
                  if (href) handleOpenLink(href, label);
                }}
              >
                <span className="ctx-item-left">
                  <ExternalLink size={14} strokeWidth={1.5} />
                  打开链接
                </span>
              </button>
              <button
                type="button"
                className="ctx-item"
                onClick={() => {
                  const href = ctx.linkHref ?? '';
                  closeContextMenu();
                  if (href) void handleCopySafe(href);
                }}
              >
                <span className="ctx-item-left">
                  <Link2 size={14} strokeWidth={1.5} />
                  复制链接
                </span>
              </button>
            </>
          )}
          {hasSelectAllContainer && (
            <>
              {(hasSelection || ctx.codeText || ctx.linkHref) && <div className="ctx-sep" />}
              <button
                type="button"
                className="ctx-item"
                onClick={() => {
                  const container = getCapturedContextTarget()?.selectAllContainer ?? null;
                  closeContextMenu();
                  selectContentsOf(container);
                }}
              >
                <span className="ctx-item-left">
                  <TextSelect size={14} strokeWidth={1.5} />
                  全选
                </span>
                <span className="ctx-kbd">{formatModShortcut('A')}</span>
              </button>
            </>
          )}
        </>
      )}
    </div>
  );
}
