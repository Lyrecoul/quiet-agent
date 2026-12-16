import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Code2,
  KeyRound,
  Plug,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  Terminal,
  Trash2,
  Unplug,
  Wrench,
} from 'lucide-react';
import {
  DEFAULT_MCP_TIMEOUT_MS,
  formatMcpErrorMessage,
  isSensitiveKeyName,
  sanitizeMcpSlug,
  type McpServerSnapshot,
  type McpTransportType,
  type SaveMcpServerInput,
  type ToolRiskLevel,
} from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { useSmoothWheelScroll } from '../hooks/useQuietScroll';
import { GlisseSegmented } from './GlisseSegmented';

interface KvRow {
  id: string;
  key: string;
  value: string;
  secret: boolean;
  hasStoredSecret?: boolean;
}

type AddMode = 'form' | 'json';

const TRANSPORT_LABELS: Record<McpTransportType, string> = {
  stdio: 'stdio',
  'streamable-http': 'Streamable HTTP',
  sse: 'SSE',
};

const RISK_LABELS: Record<ToolRiskLevel, { label: string; cls: string }> = {
  interactive: { label: '界面交互', cls: '' },
  read: { label: '只读', cls: '' },
  write: { label: '写入', cls: '' },
  command_safe: { label: '安全命令', cls: '' },
  command_sensitive: { label: '高敏感', cls: 'warn' },
  network: { label: '外部网络', cls: '' },
};

function makeRowId(): string {
  return `kv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

function buildKvRowsFromConfig(
  plainMap: Record<string, string> | undefined,
  secretKeys: string[] | undefined
): KvRow[] {
  const rows: KvRow[] = [];
  if (plainMap) {
    for (const [k, v] of Object.entries(plainMap)) {
      rows.push({ id: makeRowId(), key: k, value: v, secret: false });
    }
  }
  if (secretKeys) {
    for (const k of secretKeys) {
      rows.push({
        id: makeRowId(),
        key: k,
        value: '',
        secret: true,
        hasStoredSecret: true,
      });
    }
  }
  return rows;
}

function splitArgsString(raw: string): string[] {
  const result: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        result.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) result.push(cur);
  return result;
}

function formatArgsString(args?: string[]): string {
  if (!args || args.length === 0) return '';
  return args
    .map((a) => (/\s/.test(a) ? JSON.stringify(a) : a))
    .join(' ');
}

function packKvRows(
  rows: KvRow[],
  prevSecretKeys: string[] = []
): {
  plain: Record<string, string>;
  secrets: Record<string, string | null>;
} {
  const plain: Record<string, string> = {};
  const secrets: Record<string, string | null> = {};
  const retainedSecretKeys = new Set<string>();

  for (const row of rows) {
    const key = row.key.trim();
    if (!key) continue;
    if (row.secret) {
      retainedSecretKeys.add(key);
      if (row.value.trim().length > 0) {
        secrets[key] = row.value.trim();
      }
    } else {
      plain[key] = row.value;
    }
  }

  for (const oldKey of prevSecretKeys) {
    if (!retainedSecretKeys.has(oldKey)) {
      secrets[oldKey] = null;
    }
  }

  return { plain, secrets };
}

export function McpSettingsTab({ settingsOpen }: { settingsOpen: boolean }) {
  const mcpServers = useAppStore((s) => s.mcpServers);
  const refreshMcpServers = useAppStore((s) => s.refreshMcpServers);
  const saveMcpServer = useAppStore((s) => s.saveMcpServer);
  const deleteMcpServer = useAppStore((s) => s.deleteMcpServer);
  const connectMcpServer = useAppStore((s) => s.connectMcpServer);
  const disconnectMcpServer = useAppStore((s) => s.disconnectMcpServer);
  const refreshMcpTools = useAppStore((s) => s.refreshMcpTools);
  const setMcpToolEnabled = useAppStore((s) => s.setMcpToolEnabled);
  const importMcpServersJson = useAppStore((s) => s.importMcpServersJson);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filterText, setFilterText] = useState('');
  const [toolFilter, setToolFilter] = useState('');
  const [addingView, setAddingView] = useState(false);
  const [addMode, setAddMode] = useState<AddMode>('form');
  const [jsonDraft, setJsonDraft] = useState('');

  // Editable form state (shared cleanly between selected server and new server)
  const [nameDraft, setNameDraft] = useState('');
  const [slugDraft, setSlugDraft] = useState('');
  const [transportDraft, setTransportDraft] = useState<McpTransportType>('stdio');
  const [enabledDraft, setEnabledDraft] = useState(true);
  const [autoConnectDraft, setAutoConnectDraft] = useState(true);
  const [availableInChatDraft, setAvailableInChatDraft] = useState(true);
  const [timeoutSecDraft, setTimeoutSecDraft] = useState('30');
  const [commandDraft, setCommandDraft] = useState('');
  const [argsDraft, setArgsDraft] = useState('');
  const [cwdDraft, setCwdDraft] = useState('');
  const [urlDraft, setUrlDraft] = useState('');
  const [kvRows, setKvRows] = useState<KvRow[]>([]);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const lastNoticeRef = useRef<{ ok: boolean; text: string } | null>(null);
  if (notice) lastNoticeRef.current = notice;
  const displayedNotice = notice ?? lastNoticeRef.current;
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);

  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const detailScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (settingsOpen) {
      void refreshMcpServers();
    }
  }, [settingsOpen, refreshMcpServers]);

  useSmoothWheelScroll(listScrollRef, {
    isSidebarFade: true,
    rebindKey: `mcp-list-${settingsOpen}-${mcpServers.length}-${filterText}`,
  });
  useSmoothWheelScroll(detailScrollRef, {
    isSidebarFade: true,
    rebindKey: `mcp-detail-${settingsOpen}-${addingView}-${addMode}-${selectedId}`,
  });

  const filteredServers = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return mcpServers;
    return mcpServers.filter(
      (s) =>
        s.config.name.toLowerCase().includes(q) ||
        s.config.slug.toLowerCase().includes(q) ||
        s.config.transport.toLowerCase().includes(q)
    );
  }, [mcpServers, filterText]);

  const activeSnap: McpServerSnapshot | null = useMemo(() => {
    if (selectedId) {
      const found = mcpServers.find((s) => s.config.id === selectedId);
      if (found) return found;
    }
    return mcpServers[0] ?? null;
  }, [mcpServers, selectedId]);

  const runtimeError = useMemo(() => {
    if (!activeSnap?.runtime.lastError) return null;
    return formatMcpErrorMessage(activeSnap.runtime.lastError, {
      url: activeSnap.config.url,
      command: activeSnap.config.command,
      timeoutMs: activeSnap.config.timeoutMs,
    });
  }, [
    activeSnap?.runtime.lastError,
    activeSnap?.config.url,
    activeSnap?.config.command,
    activeSnap?.config.timeoutMs,
  ]);

  const lastRuntimeErrorRef = useRef<{ serverId: string; text: string } | null>(null);
  if (activeSnap && runtimeError) {
    lastRuntimeErrorRef.current = { serverId: activeSnap.config.id, text: runtimeError };
  } else if (activeSnap && lastRuntimeErrorRef.current?.serverId !== activeSnap.config.id) {
    lastRuntimeErrorRef.current = null;
  }
  const displayedRuntimeError =
    runtimeError ??
    (activeSnap && lastRuntimeErrorRef.current?.serverId === activeSnap.config.id
      ? lastRuntimeErrorRef.current.text
      : null);

  const showTopNotice = Boolean(
    notice &&
      !(
        !addingView &&
        activeSnap &&
        !notice.ok &&
        runtimeError &&
        notice.text === runtimeError
      )
  );

  const loadConfigIntoForm = (snap: McpServerSnapshot) => {
    const cfg = snap.config;
    setNameDraft(cfg.name);
    setSlugDraft(cfg.slug);
    setTransportDraft(cfg.transport);
    setEnabledDraft(cfg.enabled);
    setAutoConnectDraft(cfg.autoConnect);
    setAvailableInChatDraft(cfg.availableInChat);
    setTimeoutSecDraft(String(Math.round((cfg.timeoutMs || DEFAULT_MCP_TIMEOUT_MS) / 1000)));
    setCommandDraft(cfg.command ?? '');
    setArgsDraft(formatArgsString(cfg.args));
    setCwdDraft(cfg.cwd ?? '');
    setUrlDraft(cfg.url ?? '');
    setKvRows(
      cfg.transport === 'stdio'
        ? buildKvRowsFromConfig(cfg.env, cfg.secretEnvKeys)
        : buildKvRowsFromConfig(cfg.headers, cfg.secretHeaderKeys)
    );
    setConfirmDeleteId(null);
    setToolFilter('');
    setLogsOpen(snap.runtime.status === 'error');
  };

  useEffect(() => {
    if (!addingView && activeSnap) {
      loadConfigIntoForm(activeSnap);
    }
  }, [addingView, activeSnap?.config.id, activeSnap?.config.updatedAt]);

  const resetNewForm = () => {
    setNameDraft('');
    setSlugDraft('');
    setTransportDraft('stdio');
    setEnabledDraft(true);
    setAutoConnectDraft(true);
    setAvailableInChatDraft(true);
    setTimeoutSecDraft('30');
    setCommandDraft('');
    setArgsDraft('');
    setCwdDraft('');
    setUrlDraft('');
    setKvRows([]);
    setNotice(null);
  };

  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) {
        clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  const flashNotice = (ok: boolean, text: string) => {
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setNotice({ ok, text });
    if (ok) {
      noticeTimerRef.current = setTimeout(() => {
        noticeTimerRef.current = null;
        setNotice((cur) => (cur?.text === text ? null : cur));
      }, 2800);
    }
  };

  const buildInputFromForm = (editingConfig?: McpServerSnapshot['config']): SaveMcpServerInput => {
    const timeoutMs = Math.max(
      3_000,
      Math.min(180_000, Math.round((Number(timeoutSecDraft) || 30) * 1000))
    );
    const prevSecretKeys =
      transportDraft === 'stdio'
        ? editingConfig?.secretEnvKeys ?? []
        : editingConfig?.secretHeaderKeys ?? [];
    const { plain, secrets } = packKvRows(kvRows, prevSecretKeys);

    return {
      id: editingConfig?.id,
      name: nameDraft.trim() || 'MCP Server',
      slug: sanitizeMcpSlug(slugDraft.trim() || nameDraft),
      transport: transportDraft,
      enabled: enabledDraft,
      autoConnect: autoConnectDraft,
      availableInChat: availableInChatDraft,
      timeoutMs,
      command: transportDraft === 'stdio' ? commandDraft.trim() : undefined,
      args: transportDraft === 'stdio' ? splitArgsString(argsDraft) : undefined,
      cwd: transportDraft === 'stdio' ? cwdDraft.trim() || undefined : undefined,
      env: transportDraft === 'stdio' ? plain : undefined,
      secretEnv: transportDraft === 'stdio' ? secrets : undefined,
      url: transportDraft !== 'stdio' ? urlDraft.trim() : undefined,
      headers: transportDraft !== 'stdio' ? plain : undefined,
      secretHeaders: transportDraft !== 'stdio' ? secrets : undefined,
      disabledTools: editingConfig?.disabledTools ?? [],
    };
  };

  const canSaveForm =
    Boolean(nameDraft.trim()) &&
    (transportDraft === 'stdio' ? Boolean(commandDraft.trim()) : Boolean(urlDraft.trim()));

  const handleSave = async (connectAfter: boolean) => {
    if (!canSaveForm || busyAction) return;
    setBusyAction(connectAfter ? 'save-connect' : 'save');
    setNotice(null);
    try {
      const editingCfg = addingView ? undefined : activeSnap?.config;
      const input = buildInputFromForm(editingCfg);
      const res = await saveMcpServer(input, { connect: connectAfter });
      if (res.snapshot) {
        setSelectedId(res.snapshot.config.id);
        setAddingView(false);
        if (res.snapshot.runtime.status === 'error') {
          setLogsOpen(true);
        }
      }
      if (res.ok || !res.snapshot?.runtime.lastError) {
        flashNotice(
          res.ok,
          res.ok
            ? res.message
            : formatMcpErrorMessage(res.message, {
                url: input.url,
                command: input.command,
                timeoutMs: input.timeoutMs,
              })
        );
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleEnabled = async (snap: McpServerSnapshot) => {
    if (busyAction) return;
    const nextEnabled = !snap.config.enabled;
    setBusyAction(`toggle:${snap.config.id}`);
    setNotice(null);
    try {
      const res = await saveMcpServer(
        {
          id: snap.config.id,
          name: snap.config.name,
          slug: snap.config.slug,
          transport: snap.config.transport,
          enabled: nextEnabled,
          autoConnect: snap.config.autoConnect,
          availableInChat: snap.config.availableInChat,
          timeoutMs: snap.config.timeoutMs,
          command: snap.config.command,
          args: snap.config.args,
          cwd: snap.config.cwd,
          env: snap.config.env,
          url: snap.config.url,
          headers: snap.config.headers,
          disabledTools: snap.config.disabledTools,
        },
        { connect: nextEnabled }
      );
      if (!res.ok) {
        if (res.snapshot?.runtime.status === 'error') {
          setLogsOpen(true);
        }
        if (!res.snapshot?.runtime.lastError) {
          flashNotice(
            false,
            formatMcpErrorMessage(res.message, {
              url: snap.config.url,
              command: snap.config.command,
              timeoutMs: snap.config.timeoutMs,
            })
          );
        }
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleConnectToggle = async (snap: McpServerSnapshot) => {
    if (busyAction) return;
    const isConnected = snap.runtime.status === 'connected';
    setBusyAction(isConnected ? 'disconnect' : 'connect');
    setNotice(null);
    try {
      const res = isConnected
        ? await disconnectMcpServer(snap.config.id)
        : await connectMcpServer(snap.config.id);
      if (res.ok) {
        flashNotice(true, res.message);
      } else {
        setLogsOpen(true);
        if (!res.snapshot?.runtime.lastError) {
          flashNotice(
            false,
            formatMcpErrorMessage(res.message, {
              url: snap.config.url,
              command: snap.config.command,
              timeoutMs: snap.config.timeoutMs,
            })
          );
        }
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleRefreshTools = async (snap: McpServerSnapshot) => {
    if (busyAction) return;
    setBusyAction('refresh');
    setNotice(null);
    try {
      const res = await refreshMcpTools(snap.config.id);
      if (res.ok || !res.snapshot?.runtime.lastError) {
        flashNotice(
          res.ok,
          res.ok
            ? res.message
            : formatMcpErrorMessage(res.message, {
                url: snap.config.url,
                command: snap.config.command,
                timeoutMs: snap.config.timeoutMs,
              })
        );
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleDelete = async (serverId: string) => {
    if (busyAction) return;
    setBusyAction('delete');
    setNotice(null);
    try {
      const res = await deleteMcpServer(serverId);
      flashNotice(res.ok, res.message);
      setConfirmDeleteId(null);
      if (selectedId === serverId) setSelectedId(null);
    } finally {
      setBusyAction(null);
    }
  };

  const handleImportJson = async () => {
    if (!jsonDraft.trim() || busyAction) return;
    setBusyAction('import');
    setNotice(null);
    try {
      const res = await importMcpServersJson(jsonDraft);
      flashNotice(res.ok, res.message);
      if (res.ok) {
        setJsonDraft('');
        const last = res.snapshots[res.snapshots.length - 1];
        if (last) setSelectedId(last.config.id);
        setAddingView(false);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const connectedCount = useMemo(
    () => mcpServers.filter((s) => s.runtime.status === 'connected').length,
    [mcpServers]
  );

  const filteredTools = useMemo(() => {
    if (!activeSnap) return [];
    const q = toolFilter.trim().toLowerCase();
    if (!q) return activeSnap.runtime.tools;
    return activeSnap.runtime.tools.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q)
    );
  }, [activeSnap, toolFilter]);

  const disabledToolSet = useMemo(
    () => new Set(activeSnap?.config.disabledTools ?? []),
    [activeSnap?.config.disabledTools]
  );

  const renderKvEditor = (isStdio: boolean) => (
    <div className="mcp-kv-block">
      <div className="pm-section-head">
        <span className="pm-step-title" style={{ fontSize: 12 }}>
          {isStdio ? '环境变量（Env）' : '请求头（HTTP Headers）'}
        </span>
        <button
          type="button"
          className="btn-ghost"
          style={{ fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 4 }}
          onClick={() =>
            setKvRows((prev) => [
              ...prev,
              { id: makeRowId(), key: '', value: '', secret: !isStdio },
            ])
          }
        >
          <Plus size={12} strokeWidth={1.7} />
          <span>{isStdio ? '添加环境变量' : '添加 Header'}</span>
        </button>
      </div>

      {kvRows.length === 0 ? (
        <div className="rules-empty-hint">
          {isStdio
            ? '暂无自定义环境变量。标记为钥匙图标的条目将经系统钥匙串加密保存。'
            : '暂无自定义请求头。可添加如 Authorization: Bearer ...（自动加密存储）。'}
        </div>
      ) : (
        <div className="mcp-kv-list">
          {kvRows.map((row) => (
            <div key={row.id} className="mcp-kv-row">
              <input
                type="text"
                className="provider-input mono"
                style={{ width: 156, flexShrink: 0 }}
                placeholder={isStdio ? 'GITHUB_TOKEN' : 'Authorization'}
                value={row.key}
                onChange={(e) => {
                  const nextKey = e.target.value;
                  setKvRows((prev) =>
                    prev.map((r) =>
                      r.id === row.id
                        ? {
                            ...r,
                            key: nextKey,
                            secret: r.hasStoredSecret ? true : r.secret || isSensitiveKeyName(nextKey),
                          }
                        : r
                    )
                  );
                }}
              />
              <input
                type={row.secret ? 'password' : 'text'}
                className="provider-input mono"
                style={{ flex: 1, minWidth: 0 }}
                placeholder={
                  row.hasStoredSecret
                    ? '已加密存储（留空保持不变）'
                    : isStdio
                      ? '变量值'
                      : 'Bearer xxx'
                }
                value={row.value}
                onChange={(e) =>
                  setKvRows((prev) =>
                    prev.map((r) => (r.id === row.id ? { ...r, value: e.target.value } : r))
                  )
                }
              />
              <button
                type="button"
                className={`icon-btn mcp-secret-btn${row.secret ? ' active' : ''}`}
                title={row.secret ? '加密存储（系统钥匙串）' : '明文保存，点击切换为加密'}
                onClick={() =>
                  setKvRows((prev) =>
                    prev.map((r) => (r.id === row.id ? { ...r, secret: !r.secret } : r))
                  )
                }
              >
                <KeyRound size={12.5} strokeWidth={1.6} />
              </button>
              <button
                type="button"
                className="icon-btn"
                style={{ width: 26, height: 26 }}
                title="移除此项"
                onClick={() => setKvRows((prev) => prev.filter((r) => r.id !== row.id))}
              >
                <Trash2 size={12.5} strokeWidth={1.5} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const renderFormFields = () => (
    <>
      <div className="provider-field-grid">
        <div className="provider-field">
          <label>服务器名称</label>
          <input
            type="text"
            className="provider-input"
            placeholder="例如：GitHub / Context7"
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
          />
        </div>
        <div className="provider-field">
          <label>工具命名空间（slug）</label>
          <input
            type="text"
            className="provider-input mono"
            placeholder="自动生成，如 context7"
            value={slugDraft}
            onChange={(e) => setSlugDraft(e.target.value)}
          />
        </div>
      </div>

      <div className="setting-row" style={{ padding: '10px 0' }}>
        <div>
          <div className="setting-row-title">传输协议（Transport）</div>
          <div className="setting-row-desc">
            本地命令行服务选 <code className="mono">stdio</code>；远程服务优先选 <code className="mono">Streamable HTTP</code>
          </div>
        </div>
        <GlisseSegmented<McpTransportType>
          value={transportDraft}
          onChange={(t) => {
            setTransportDraft(t);
            setKvRows([]);
          }}
          options={[
            { value: 'stdio', label: 'stdio' },
            { value: 'streamable-http', label: 'HTTP' },
            { value: 'sse', label: 'SSE' },
          ]}
        />
      </div>

      {transportDraft === 'stdio' ? (
        <>
          <div className="provider-field-grid">
            <div className="provider-field">
              <label>启动命令（Command）</label>
              <input
                type="text"
                className="provider-input mono"
                placeholder="npx / uvx / node / python3"
                value={commandDraft}
                onChange={(e) => setCommandDraft(e.target.value)}
              />
            </div>
            <div className="provider-field">
              <label>工作目录（可选）</label>
              <input
                type="text"
                className="provider-input mono"
                placeholder="留空继承默认目录"
                value={cwdDraft}
                onChange={(e) => setCwdDraft(e.target.value)}
              />
            </div>
          </div>
          <div className="provider-field">
            <label>命令行参数（Args，空格分隔，含空格参数用引号包裹）</label>
            <input
              type="text"
              className="provider-input mono"
              placeholder="-y @modelcontextprotocol/server-memory"
              value={argsDraft}
              onChange={(e) => setArgsDraft(e.target.value)}
            />
          </div>
          {renderKvEditor(true)}
        </>
      ) : (
        <>
          <div className="provider-field">
            <label>服务器端点 URL</label>
            <input
              type="text"
              className="provider-input mono"
              placeholder={
                transportDraft === 'sse'
                  ? 'http://localhost:3001/sse'
                  : 'https://mcp.example.com/mcp'
              }
              value={urlDraft}
              onChange={(e) => setUrlDraft(e.target.value)}
            />
          </div>
          {renderKvEditor(false)}
        </>
      )}

      <div className="setting-row" style={{ padding: '10px 0' }}>
        <div>
          <div className="setting-row-title">启动时自动连接</div>
          <div className="setting-row-desc">打开 Quiet Agent 时在后台自动握手并同步工具</div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={autoConnectDraft}
          className={`quiet-switch${autoConnectDraft ? ' on' : ''}`}
          onClick={() => setAutoConnectDraft((v) => !v)}
        />
      </div>

      <div className="setting-row" style={{ padding: '10px 0' }}>
        <div>
          <div className="setting-row-title">在「自由对话」模式中可用</div>
          <div className="setting-row-desc">
            关闭后仅在「自主任务」模式挂载该服务器工具；所有 MCP 调用仍受权限治理保护
          </div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={availableInChatDraft}
          className={`quiet-switch${availableInChatDraft ? ' on' : ''}`}
          onClick={() => setAvailableInChatDraft((v) => !v)}
        />
      </div>

      <div className="setting-row" style={{ padding: '10px 0' }}>
        <div>
          <div className="setting-row-title">请求超时（秒）</div>
          <div className="setting-row-desc">连接握手与单次工具调用的最长等待时间（3–180 秒）</div>
        </div>
        <input
          type="number"
          min={3}
          max={180}
          className="provider-input mono"
          style={{ width: 84, textAlign: 'center' }}
          value={timeoutSecDraft}
          onChange={(e) => setTimeoutSecDraft(e.target.value)}
        />
      </div>
    </>
  );

  return (
    <div className="pm-layout">
      {/* Left Column: MCP Servers List */}
      <div className="pm-list-col">
        <div className="pm-list-head">
          <span>MCP 服务器</span>
          <span className="mono">
            {connectedCount}/{mcpServers.length} 在线
          </span>
        </div>

        <div className="search-list-filter">
          <Search size={12.5} strokeWidth={1.6} />
          <input
            type="text"
            className="provider-input"
            placeholder="筛选 MCP 服务器…"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
          />
        </div>

        <div className="pm-list-scroll-wrap">
          <div className="pm-list-scroll" ref={listScrollRef}>
            {filteredServers.length === 0 ? (
              <div className="ext-empty-list">
                {mcpServers.length === 0
                  ? '尚未配置 MCP 服务器。点击下方按钮添加或粘贴 mcpServers JSON。'
                  : '无匹配的 MCP 服务器'}
              </div>
            ) : (
              filteredServers.map((snap) => {
                const selected = !addingView && activeSnap?.config.id === snap.config.id;
                const status = snap.runtime.status;
                const dotClass =
                  status === 'connected'
                    ? 'ready'
                    : status === 'connecting'
                      ? 'connecting'
                      : status === 'error'
                        ? 'err'
                        : '';
                return (
                  <button
                    key={snap.config.id}
                    type="button"
                    className={`pm-provider-item${selected ? ' active' : ''}`}
                    onClick={() => {
                      setAddingView(false);
                      setSelectedId(snap.config.id);
                      setNotice(null);
                      if (detailScrollRef.current) detailScrollRef.current.scrollTop = 0;
                    }}
                  >
                    <div className="pm-provider-left">
                      <span className="ext-list-icon">
                        <Plug size={13.5} strokeWidth={1.5} />
                      </span>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="pm-provider-name truncate">{snap.config.name}</div>
                        <div className="pm-provider-sub truncate">
                          {status === 'connected'
                            ? `${snap.runtime.tools.length} 工具 · ${TRANSPORT_LABELS[snap.config.transport]}`
                            : status === 'connecting'
                              ? '连接中…'
                              : status === 'error'
                                ? '连接异常'
                                : TRANSPORT_LABELS[snap.config.transport]}
                        </div>
                      </div>
                    </div>
                    <span className={`pm-status-dot ${dotClass}`} />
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
              resetNewForm();
              setAddMode('form');
              setAddingView(true);
            }}
          >
            <Plus size={13.5} strokeWidth={1.8} />
            <span>添加 MCP 服务器</span>
          </button>
          <button
            type="button"
            className="btn-ghost pm-add-btn"
            style={{ fontSize: 12 }}
            onClick={() => {
              setAddMode('json');
              setAddingView(true);
              setNotice(null);
            }}
          >
            <Code2 size={12.5} strokeWidth={1.6} />
            <span>导入 mcpServers JSON</span>
          </button>
        </div>
      </div>

      {/* Right Column: Add / Import Wizard OR Selected Server Detail */}
      <div className="pm-detail-scroll-wrap">
        <div className="pm-detail-col" ref={detailScrollRef}>
          <div className={`ext-notice-collapse${showTopNotice ? ' open' : ''}`} aria-hidden={!showTopNotice}>
            <div className="ext-notice-inner">
              {displayedNotice && (
                <div className={`ext-callout ${displayedNotice.ok ? 'info' : 'err'}`}>
                  {displayedNotice.ok ? (
                    <Check size={14} strokeWidth={2} style={{ color: 'var(--status-success)', flexShrink: 0, marginTop: 1 }} />
                  ) : (
                    <AlertTriangle size={14} strokeWidth={1.6} style={{ flexShrink: 0, marginTop: 1 }} />
                  )}
                  <span>{displayedNotice.text}</span>
                </div>
              )}
            </div>
          </div>

          {addingView || !activeSnap ? (
            <>
              <div className="pm-detail-header">
                <div className="pm-detail-title">
                  <span className="ext-detail-icon">
                    <PlugZap size={15} strokeWidth={1.5} />
                  </span>
                  <div style={{ minWidth: 0 }}>
                    <h4>添加 MCP 服务器</h4>
                    <span className="ext-detail-sub">
                      接入 Model Context Protocol 外部工具与数据源，支持 <code className="mono">stdio</code>、<code className="mono">Streamable HTTP</code> 与 <code className="mono">SSE</code>。
                    </span>
                  </div>
                </div>
                {activeSnap && (
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ fontSize: 12 }}
                    onClick={() => setAddingView(false)}
                  >
                    返回列表
                  </button>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center' }}>
                <GlisseSegmented<AddMode>
                  value={addMode}
                  onChange={setAddMode}
                  options={[
                    { value: 'form', label: '手动配置' },
                    { value: 'json', label: '粘贴 JSON 导入' },
                  ]}
                />
              </div>

              {addMode === 'form' ? (
                <section className="pm-section">
                  <div className="pm-section-head">
                    <span className="pm-step-title">连接参数</span>
                  </div>
                  {renderFormFields()}
                  <div className="ext-editor-actions" style={{ marginTop: 4 }}>
                    <span className="ext-editor-hint">
                      敏感环境变量与 Header 自动使用系统钥匙串加密保存
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <button
                        type="button"
                        className="btn-subtle"
                        disabled={!canSaveForm || busyAction !== null}
                        onClick={() => void handleSave(false)}
                      >
                        仅保存
                      </button>
                      <button
                        type="button"
                        className="btn-primary"
                        disabled={!canSaveForm || busyAction !== null}
                        onClick={() => void handleSave(true)}
                      >
                        {busyAction === 'save-connect' ? '正在连接…' : '创建并连接'}
                      </button>
                    </div>
                  </div>
                </section>
              ) : (
              <section className="pm-section">
                <div className="pm-section-head">
                  <span className="pm-step-title">粘贴标准 mcpServers JSON 配置</span>
                </div>
                <textarea
                  className="quiet-prompt-editor mono"
                  rows={11}
                  placeholder={`{\n  "mcpServers": {\n    "memory": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-memory"]\n    },\n    "context7": {\n      "url": "https://mcp.context7.com/mcp"\n    }\n  }\n}`}
                  value={jsonDraft}
                  onChange={(e) => setJsonDraft(e.target.value)}
                />
                <div className="ext-editor-actions">
                  <span className="ext-editor-hint">
                    兼容 Claude Desktop / Cursor 格式；含 <code className="mono">TOKEN / KEY / AUTH</code> 的键会自动加密
                  </span>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={!jsonDraft.trim() || busyAction !== null}
                    onClick={() => void handleImportJson()}
                  >
                    {busyAction === 'import' ? '正在导入…' : '解析并导入'}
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
                  <Plug size={15} strokeWidth={1.5} />
                </span>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <h4>{activeSnap.config.name}</h4>
                    <span className="provider-protocol-tag">
                      {TRANSPORT_LABELS[activeSnap.config.transport]}
                    </span>
                    <span
                      className={`pm-status-pill${
                        activeSnap.runtime.status === 'connected'
                          ? ' ok'
                          : activeSnap.runtime.status === 'error'
                            ? ' err'
                            : ''
                      }`}
                    >
                      {activeSnap.runtime.status === 'connected'
                        ? `已连接 · ${activeSnap.runtime.tools.length} 工具`
                        : activeSnap.runtime.status === 'connecting'
                          ? '连接中…'
                          : activeSnap.runtime.status === 'error'
                            ? '连接失败'
                            : '未连接'}
                    </span>
                  </div>
                  <span className="ext-detail-sub mono">
                    命名空间 mcp__{activeSnap.config.slug}__*
                    {activeSnap.runtime.serverInfo?.name
                      ? ` · ${activeSnap.runtime.serverInfo.name}${activeSnap.runtime.serverInfo.version ? ` v${activeSnap.runtime.serverInfo.version}` : ''}`
                      : ''}
                    {activeSnap.runtime.lastLatencyMs !== undefined
                      ? ` · ${activeSnap.runtime.lastLatencyMs}ms`
                      : ''}
                  </span>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                <button
                  type="button"
                  role="switch"
                  aria-checked={activeSnap.config.enabled}
                  title={activeSnap.config.enabled ? '禁用此服务器' : '启用此服务器'}
                  className={`quiet-switch${activeSnap.config.enabled ? ' on' : ''}`}
                  onClick={() => void handleToggleEnabled(activeSnap)}
                />
                <button
                  type="button"
                  className="btn-subtle"
                  disabled={busyAction !== null || !activeSnap.config.enabled}
                  style={{ height: 28, padding: '0 10px', fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                  onClick={() => void handleConnectToggle(activeSnap)}
                >
                  {activeSnap.runtime.status === 'connected' ? (
                    <>
                      <Unplug size={12} strokeWidth={1.6} />
                      <span>断开</span>
                    </>
                  ) : (
                    <>
                      <PlugZap size={12} strokeWidth={1.6} />
                      <span>
                        {activeSnap.runtime.status === 'connecting' || busyAction === 'connect'
                          ? '连接中…'
                          : '连接'}
                      </span>
                    </>
                  )}
                </button>
              </div>
            </div>

            <div
              className={`ext-notice-collapse${runtimeError ? ' open' : ''}`}
              aria-hidden={!runtimeError}
            >
              <div className="ext-notice-inner">
                {displayedRuntimeError && (
                  <div className="ext-callout err">
                    <AlertTriangle size={14} strokeWidth={1.6} style={{ flexShrink: 0, marginTop: 1 }} />
                    <span>{displayedRuntimeError}</span>
                  </div>
                )}
              </div>
            </div>

            {/* Section 1: Connection Config */}
            <section className="pm-section">
              <div className="pm-section-head">
                <span className="pm-step-title">
                  <span className="pm-step-badge">1</span>
                  连接与传输配置
                </span>

                {confirmDeleteId === activeSnap.config.id ? (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <button
                      type="button"
                      className="btn-danger-subtle"
                      disabled={busyAction !== null}
                      onClick={() => void handleDelete(activeSnap.config.id)}
                    >
                      确认删除
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      style={{ fontSize: 12 }}
                      onClick={() => setConfirmDeleteId(null)}
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                    onClick={() => setConfirmDeleteId(activeSnap.config.id)}
                  >
                    <Trash2 size={12.5} strokeWidth={1.5} />
                    <span>删除服务器</span>
                  </button>
                )}
              </div>

              {renderFormFields()}

              <div className="ext-editor-actions" style={{ marginTop: 4 }}>
                <span className="ext-editor-hint">
                  修改连接参数后请点击「保存并重连」立即生效
                </span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <button
                    type="button"
                    className="btn-subtle"
                    disabled={!canSaveForm || busyAction !== null}
                    onClick={() => void handleSave(false)}
                  >
                    {busyAction === 'save' ? '保存中…' : '保存配置'}
                  </button>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={!canSaveForm || busyAction !== null}
                    onClick={() => void handleSave(true)}
                  >
                    {busyAction === 'save-connect' ? '重连中…' : '保存并重连'}
                  </button>
                </div>
              </div>
            </section>

            {/* Section 2: Discovered Tools */}
            <section className="pm-section">
              <div className="pm-section-head">
                <span className="pm-step-title">
                  <span className="pm-step-badge">2</span>
                  已发现工具（{activeSnap.runtime.tools.length}）
                </span>
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={busyAction !== null || activeSnap.runtime.status !== 'connected'}
                  style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                  onClick={() => void handleRefreshTools(activeSnap)}
                >
                  <RefreshCw
                    size={12}
                    strokeWidth={1.6}
                    className={busyAction === 'refresh' ? 'ctx-ico-spin' : undefined}
                  />
                  <span>刷新工具</span>
                </button>
              </div>

              {activeSnap.runtime.tools.length === 0 ? (
                <div className="rules-empty-hint">
                  {activeSnap.runtime.status === 'connected'
                    ? '该 MCP 服务器未声明任何工具。'
                    : '连接成功后将自动发现并列出该服务器暴露的全部 MCP 工具，可按需逐项开关。'}
                </div>
              ) : (
                <>
                  {activeSnap.runtime.tools.length > 5 && (
                    <div className="search-list-filter">
                      <Search size={12.5} strokeWidth={1.6} />
                      <input
                        type="text"
                        className="provider-input"
                        placeholder="搜索此服务器的工具…"
                        value={toolFilter}
                        onChange={(e) => setToolFilter(e.target.value)}
                      />
                    </div>
                  )}

                  <div className="pm-model-list">
                    {filteredTools.map((tool) => {
                      const toolEnabled = !disabledToolSet.has(tool.name);
                      const riskMeta = RISK_LABELS[tool.defaultRisk] ?? RISK_LABELS.command_sensitive;
                      return (
                        <div key={tool.namespacedName} className={`pm-model-row${toolEnabled ? ' enabled' : ''}`}>
                          <div className="pm-model-main">
                            <button
                              type="button"
                              role="switch"
                              aria-checked={toolEnabled}
                              className={`quiet-switch${toolEnabled ? ' on' : ''}`}
                              onClick={() =>
                                void setMcpToolEnabled(activeSnap.config.id, tool.name, !toolEnabled)
                              }
                            />
                            <div className="pm-model-info">
                              <span className="pm-model-title mono truncate" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                                <Wrench size={11.5} strokeWidth={1.5} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                                {tool.name}
                              </span>
                              <span className="pm-model-id truncate" title={tool.description}>
                                {tool.description}
                              </span>
                            </div>
                          </div>
                          <div className="pm-model-tags">
                            <span className={`provider-protocol-tag${riskMeta.cls ? ` ${riskMeta.cls}` : ''}`}>
                              {riskMeta.label}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </section>

            {/* Section 3: Diagnostics Logs */}
            {activeSnap.runtime.recentLogs.length > 0 && (
              <section className="pm-section">
                <button
                  type="button"
                  className="ext-collapse-toggle"
                  onClick={() => setLogsOpen((v) => !v)}
                >
                  <ChevronRight
                    size={13.5}
                    strokeWidth={1.6}
                    className={`ext-collapse-chevron${logsOpen ? ' open' : ''}`}
                  />
                  <Terminal size={12.5} strokeWidth={1.5} />
                  <span>连接与诊断日志（{activeSnap.runtime.recentLogs.length}）</span>
                </button>

                <div className={`ext-collapse-panel${logsOpen ? ' open' : ''}`} aria-hidden={!logsOpen}>
                  <div className="ext-collapse-panel-inner">
                    <div className="ext-default-ref">
                      <pre className="ext-default-ref-pre mono">
                        {activeSnap.runtime.recentLogs.join('\n')}
                      </pre>
                    </div>
                  </div>
                </div>
              </section>
            )}
          </>
        )}
        </div>
        <div className="pm-scroll-fade top detail" aria-hidden="true" />
        <div className="pm-scroll-fade bottom detail" aria-hidden="true" />
      </div>
    </div>
  );
}
