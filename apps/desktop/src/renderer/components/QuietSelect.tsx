import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

export interface QuietSelectOption<T extends string> {
  value: T;
  label: string;
  desc?: string;
}

interface MenuCoords {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  openUp: boolean;
}

/**
 * Custom-painted Paper Select dropdown replacing native OS `<select>`.
 * Portaled to `document.body` with automatic upward/downward viewport flip so it is
 * never clipped by modals, sidebars, or scrollable containers.
 */
export function QuietSelect<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: QuietSelectOption<T>[];
  onChange: (value: T) => void;
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const selected = options.find((o) => o.value === value) ?? options[0] ?? null;

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;

    const updatePosition = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const menuHeight = menuRef.current?.offsetHeight || Math.min(options.length * 52 + 12, 260);
      const spaceBelow = window.innerHeight - rect.bottom - 12;
      const spaceAbove = rect.top - 12;
      const openUp = spaceBelow < menuHeight && spaceAbove > spaceBelow;
      const width = Math.max(rect.width, 220);
      const maxLeft = Math.max(8, window.innerWidth - width - 8);
      const left = Math.min(Math.max(8, rect.left), maxLeft);

      setCoords(
        openUp
          ? { left, width, bottom: window.innerHeight - rect.top + 5, openUp: true }
          : { left, width, top: rect.bottom + 5, openUp: false }
      );
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, options.length]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  return (
    <div className="qselect-root">
      <button
        ref={triggerRef}
        type="button"
        className={`qselect-trigger${open ? ' open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
      >
        <span className="truncate">{selected?.label ?? ''}</span>
        <ChevronDown className="qselect-chevron" size={13.5} strokeWidth={1.7} />
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            className={`qselect-menu elevated-popover open${coords?.openUp ? ' open-up' : ''}`}
            role="listbox"
            style={
              coords
                ? {
                    position: 'fixed',
                    left: coords.left,
                    width: coords.width,
                    top: coords.top,
                    bottom: coords.bottom,
                  }
                : { position: 'fixed', visibility: 'hidden', top: 0, left: 0 }
            }
            onClick={(e) => e.stopPropagation()}
          >
            {options.map((opt) => {
              const active = opt.value === value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`qselect-option${active ? ' active' : ''}`}
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                >
                  <div className="qselect-opt-text">
                    <span className="qselect-opt-label">{opt.label}</span>
                    {opt.desc && <span className="qselect-opt-desc">{opt.desc}</span>}
                  </div>
                  {active && (
                    <Check
                      size={13.5}
                      strokeWidth={2.2}
                      style={{ color: 'var(--accent)', flexShrink: 0 }}
                    />
                  )}
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </div>
  );
}
