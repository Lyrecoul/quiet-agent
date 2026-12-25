import { Check, ChevronDown, Globe, MessageSquare, RotateCcw, Settings2, ShieldCheck, ShieldOff, Sparkles, Terminal } from 'lucide-react';
import {
  DEFAULT_DECISION_MODEL_CONFIG,
  DEFAULT_SANDBOX_POLICY,
  PERMISSION_PRESET_META,
  type AgentMode,
  type PermissionPresetId,
} from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { PermissionShieldIcon } from './icons/BrandAndProviderIcons';
import { GlisseSegmented } from './GlisseSegmented';

const PRESET_ORDER: PermissionPresetId[] = ['review', 'default', 'auto', 'turbo'];
const EMPTY_SESSION_RULES: readonly string[] = [];

export function PermissionSelector() {
  const agentMode = useAppStore((s) => s.settings.activeAgentMode);
  const showEnvBar = useAppStore((s) => s.settings.showEnvBar);
  const activePerm = useAppStore((s) => s.settings.permissionPreset);
  const sandbox = useAppStore((s) => s.settings.sandbox) ?? DEFAULT_SANDBOX_POLICY;
  const decisionModel = useAppStore((s) => s.settings.decisionModel) ?? DEFAULT_DECISION_MODEL_CONFIG;
  const sandboxCaps = useAppStore((s) => s.sandboxCapabilities);
  const activeConvId = useAppStore((s) => s.activeConvId);
  const sessionAllowRulesByConv = useAppStore((s) => s.sessionAllowRulesByConv);
  const activePopover = useAppStore((s) => s.activePopover);
  const setActivePopover = useAppStore((s) => s.setActivePopover);
  const setAgentMode = useAppStore((s) => s.setAgentMode);
  const setShowEnvBar = useAppStore((s) => s.setShowEnvBar);
  const setPermissionPreset = useAppStore((s) => s.setPermissionPreset);
  const updateSandboxPolicy = useAppStore((s) => s.updateSandboxPolicy);
  const clearSessionAllowRules = useAppStore((s) => s.clearSessionAllowRules);
  const openSettings = useAppStore((s) => s.openSettings);

  const sessionRules = activeConvId
    ? (sessionAllowRulesByConv[activeConvId] ?? EMPTY_SESSION_RULES)
    : EMPTY_SESSION_RULES;

  const isOpen = activePopover === 'permission';
  const current = PERMISSION_PRESET_META[activePerm];
  const isChatMode = agentMode === 'chat';

  const sandboxEnabled = sandbox.mode === 'workspace';
  const sandboxActive = sandboxEnabled && Boolean(sandboxCaps?.available);
  const hasSessionRules = !isChatMode && Boolean(activeConvId) && sessionRules.length > 0;
  const dmStatusLabel =
    decisionModel.mode === 'auto_approve'
      ? '决策模型 · 自动放行'
      : decisionModel.mode === 'assist'
        ? '决策模型 · 仅提示'
        : '决策模型 · 关闭';
  const sandboxMetaText = !sandboxEnabled
    ? activePerm === 'turbo'
      ? '建议开启'
      : '已关闭'
    : sandboxActive
      ? sandboxCaps?.backend ?? '已启用'
      : '仅路径约束';

  return (
    <div className="perm-aligned-anchor">
      <button
        type="button"
        className={`perm-trigger-pill${isOpen ? ' open' : ''}${!isChatMode && current.isDangerous ? ' is-turbo' : ''}${isChatMode ? ' is-chat' : ''}`}
        title={
          isChatMode
            ? '当前为纯对话模式（不挂载本地工作区工具）— 点击切换模式或权限'
            : `自主任务模式 · 权限预设：${current.label} — 点击切换`
        }
        onClick={(e) => {
          e.stopPropagation();
          setActivePopover(isOpen ? null : 'permission');
        }}
      >
        <span className="perm-trig-icon">
          {isChatMode ? (
            <MessageSquare size={13.5} strokeWidth={1.6} />
          ) : (
            <PermissionShieldIcon preset={activePerm} />
          )}
        </span>
        <span className="perm-trig-label">{isChatMode ? '纯对话' : current.label}</span>
        <ChevronDown className="perm-trig-chevron" size={12} strokeWidth={1.6} />
      </button>

      <div
        className={`perm-aligned-menu elevated-popover${isOpen ? ' open' : ''}`}
        role="dialog"
        aria-label="模式与权限设置"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="perm-mode-header">
          <GlisseSegmented<AgentMode>
            value={agentMode}
            onChange={(m) => setAgentMode(m)}
            options={[
              { value: 'chat', label: '纯对话' },
              { value: 'task', label: '自主任务' },
            ]}
          />
        </div>

        <div className={`perm-mode-collapse${isChatMode ? ' open' : ''}`} aria-hidden={!isChatMode}>
          <div className="perm-mode-collapse-inner">
            <div className="perm-chat-note">
              纯对话模式不挂载本地文件与终端工具，适合问答、写作与方案讨论；切换至「自主任务」即可启用本地协作。
            </div>
          </div>
        </div>

        <div className={`perm-mode-collapse${!isChatMode ? ' open' : ''}`} aria-hidden={isChatMode}>
          <div className="perm-mode-collapse-inner">
            <div className="perm-section-head">
              <span>权限策略</span>
              {(activePerm === 'auto' || activePerm === 'default') && (
                <button
                  type="button"
                  tabIndex={isChatMode ? -1 : 0}
                  className={`perm-section-link${decisionModel.mode !== 'off' ? ' accent' : ''}`}
                  title="前往设置配置决策模型自动审批"
                  onClick={() => openSettings('general')}
                >
                  <Sparkles size={11} strokeWidth={1.7} />
                  <span>{dmStatusLabel}</span>
                </button>
              )}
            </div>
            <div className="perm-option-list">
              {PRESET_ORDER.map((id) => {
                const p = PERMISSION_PRESET_META[id];
                const selected = id === activePerm;
                return (
                  <button
                    key={id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    tabIndex={isChatMode ? -1 : 0}
                    className={`perm-option${selected ? ' selected' : ''}${p.isDangerous ? ' is-turbo' : ''}`}
                    onClick={() => setPermissionPreset(id)}
                  >
                    <span className="perm-option-icon">
                      <PermissionShieldIcon preset={id} />
                    </span>
                    <div className="perm-option-body">
                      <div className="perm-option-head">
                        <span className="perm-title">
                          {p.label}
                          {p.suffix && <span className="perm-title-suffix">({p.suffix})</span>}
                        </span>
                        {selected && (
                          <span className="perm-check" style={{ display: 'inline-flex', alignItems: 'center' }} aria-hidden="true">
                            <Check size={13.5} strokeWidth={2.2} />
                          </span>
                        )}
                      </div>
                      <div className="perm-desc">{p.description}</div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div className="perm-toggles">
          <div className={`perm-mode-collapse${!isChatMode ? ' open' : ''}`} aria-hidden={isChatMode}>
            <div className="perm-mode-collapse-inner perm-toggles-task-inner">
              <button
                type="button"
                role="switch"
                aria-checked={sandboxEnabled}
                tabIndex={isChatMode ? -1 : 0}
                className="perm-toggle-row"
                title="开启或关闭系统级命令沙盒隔离"
                onClick={() => updateSandboxPolicy({ mode: sandboxEnabled ? 'off' : 'workspace' })}
              >
                <span className="perm-toggle-left">
                  <span
                    className={`perm-toggle-icon${sandboxActive ? ' ok' : !sandboxEnabled && activePerm === 'turbo' ? ' warn' : ''}`}
                  >
                    {sandboxActive ? (
                      <ShieldCheck size={13} strokeWidth={1.7} />
                    ) : (
                      <ShieldOff size={13} strokeWidth={1.6} />
                    )}
                  </span>
                  <span className="perm-toggle-label">命令沙盒</span>
                  <span
                    className={`perm-toggle-meta${sandboxActive ? ' ok' : !sandboxEnabled && activePerm === 'turbo' ? ' warn' : ''}`}
                  >
                    {sandboxMetaText}
                  </span>
                </span>
                <span className={`quiet-switch compact${sandboxEnabled ? ' on' : ''}`} aria-hidden="true" />
              </button>

              <div className={`perm-toggle-collapse${sandboxEnabled ? ' open' : ''}`} aria-hidden={!sandboxEnabled}>
                <div className="perm-toggle-collapse-inner">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={sandbox.allowNetwork}
                    tabIndex={!isChatMode && sandboxEnabled ? 0 : -1}
                    className="perm-toggle-row"
                    title="控制沙盒内命令是否允许访问外部网络"
                    onClick={() => updateSandboxPolicy({ allowNetwork: !sandbox.allowNetwork })}
                  >
                    <span className="perm-toggle-left">
                      <span className="perm-toggle-icon">
                        <Globe size={13} strokeWidth={1.6} />
                      </span>
                      <span className="perm-toggle-label">沙盒内联网</span>
                      <span className="perm-toggle-meta">{sandbox.allowNetwork ? '允许联网' : '已断网'}</span>
                    </span>
                    <span className={`quiet-switch compact${sandbox.allowNetwork ? ' on' : ''}`} aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={showEnvBar}
            className="perm-toggle-row"
            title="显示或隐藏输入框底部的本地工程状态条"
            onClick={() => setShowEnvBar(!showEnvBar)}
          >
            <span className="perm-toggle-left">
              <span className="perm-toggle-icon">
                <Terminal size={13} strokeWidth={1.6} />
              </span>
              <span className="perm-toggle-label">底部工程条</span>
            </span>
            <span className={`quiet-switch compact${showEnvBar ? ' on' : ''}`} aria-hidden="true" />
          </button>
        </div>

        <div className="perm-menu-footer">
          <div className="perm-footer-actions">
            {hasSessionRules && (
              <button
                type="button"
                className="perm-footer-btn"
                title={`清除本会话已放行的 ${sessionRules.length} 条临时授权`}
                onClick={() => void clearSessionAllowRules(activeConvId!)}
              >
                <RotateCcw size={11.5} strokeWidth={1.7} />
                <span>清空放行 ({sessionRules.length})</span>
              </button>
            )}
            <button
              type="button"
              className={`perm-footer-btn primary${!hasSessionRules ? ' is-full' : ''}`}
              onClick={() => openSettings('general')}
            >
              <Settings2 size={11.5} strokeWidth={1.7} />
              <span>{isChatMode ? '权限与通用设置' : '沙盒与规则设置'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
