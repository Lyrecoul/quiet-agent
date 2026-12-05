import { Check, ChevronDown } from 'lucide-react';
import { PERMISSION_PRESET_META, type PermissionPresetId } from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { PermissionShieldIcon } from './icons/BrandAndProviderIcons';

const PRESET_ORDER: PermissionPresetId[] = ['review', 'default', 'auto', 'turbo'];

export function PermissionSelector() {
  const activePerm = useAppStore((s) => s.settings.permissionPreset);
  const activePopover = useAppStore((s) => s.activePopover);
  const setActivePopover = useAppStore((s) => s.setActivePopover);
  const setPermissionPreset = useAppStore((s) => s.setPermissionPreset);

  const isOpen = activePopover === 'permission';
  const current = PERMISSION_PRESET_META[activePerm];

  return (
    <div className="perm-aligned-anchor">
      <button
        type="button"
        className={`perm-trigger-pill${isOpen ? ' open' : ''}${current.isDangerous ? ' is-turbo' : ''}`}
        title="切换 Agent 权限预设"
        onClick={(e) => {
          e.stopPropagation();
          setActivePopover(isOpen ? null : 'permission');
        }}
      >
        <span className="perm-trig-icon">
          <PermissionShieldIcon preset={activePerm} />
        </span>
        <span>{current.label}</span>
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
      </div>
    </div>
  );
}
