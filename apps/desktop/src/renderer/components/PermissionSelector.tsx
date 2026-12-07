import { Check, ChevronDown, RotateCcw, Settings2, ShieldCheck, ShieldOff, Sparkles } from 'lucide-react';
import {
  DEFAULT_DECISION_MODEL_CONFIG,
  DEFAULT_SANDBOX_POLICY,
  PERMISSION_PRESET_META,
  type PermissionPresetId,
} from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { PermissionShieldIcon } from './icons/BrandAndProviderIcons';

const PRESET_ORDER: PermissionPresetId[] = ['review', 'default', 'auto', 'turbo'];
const EMPTY_SESSION_RULES: readonly string[] = [];

export function PermissionSelector() {
  const activePerm = useAppStore((s) => s.settings.permissionPreset);
  const sandbox = useAppStore((s) => s.settings.sandbox) ?? DEFAULT_SANDBOX_POLICY;
  const decisionModel = useAppStore((s) => s.settings.decisionModel) ?? DEFAULT_DECISION_MODEL_CONFIG;
  const sandboxCaps = useAppStore((s) => s.sandboxCapabilities);
  const activeConvId = useAppStore((s) => s.activeConvId);
  const sessionAllowRulesByConv = useAppStore((s) => s.sessionAllowRulesByConv);
  const activePopover = useAppStore((s) => s.activePopover);
  const setActivePopover = useAppStore((s) => s.setActivePopover);
  const setPermissionPreset = useAppStore((s) => s.setPermissionPreset);
  const clearSessionAllowRules = useAppStore((s) => s.clearSessionAllowRules);
  const openSettings = useAppStore((s) => s.openSettings);

  const sessionRules = activeConvId
    ? (sessionAllowRulesByConv[activeConvId] ?? EMPTY_SESSION_RULES)
    : EMPTY_SESSION_RULES;

  const isOpen = activePopover === 'permission';
  const current = PERMISSION_PRESET_META[activePerm];

  const sandboxActive = sandbox.mode === 'workspace' && Boolean(sandboxCaps?.available);
  const dmLabel =
    decisionModel.mode === 'auto_approve'
      ? '决策模型 · 自动放行'
      : decisionModel.mode === 'assist'
        ? '决策模型 · 仅提示'
        : '决策模型 · 已关闭';

  return (
    <div className="perm-aligned-anchor">
      <button
        type="button"
        className={`perm-trigger-pill${isOpen ? ' open' : ''}${current.isDangerous ? ' is-turbo' : ''}`}
        title={`权限预设：${current.label} — 点击切换`}
        onClick={(e) => {
          e.stopPropagation();
          setActivePopover(isOpen ? null : 'permission');
        }}
      >
        <span className="perm-trig-icon">
          <PermissionShieldIcon preset={activePerm} />
        </span>
        <span className="perm-trig-label">{current.label}</span>
        <ChevronDown className="perm-trig-chevron" size={12} strokeWidth={1.6} />
      </button>

      <div
        className={`perm-aligned-menu elevated-popover${isOpen ? ' open' : ''}`}
        role="listbox"
        aria-label="权限预设"
        onClick={(e) => e.stopPropagation()}
      >
        {PRESET_ORDER.map((id) => {
          const p = PERMISSION_PRESET_META[id];
          const selected = id === activePerm;
          return (
            <button
              key={id}
              type="button"
              role="option"
              aria-selected={selected}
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

        <div className="perm-menu-footer">
          <div className="perm-footer-meta">
            <span className={`perm-meta-chip${sandboxActive ? ' ok' : ''}`}>
              {sandboxActive ? (
                <ShieldCheck size={11.5} strokeWidth={1.7} />
              ) : (
                <ShieldOff size={11.5} strokeWidth={1.6} />
              )}
              <span>
                {sandbox.mode === 'off'
                  ? '沙盒关闭'
                  : sandboxActive
                    ? `沙盒 · ${sandboxCaps?.backend}`
                    : '沙盒降级'}
              </span>
            </span>
            {(activePerm === 'auto' || activePerm === 'default') && (
              <span className={`perm-meta-chip${decisionModel.mode !== 'off' ? ' accent' : ''}`}>
                <Sparkles size={11} strokeWidth={1.7} />
                <span>{dmLabel}</span>
              </span>
            )}
          </div>

          <div className="perm-footer-actions">
            {activeConvId && sessionRules.length > 0 && (
              <button
                type="button"
                className="perm-footer-btn"
                title={`清除本会话已放行的 ${sessionRules.length} 条临时授权`}
                onClick={() => void clearSessionAllowRules(activeConvId)}
              >
                <RotateCcw size={11.5} strokeWidth={1.7} />
                <span>清空临时放行 ({sessionRules.length})</span>
              </button>
            )}
            <button
              type="button"
              className="perm-footer-btn primary"
              onClick={() => openSettings('general')}
            >
              <Settings2 size={11.5} strokeWidth={1.7} />
              <span>沙盒与规则设置</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
