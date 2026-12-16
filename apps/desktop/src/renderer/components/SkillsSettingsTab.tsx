import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Check,
  Download,
  ExternalLink,
  FileCode2,
  FolderOpen,
  FolderSearch,
  Globe,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  CURATED_SKILL_TEMPLATES,
  estimateTextTokens,
  normalizeSkillsSettings,
  sanitizeSkillSlug,
  type SkillActivationMode,
  type SkillRecord,
  type SkillSourceType,
} from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { useSmoothWheelScroll } from '../hooks/useQuietScroll';
import { GlisseSegmented } from './GlisseSegmented';

type InstallTabMode = 'templates' | 'url' | 'local' | 'manual';
type SkillsViewMode = 'detail' | 'install' | 'sources';

const SOURCE_LABELS: Record<SkillSourceType, string> = {
  builtin: '内置模板',
  github: 'GitHub',
  url: '远程链接',
  local: '本地导入',
  manual: '手动创建',
  user: '全局共享',
  workspace: '工作区发现',
};

function formatShortDate(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function SkillsSettingsTab({ settingsOpen }: { settingsOpen: boolean }) {
  const skills = useAppStore((s) => s.skills);
  const skillScanRoots = useAppStore((s) => s.skillScanRoots);
  const skillsSettings = normalizeSkillsSettings(useAppStore((s) => s.settings.skills));
  const refreshSkills = useAppStore((s) => s.refreshSkills);
  const updateSkillsSettings = useAppStore((s) => s.updateSkillsSettings);
  const installSkill = useAppStore((s) => s.installSkill);
  const updateSkill = useAppStore((s) => s.updateSkill);
  const updateAllSkills = useAppStore((s) => s.updateAllSkills);
  const setSkillConfig = useAppStore((s) => s.setSkillConfig);
  const saveSkillMarkdown = useAppStore((s) => s.saveSkillMarkdown);
  const removeSkill = useAppStore((s) => s.removeSkill);
  const pickSkillSource = useAppStore((s) => s.pickSkillSource);
  const openSkillPath = useAppStore((s) => s.openSkillPath);
  const insertSkillIntoComposer = useAppStore((s) => s.insertSkillIntoComposer);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filterText, setFilterText] = useState('');
  const [viewMode, setViewMode] = useState<SkillsViewMode>('detail');
  const [installMode, setInstallMode] = useState<InstallTabMode>('templates');
  const [customDirDraft, setCustomDirDraft] = useState('');

  // Install drafts
  const [urlDraft, setUrlDraft] = useState('');
  const [urlSlugDraft, setUrlSlugDraft] = useState('');
  const [localPathDraft, setLocalPathDraft] = useState('');
  const [localSlugDraft, setLocalSlugDraft] = useState('');
  const [manualName, setManualName] = useState('');
  const [manualSlug, setManualSlug] = useState('');
  const [manualDesc, setManualDesc] = useState('');
  const [manualTags, setManualTags] = useState('');
  const [manualBody, setManualBody] = useState('');

  // Editor & status feedback
  const [markdownDraft, setMarkdownDraft] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const lastNoticeRef = useRef<{ ok: boolean; text: string } | null>(null);
  if (notice) lastNoticeRef.current = notice;
  const displayedNotice = notice ?? lastNoticeRef.current;
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const detailScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (settingsOpen) {
      void refreshSkills();
    }
  }, [settingsOpen, refreshSkills]);

  useSmoothWheelScroll(listScrollRef, {
    isSidebarFade: true,
    rebindKey: `skills-list-${settingsOpen}-${skills.length}-${filterText}`,
  });
  useSmoothWheelScroll(detailScrollRef, {
    isSidebarFade: true,
    rebindKey: `skills-detail-${settingsOpen}-${viewMode}-${installMode}-${selectedId}-${skillScanRoots.length}`,
  });

  const filteredSkills = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return skills;
    return skills.filter(
      (sk) =>
        sk.name.toLowerCase().includes(q) ||
        sk.slug.toLowerCase().includes(q) ||
        sk.description.toLowerCase().includes(q) ||
        sk.tags.some((t) => t.toLowerCase().includes(q))
    );
  }, [skills, filterText]);

  const activeSkill: SkillRecord | null = useMemo(() => {
    if (selectedId) {
      const found = skills.find((s) => s.id === selectedId);
      if (found) return found;
    }
    return skills[0] ?? null;
  }, [skills, selectedId]);

  useEffect(() => {
    setConfirmDeleteId(null);
    if (activeSkill) {
      setMarkdownDraft(activeSkill.rawMarkdown);
    } else {
      setMarkdownDraft('');
    }
  }, [activeSkill?.id, activeSkill?.rawMarkdown]);

  const enabledCount = useMemo(() => skills.filter((s) => s.enabled).length, [skills]);
  const installedSlugs = useMemo(() => new Set(skills.map((s) => s.slug)), [skills]);

  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) {
        clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  const flashNotice = (ok: boolean, text: string, autoClearMs = 2800) => {
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setNotice({ ok, text });
    if (ok && autoClearMs > 0) {
      noticeTimerRef.current = setTimeout(() => {
        noticeTimerRef.current = null;
        setNotice((cur) => (cur?.text === text ? null : cur));
      }, autoClearMs);
    }
  };

  const handleInstallTemplate = async (templateId: string) => {
    if (busyAction) return;
    setBusyAction(`tpl:${templateId}`);
    setNotice(null);
    try {
      const res = await installSkill({ kind: 'template', templateId });
      flashNotice(res.ok, res.message);
      if (res.ok && res.skill) {
        setSelectedId(res.skill.id);
        setViewMode('detail');
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleInstallUrl = async () => {
    if (!urlDraft.trim() || busyAction) return;
    setBusyAction('url');
    setNotice(null);
    try {
      const res = await installSkill({
        kind: 'url',
        url: urlDraft.trim(),
        slugOverride: urlSlugDraft.trim() || undefined,
      });
      flashNotice(res.ok, res.message);
      if (res.ok && res.skill) {
        setUrlDraft('');
        setUrlSlugDraft('');
        setSelectedId(res.skill.id);
        setViewMode('detail');
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleInstallLocal = async () => {
    if (!localPathDraft.trim() || busyAction) return;
    setBusyAction('local');
    setNotice(null);
    try {
      const res = await installSkill({
        kind: 'local',
        localPath: localPathDraft.trim(),
        slugOverride: localSlugDraft.trim() || undefined,
      });
      flashNotice(res.ok, res.message);
      if (res.ok && res.skill) {
        setLocalPathDraft('');
        setLocalSlugDraft('');
        setSelectedId(res.skill.id);
        setViewMode('detail');
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateManual = async () => {
    if (!manualName.trim() || !manualBody.trim() || busyAction) return;
    setBusyAction('manual');
    setNotice(null);
    try {
      const slug = sanitizeSkillSlug(manualSlug.trim() || manualName);
      const tags = manualTags
        .split(/[,，]/)
        .map((t) => t.trim())
        .filter(Boolean);
      const res = await installSkill({
        kind: 'manual',
        slug,
        name: manualName.trim(),
        description: manualDesc.trim() || `自定义技能 ${manualName.trim()}`,
        tags,
        instructions: manualBody,
      });
      flashNotice(res.ok, res.message);
      if (res.ok && res.skill) {
        setManualName('');
        setManualSlug('');
        setManualDesc('');
        setManualTags('');
        setManualBody('');
        setSelectedId(res.skill.id);
        setViewMode('detail');
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleUpdateOne = async (skill: SkillRecord) => {
    if (busyAction) return;
    setBusyAction(`upd:${skill.id}`);
    setNotice(null);
    try {
      const res = await updateSkill(skill.id);
      flashNotice(res.status !== 'error', res.message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleUpdateAll = async () => {
    if (busyAction) return;
    setBusyAction('upd-all');
    setNotice(null);
    try {
      const res = await updateAllSkills();
      if (res.checkedCount === 0) {
        flashNotice(true, '当前没有可从外部或模板更新的 Skill');
      } else if (res.updatedCount > 0) {
        flashNotice(true, `已检查 ${res.checkedCount} 项，更新 ${res.updatedCount} 个 Skill`);
      } else {
        flashNotice(true, `已检查 ${res.checkedCount} 项，全部已是最新版本`);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveMarkdown = async () => {
    if (!activeSkill || activeSkill.readOnly || busyAction) return;
    setBusyAction('save');
    setNotice(null);
    try {
      const res = await saveSkillMarkdown(activeSkill.id, markdownDraft);
      flashNotice(res.ok, res.message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteSkill = async (skill: SkillRecord) => {
    if (busyAction) return;
    setBusyAction(`del:${skill.id}`);
    setNotice(null);
    try {
      const res = await removeSkill(skill.id);
      flashNotice(res.ok, res.message);
      setConfirmDeleteId(null);
      if (res.ok && selectedId === skill.id) {
        setSelectedId(null);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleRescanSkills = async () => {
    if (busyAction) return;
    setBusyAction('rescan');
    setNotice(null);
    try {
      const latest = await refreshSkills();
      flashNotice(true, `已重新扫描技能目录，当前共发现 ${latest.length} 个 Skill`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddCustomScanDir = async () => {
    const clean = customDirDraft.trim();
    if (!clean || busyAction) return;
    if (skillsSettings.customScanDirs.some((d) => d.path === clean)) {
      flashNotice(false, '该目录已在扫描列表中');
      return;
    }
    setBusyAction('add-dir');
    setNotice(null);
    try {
      await updateSkillsSettings({
        customScanDirs: [...skillsSettings.customScanDirs, { path: clean, enabled: true }],
      });
      setCustomDirDraft('');
      flashNotice(true, `已添加扫描目录：${clean}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenDirectory = async (targetPath: string) => {
    const res = await openSkillPath(targetPath);
    if (!res.ok && res.error) {
      flashNotice(false, res.error);
    }
  };

  const canUpdateSelected = Boolean(
    activeSkill &&
      activeSkill.scope === 'managed' &&
      (activeSkill.sourceType === 'url' ||
        activeSkill.sourceType === 'github' ||
        activeSkill.sourceType === 'local' ||
        activeSkill.sourceType === 'builtin')
  );
  const hasUpdatableSkills = useMemo(
    () => skills.some((s) => s.scope === 'managed' && s.sourceType !== 'manual'),
    [skills]
  );
  const markdownDirty = Boolean(activeSkill && markdownDraft !== activeSkill.rawMarkdown);

  return (
    <div className="pm-layout">
      {/* Left Column: Installed & Auto-Discovered Skills */}
      <div className="pm-list-col">
        <div className="pm-list-head">
          <span>已安装 Skills</span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span className="mono">
              {enabledCount}/{skills.length} 启用
            </span>
            <button
              type="button"
              className="btn-ghost"
              title="重新扫描 ~/.agents/skills 与工作区技能目录"
              disabled={busyAction !== null}
              style={{ width: 22, height: 22, padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
              onClick={() => void handleRescanSkills()}
            >
              <RefreshCw
                size={11.5}
                strokeWidth={1.7}
                className={busyAction === 'rescan' ? 'ctx-ico-spin' : undefined}
              />
            </button>
          </div>
        </div>

        <div className="search-list-filter">
          <Search size={12.5} strokeWidth={1.6} />
          <input
            type="text"
            className="provider-input"
            placeholder="筛选名称、/slug 或标签…"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
          />
        </div>

        <div className="pm-list-scroll-wrap">
          <div className="pm-list-scroll" ref={listScrollRef}>
            {filteredSkills.length === 0 ? (
              <div className="ext-empty-list">
                {skills.length === 0
                  ? '尚未安装 Skill。点击下方按钮从模板、GitHub 或本地目录安装。'
                  : '无匹配的 Skill'}
              </div>
            ) : (
              filteredSkills.map((sk) => {
                const selected = viewMode === 'detail' && activeSkill?.id === sk.id;
                return (
                  <button
                    key={sk.id}
                    type="button"
                    className={`pm-provider-item${selected ? ' active' : ''}`}
                    onClick={() => {
                      setViewMode('detail');
                      setSelectedId(sk.id);
                      if (detailScrollRef.current) detailScrollRef.current.scrollTop = 0;
                    }}
                  >
                    <div className="pm-provider-left">
                      <span className="ext-list-icon">
                        <BookOpen size={13.5} strokeWidth={1.5} />
                      </span>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="pm-provider-name truncate">{sk.name}</div>
                        <div className="pm-provider-sub truncate">
                          /{sk.slug} · {sk.activationMode === 'always' ? '始终' : sk.sourceLabel ?? SOURCE_LABELS[sk.sourceType]}
                        </div>
                      </div>
                    </div>
                    <span className={`pm-status-dot${sk.enabled ? ' ready' : ''}`} />
                  </button>
                );
              })
            )}
          </div>
          <div className="pm-scroll-fade top" aria-hidden="true" />
          <div className="pm-scroll-fade bottom" aria-hidden="true" />
        </div>

        <div className="pm-list-footer">
          <button
            type="button"
            className="btn-subtle pm-add-btn"
            onClick={() => {
              setViewMode('install');
              setNotice(null);
            }}
          >
            <Plus size={13.5} strokeWidth={1.8} />
            <span>安装 / 新建 Skill</span>
          </button>
          <div className="skill-footer-row">
            <button
              type="button"
              className={`btn-ghost pm-add-btn${viewMode === 'sources' ? ' active' : ''}`}
              style={{ fontSize: 12, flex: 1 }}
              onClick={() => {
                setViewMode(viewMode === 'sources' && activeSkill ? 'detail' : 'sources');
                setNotice(null);
              }}
            >
              <FolderSearch size={12.5} strokeWidth={1.6} />
              <span>扫描目录</span>
            </button>
            {hasUpdatableSkills && (
              <button
                type="button"
                className="btn-ghost pm-add-btn"
                disabled={busyAction !== null}
                style={{ fontSize: 12, flex: 1 }}
                onClick={() => void handleUpdateAll()}
              >
                <RefreshCw
                  size={12}
                  strokeWidth={1.6}
                  className={busyAction === 'upd-all' ? 'ctx-ico-spin' : undefined}
                />
                <span>{busyAction === 'upd-all' ? '检查中…' : '检查更新'}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Right Column: Install Wizard OR Selected Skill Detail */}
      <div className="pm-detail-scroll-wrap">
        <div className="pm-detail-col" ref={detailScrollRef}>
          <div className={`ext-notice-collapse${notice ? ' open' : ''}`} aria-hidden={!notice}>
            <div className="ext-notice-inner">
              {displayedNotice && (
                <div className={`ext-callout ${displayedNotice.ok ? 'info' : 'err'}`}>
                  {displayedNotice.ok && (
                    <Check size={14} strokeWidth={2} style={{ color: 'var(--status-success)', flexShrink: 0, marginTop: 1 }} />
                  )}
                  <span>{displayedNotice.text}</span>
                </div>
              )}
            </div>
          </div>

        {viewMode === 'sources' ? (
          <>
            <div className="pm-detail-header">
              <div className="pm-detail-title">
                <span className="ext-detail-icon">
                  <FolderSearch size={15} strokeWidth={1.5} />
                </span>
                <div style={{ minWidth: 0 }}>
                  <h4>技能自动发现目录</h4>
                  <span className="ext-detail-sub">
                    实时扫描共享 Skill 目录（支持符号链接目录），无需逐个复制导入；同名时优先级为「工作区 &gt; 应用托管 &gt; 全局共享」。
                  </span>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className="btn-subtle"
                  disabled={busyAction !== null}
                  style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                  onClick={() => void handleRescanSkills()}
                >
                  <RefreshCw
                    size={12}
                    strokeWidth={1.6}
                    className={busyAction === 'rescan' ? 'ctx-ico-spin' : undefined}
                  />
                  <span>立即刷新</span>
                </button>
                {activeSkill && (
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ fontSize: 12 }}
                    onClick={() => setViewMode('detail')}
                  >
                    返回列表
                  </button>
                )}
              </div>
            </div>

            <section className="pm-section">
              <div className="setting-row" style={{ borderTop: 'none', padding: '2px 0 8px' }}>
                <div>
                  <div className="setting-row-title">
                    自动发现全局共享目录（<code className="mono">~/.agents/skills</code>）
                  </div>
                  <div className="setting-row-desc">
                    直接读取标准跨 Agent 技能目录，其他 Agent 更新或安装的技能会实时生效
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={skillsSettings.discoverUserGlobalDirs}
                  className={`quiet-switch${skillsSettings.discoverUserGlobalDirs ? ' on' : ''}`}
                  onClick={() =>
                    void updateSkillsSettings({
                      discoverUserGlobalDirs: !skillsSettings.discoverUserGlobalDirs,
                    })
                  }
                />
              </div>

              <div className="setting-row" style={{ padding: '8px 0 2px' }}>
                <div>
                  <div className="setting-row-title">
                    兼容其他 Agent 全局目录（<code className="mono">~/.claude/skills</code> / <code className="mono">~/.codex/skills</code>）
                  </div>
                  <div className="setting-row-desc">
                    按路径去重并跟随符号链接，避免同一技能在多个目录中重复出现
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  disabled={!skillsSettings.discoverUserGlobalDirs}
                  aria-checked={skillsSettings.discoverUserGlobalDirs && skillsSettings.discoverThirdPartyAgentDirs}
                  className={`quiet-switch${skillsSettings.discoverUserGlobalDirs && skillsSettings.discoverThirdPartyAgentDirs ? ' on' : ''}`}
                  onClick={() =>
                    void updateSkillsSettings({
                      discoverThirdPartyAgentDirs: !skillsSettings.discoverThirdPartyAgentDirs,
                    })
                  }
                />
              </div>
            </section>

            <section className="pm-section">
              <div className="pm-section-head">
                <span className="pm-step-title">当前生效的扫描路径（按覆盖优先级排列）</span>
              </div>
              <div className="skill-scan-list">
                {skillScanRoots.map((root) => (
                  <div key={`${root.kind}:${root.path}`} className="skill-scan-row">
                    <div className="skill-scan-meta">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span className="skill-scan-label">{root.label}</span>
                        <span className="provider-protocol-tag">
                          {root.scope === 'workspace'
                            ? '工作区'
                            : root.scope === 'managed'
                              ? '应用托管'
                              : '全局共享'}
                        </span>
                        <span className={`provider-protocol-tag${!root.enabled || !root.exists ? ' warn' : ''}`}>
                          {!root.enabled
                            ? '已停用'
                            : root.exists
                              ? `发现 ${root.skillCount} 个`
                              : '目录不存在'}
                        </span>
                      </div>
                      <div className="mono skill-scan-path truncate" title={root.path}>
                        {root.displayPath}
                      </div>
                    </div>
                    <div className="skill-scan-actions">
                      {root.exists && (
                        <button
                          type="button"
                          className="btn-ghost"
                          title="在文件管理器中打开"
                          style={{ fontSize: 12, padding: '4px 8px', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                          onClick={() => void handleOpenDirectory(root.path)}
                        >
                          <ExternalLink size={12} strokeWidth={1.6} />
                          <span>打开</span>
                        </button>
                      )}
                      {root.kind === 'custom' && (
                        <>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={root.enabled}
                            className={`quiet-switch${root.enabled ? ' on' : ''}`}
                            onClick={() =>
                              void updateSkillsSettings({
                                customScanDirs: skillsSettings.customScanDirs.map((d) =>
                                  d.path === root.path || d.path === root.displayPath
                                    ? { ...d, enabled: !d.enabled }
                                    : d
                                ),
                              })
                            }
                          />
                          <button
                            type="button"
                            className="btn-ghost"
                            title="移除自定义目录"
                            style={{ padding: '4px 6px' }}
                            onClick={() =>
                              void updateSkillsSettings({
                                customScanDirs: skillsSettings.customScanDirs.filter(
                                  (d) => d.path !== root.path && d.path !== root.displayPath
                                ),
                              })
                            }
                          >
                            <Trash2 size={12.5} strokeWidth={1.5} />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section className="pm-section">
              <div className="pm-section-head">
                <span className="pm-step-title">添加自定义扫描目录</span>
              </div>
              <div className="ext-inline-row">
                <input
                  type="text"
                  className="provider-input mono"
                  style={{ flex: 1 }}
                  placeholder="例如：~/my-skills 或 /opt/team-skills"
                  value={customDirDraft}
                  onChange={(e) => setCustomDirDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleAddCustomScanDir();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn-subtle"
                  onClick={async () => {
                    const picked = await pickSkillSource('directory');
                    if (picked) setCustomDirDraft(picked);
                  }}
                >
                  选择文件夹
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={!customDirDraft.trim() || busyAction !== null}
                  onClick={() => void handleAddCustomScanDir()}
                >
                  添加
                </button>
              </div>
            </section>
          </>
        ) : viewMode === 'install' || !activeSkill ? (
          <>
            <div className="pm-detail-header">
              <div className="pm-detail-title">
                <span className="ext-detail-icon">
                  <Download size={15} strokeWidth={1.5} />
                </span>
                <div style={{ minWidth: 0 }}>
                  <h4>安装或创建 Agent Skill</h4>
                  <span className="ext-detail-sub">
                    兼容标准 <code className="mono">SKILL.md</code> 格式；安装后可通过 <code className="mono">/slug</code> 显式调用或由 Agent 按需加载。
                  </span>
                </div>
              </div>
              {activeSkill && (
                <button
                  type="button"
                  className="btn-ghost"
                  style={{ fontSize: 12 }}
                  onClick={() => setViewMode('detail')}
                >
                  返回列表
                </button>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-start' }}>
              <GlisseSegmented<InstallTabMode>
                value={installMode}
                onChange={setInstallMode}
                options={[
                  { value: 'templates', label: '内置模板' },
                  { value: 'url', label: '链接 / GitHub' },
                  { value: 'local', label: '本地导入' },
                  { value: 'manual', label: '手动新建' },
                ]}
              />
            </div>

            {installMode === 'templates' && (
              <section className="pm-section">
                <div className="pm-section-head">
                  <span className="pm-step-title">精选离线模板（一键安装，支持后续更新）</span>
                </div>
                <div className="ext-card-grid">
                  {CURATED_SKILL_TEMPLATES.map((tpl) => {
                    const alreadyInstalled = installedSlugs.has(tpl.slug);
                    const isBusy = busyAction === `tpl:${tpl.id}`;
                    return (
                      <div key={tpl.id} className="ext-template-card">
                        <div className="ext-template-head">
                          <div style={{ minWidth: 0 }}>
                            <div className="ext-template-title truncate">{tpl.name}</div>
                            <span className="mono ext-template-slug">/{tpl.slug}</span>
                          </div>
                          <button
                            type="button"
                            className={alreadyInstalled ? 'btn-subtle' : 'btn-primary'}
                            disabled={busyAction !== null}
                            style={{ height: 28, padding: '0 10px', fontSize: 12, flexShrink: 0 }}
                            onClick={() => void handleInstallTemplate(tpl.id)}
                          >
                            {isBusy ? '安装中…' : alreadyInstalled ? '重装/更新' : '安装'}
                          </button>
                        </div>
                        <p className="ext-template-desc">{tpl.description}</p>
                        <div className="ext-tag-row">
                          {tpl.tags.map((tag) => (
                            <span key={tag} className="provider-protocol-tag">
                              {tag}
                            </span>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {installMode === 'url' && (
              <section className="pm-section">
                <div className="pm-section-head">
                  <span className="pm-step-title">
                    <Globe size={13.5} strokeWidth={1.6} />
                    从 GitHub 仓库或 SKILL.md 链接安装
                  </span>
                </div>
                <div className="provider-field">
                  <label>Skill URL（支持 GitHub 仓库 / 子目录 tree 链接 / raw SKILL.md 链接）</label>
                  <input
                    type="text"
                    className="provider-input mono"
                    placeholder="https://github.com/owner/repo/tree/main/skills/my-skill 或 https://.../SKILL.md"
                    value={urlDraft}
                    onChange={(e) => setUrlDraft(e.target.value)}
                  />
                </div>
                <div className="provider-field">
                  <label>自定义 /slug 标识（可选，留空自动推断）</label>
                  <input
                    type="text"
                    className="provider-input mono"
                    placeholder="例如：my-skill"
                    value={urlSlugDraft}
                    onChange={(e) => setUrlSlugDraft(e.target.value)}
                  />
                </div>
                <div className="ext-editor-actions">
                  <span className="ext-editor-hint">
                    安装后会记录源地址，后续可一键检查并拉取远程更新
                  </span>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={!urlDraft.trim() || busyAction !== null}
                    onClick={() => void handleInstallUrl()}
                  >
                    {busyAction === 'url' ? '正在拉取安装…' : '下载并安装'}
                  </button>
                </div>
              </section>
            )}

            {installMode === 'local' && (
              <section className="pm-section">
                <div className="pm-section-head">
                  <span className="pm-step-title">
                    <FolderOpen size={13.5} strokeWidth={1.6} />
                    从本地目录或 SKILL.md 文件导入
                  </span>
                </div>
                <div className="provider-field">
                  <label>本地路径（单个 Skill 目录、包含多个 Skill 子目录的父目录，或 .md 文件）</label>
                  <div className="ext-inline-row">
                    <input
                      type="text"
                      className="provider-input mono"
                      style={{ flex: 1 }}
                      placeholder="/path/to/my-skill 或 /path/to/skills-collection"
                      value={localPathDraft}
                      onChange={(e) => setLocalPathDraft(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn-subtle"
                      onClick={async () => {
                        const picked = await pickSkillSource('directory');
                        if (picked) setLocalPathDraft(picked);
                      }}
                    >
                      选择文件夹
                    </button>
                    <button
                      type="button"
                      className="btn-subtle"
                      onClick={async () => {
                        const picked = await pickSkillSource('file');
                        if (picked) setLocalPathDraft(picked);
                      }}
                    >
                      选文件
                    </button>
                  </div>
                </div>
                <div className="provider-field">
                  <label>自定义 /slug 标识（可选，单个导入时生效，留空使用目录或文件名）</label>
                  <input
                    type="text"
                    className="provider-input mono"
                    placeholder="例如：team-guidelines"
                    value={localSlugDraft}
                    onChange={(e) => setLocalSlugDraft(e.target.value)}
                  />
                </div>
                <div className="ext-editor-actions">
                  <span className="ext-editor-hint">
                    <code className="mono">~/.agents/skills/</code> 与项目根目录 <code className="mono">.agents/skills/</code> 会自动发现，无需手动复制导入
                  </span>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={!localPathDraft.trim() || busyAction !== null}
                    onClick={() => void handleInstallLocal()}
                  >
                    {busyAction === 'local' ? '正在导入…' : '导入并安装'}
                  </button>
                </div>
              </section>
            )}

            {installMode === 'manual' && (
              <section className="pm-section">
                <div className="pm-section-head">
                  <span className="pm-step-title">
                    <Sparkles size={13.5} strokeWidth={1.6} />
                    编写自定义 Skill
                  </span>
                </div>
                <div className="provider-field-grid">
                  <div className="provider-field">
                    <label>技能名称</label>
                    <input
                      type="text"
                      className="provider-input"
                      placeholder="例如：SQL 慢查询诊断"
                      value={manualName}
                      onChange={(e) => setManualName(e.target.value)}
                    />
                  </div>
                  <div className="provider-field">
                    <label>调用命令 /slug</label>
                    <input
                      type="text"
                      className="provider-input mono"
                      placeholder="例如：sql-tuning"
                      value={manualSlug}
                      onChange={(e) => setManualSlug(e.target.value)}
                    />
                  </div>
                </div>
                <div className="provider-field-grid">
                  <div className="provider-field">
                    <label>触发说明（Agent 依据此描述判断何时自动调用）</label>
                    <input
                      type="text"
                      className="provider-input"
                      placeholder="当用户分析 SQL 执行计划或排查慢查询时使用"
                      value={manualDesc}
                      onChange={(e) => setManualDesc(e.target.value)}
                    />
                  </div>
                  <div className="provider-field">
                    <label>标签（逗号分隔，可选）</label>
                    <input
                      type="text"
                      className="provider-input"
                      placeholder="database, performance"
                      value={manualTags}
                      onChange={(e) => setManualTags(e.target.value)}
                    />
                  </div>
                </div>
                <div className="provider-field">
                  <label>指令正文（Markdown）</label>
                  <textarea
                    className="quiet-prompt-editor mono"
                    rows={8}
                    placeholder={`# 执行步骤\n\n1. 先要求用户提供 EXPLAIN ANALYZE 输出与表索引定义\n2. 识别全表扫描、回表与索引失效原因\n3. 给出最小代价的索引优化建议`}
                    value={manualBody}
                    onChange={(e) => setManualBody(e.target.value)}
                  />
                </div>
                <div className="ext-editor-actions">
                  <span className="ext-editor-hint">
                    将生成标准 <code className="mono">SKILL.md</code> 保存到本地托管目录
                  </span>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={!manualName.trim() || !manualBody.trim() || busyAction !== null}
                    onClick={() => void handleCreateManual()}
                  >
                    {busyAction === 'manual' ? '创建中…' : '创建 Skill'}
                  </button>
                </div>
              </section>
            )}
          </>
        ) : (
          <>
            <div className="pm-detail-header">
              <div className="pm-detail-title">
                <span className="ext-detail-icon">
                  <BookOpen size={15} strokeWidth={1.5} />
                </span>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <h4>{activeSkill.name}</h4>
                    <span className="provider-protocol-tag">/{activeSkill.slug}</span>
                    {activeSkill.version && (
                      <span className="provider-protocol-tag">v{activeSkill.version}</span>
                    )}
                    <span className="provider-protocol-tag">
                      {activeSkill.sourceLabel || SOURCE_LABELS[activeSkill.sourceType]}
                    </span>
                  </div>
                  <span className="ext-detail-sub">{activeSkill.description}</span>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                <button
                  type="button"
                  role="switch"
                  aria-checked={activeSkill.enabled}
                  title={activeSkill.enabled ? '禁用此 Skill' : '启用此 Skill'}
                  className={`quiet-switch${activeSkill.enabled ? ' on' : ''}`}
                  onClick={() => void setSkillConfig(activeSkill.id, { enabled: !activeSkill.enabled })}
                />
                <button
                  type="button"
                  className="btn-subtle"
                  disabled={!activeSkill.enabled}
                  style={{ height: 28, padding: '0 10px', fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                  title={
                    activeSkill.enabled
                      ? '关闭设置并在输入框插入 /slug 立即使用'
                      : '启用此 Skill 后可在对话中直接调用'
                  }
                  onClick={() => insertSkillIntoComposer(activeSkill.slug)}
                >
                  <Play size={11.5} strokeWidth={1.8} />
                  <span>使用</span>
                </button>
              </div>
            </div>

            {/* Activation & Actions Bar */}
            <section className="pm-section">
              <div className="setting-row" style={{ borderTop: 'none', padding: '2px 0 8px' }}>
                <div>
                  <div className="setting-row-title">加载策略</div>
                  <div className="setting-row-desc">
                    「按需调用」仅向模型暴露简要索引，匹配时通过 <code className="mono">use_skill</code> 加载；「始终生效」每轮自动注入完整指令
                  </div>
                </div>
                <GlisseSegmented<SkillActivationMode>
                  value={activeSkill.activationMode}
                  onChange={(activationMode) =>
                    void setSkillConfig(activeSkill.id, { activationMode })
                  }
                  options={[
                    { value: 'on_demand', label: '按需调用' },
                    { value: 'always', label: '始终生效' },
                  ]}
                />
              </div>

              <div className="ext-meta-bar">
                <div className="ext-meta-items">
                  <span className="mono">
                    更新：{formatShortDate(activeSkill.updatedAt)}
                  </span>
                  <span className="mono">
                    ~{estimateTextTokens(activeSkill.instructions)} tokens
                  </span>
                  {activeSkill.sourceLocation && (
                    <span className="mono truncate" title={activeSkill.sourceLocation} style={{ maxWidth: 230 }}>
                      源：{activeSkill.sourceLocation}
                    </span>
                  )}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                    title={activeSkill.installDir}
                    onClick={() => void handleOpenDirectory(activeSkill.installDir)}
                  >
                    <ExternalLink size={12} strokeWidth={1.6} />
                    <span>打开目录</span>
                  </button>
                  {canUpdateSelected && (
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={busyAction !== null}
                      style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                      onClick={() => void handleUpdateOne(activeSkill)}
                    >
                      <RefreshCw
                        size={12}
                        strokeWidth={1.6}
                        className={busyAction === `upd:${activeSkill.id}` ? 'ctx-ico-spin' : undefined}
                      />
                      <span>检查更新</span>
                    </button>
                  )}

                  {activeSkill.scope === 'managed' && (
                    confirmDeleteId === activeSkill.id ? (
                      <>
                        <button
                          type="button"
                          className="btn-danger-subtle"
                          disabled={busyAction !== null}
                          onClick={() => void handleDeleteSkill(activeSkill)}
                        >
                          确认卸载
                        </button>
                        <button
                          type="button"
                          className="btn-ghost"
                          style={{ fontSize: 12 }}
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn-ghost"
                        style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                        onClick={() => setConfirmDeleteId(activeSkill.id)}
                      >
                        <Trash2 size={12.5} strokeWidth={1.5} />
                        <span>卸载</span>
                      </button>
                    )
                  )}
                </div>
              </div>

              {activeSkill.companionFiles.length > 0 && (
                <div className="ext-tag-row" style={{ marginTop: 4 }}>
                  {activeSkill.companionFiles.map((f) => (
                    <span key={f} className="provider-protocol-tag" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <FileCode2 size={11} strokeWidth={1.5} />
                      {f}
                    </span>
                  ))}
                </div>
              )}
            </section>

            {/* SKILL.md Editor */}
            <section className="pm-section">
              <div className="pm-section-head">
                <span className="pm-step-title">
                  SKILL.md{' '}
                  {activeSkill.scope === 'workspace'
                    ? '（工作区只读）'
                    : activeSkill.scope === 'user'
                      ? '（全局共享只读）'
                      : '内容编辑'}
                </span>
                <span className="mono ext-token-count">
                  在输入框键入 /{activeSkill.slug} 可直接调用
                </span>
              </div>

              <textarea
                className="quiet-prompt-editor mono"
                rows={10}
                readOnly={activeSkill.readOnly}
                value={markdownDraft}
                onChange={(e) => setMarkdownDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (!activeSkill.readOnly && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                    e.preventDefault();
                    void handleSaveMarkdown();
                  }
                }}
              />

              {!activeSkill.readOnly ? (
                <div className="ext-editor-actions">
                  <span className="ext-editor-hint">
                    支持 YAML Frontmatter（name / description / version / tags）与 Markdown 正文
                  </span>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={!markdownDirty || busyAction !== null}
                    onClick={() => void handleSaveMarkdown()}
                  >
                    {busyAction === 'save' ? '保存中…' : '保存 SKILL.md'}
                  </button>
                </div>
              ) : (
                <div className="ext-editor-actions">
                  <span className="ext-editor-hint mono truncate" title={activeSkill.installDir}>
                    来源目录：{activeSkill.installDir}
                  </span>
                </div>
              )}
            </section>
          </>
        )}
        </div>
        <div className="pm-scroll-fade top detail" aria-hidden="true" />
        <div className="pm-scroll-fade bottom detail" aria-hidden="true" />
      </div>
    </div>
  );
}
