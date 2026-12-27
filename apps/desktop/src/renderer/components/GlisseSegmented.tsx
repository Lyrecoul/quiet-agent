import { useEffect, useRef } from 'react';

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

interface GlisseSegmentedProps<T extends string> {
  options: SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  variant?: 'segmented' | 'mode-pills';
  id?: string;
}

/**
 * Apple Liquid Glass / Glisse-inspired Segmented Control with spring physics.
 * Resting pill sits behind text; pressing or dragging lifts a translucent optical lens
 * above labels with velocity-proportional droplet stretch, committing on release.
 */
export function GlisseSegmented<T extends string>({
  options,
  value,
  onChange,
  variant = 'segmented',
  id,
}: GlisseSegmentedProps<T>) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const underPillRef = useRef<HTMLDivElement | null>(null);
  const overLensRef = useRef<HTMLDivElement | null>(null);
  const glassRef = useRef<HTMLDivElement | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const valueRef = useRef(value);
  valueRef.current = value;

  const syncFnRef = useRef<((instant: boolean) => void) | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    const underPill = underPillRef.current;
    const overLens = overLensRef.current;
    const glass = glassRef.current;
    if (!container || !underPill || !overLens || !glass) return;

    const btnSelector = variant === 'mode-pills' ? '.mode-pill' : '.segmented-btn';
    const getButtons = () => Array.from(container.querySelectorAll<HTMLButtonElement>(btnSelector));

    let x = 0;
    let w = 0;
    let vx = 0;
    let vw = 0;
    let targetX = 0;
    let targetW = 0;
    let rafId = 0;
    let lastTime = 0;
    let initialized = false;

    let pointerId: number | null = null;
    let isPressed = false;
    let isDragging = false;
    let pressTime = 0;
    let pressClientX = 0;
    let dragOffsetX = 0;
    let hoveredBtn: HTMLButtonElement | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;

    const renderLens = () => {
      const tx = `translate3d(${x.toFixed(2)}px, 0, 0)`;
      const tw = `${Math.max(0, w).toFixed(2)}px`;
      underPill.style.transform = tx;
      underPill.style.width = tw;
      overLens.style.transform = tx;
      overLens.style.width = tw;
      if (isPressed && isDragging) {
        const speed = Math.abs(vx);
        const extraX = Math.min(speed * 0.00016, 0.15);
        glass.style.setProperty('--lens-sx', (1.09 + extraX).toFixed(3));
        glass.style.setProperty('--lens-sy', (1.38 - extraX * 0.45).toFixed(3));
      } else {
        glass.style.removeProperty('--lens-sx');
        glass.style.removeProperty('--lens-sy');
      }
    };

    const stepSpring = (now: number) => {
      const dt = Math.max(0, Math.min((now - lastTime) / 1000, 0.032));
      lastTime = now;
      const stiffness = isPressed ? 390 : 440;
      const damping = isPressed ? 27 : 32;

      vx += ((targetX - x) * stiffness - vx * damping) * dt;
      vw += ((targetW - w) * stiffness - vw * damping) * dt;
      x += vx * dt;
      w += vw * dt;
      renderLens();

      const settled =
        Math.abs(targetX - x) < 0.25 &&
        Math.abs(targetW - w) < 0.25 &&
        Math.abs(vx) < 1.2 &&
        Math.abs(vw) < 1.2;

      if (settled) {
        x = targetX;
        w = targetW;
        vx = 0;
        vw = 0;
        renderLens();
        rafId = 0;
        return;
      }
      rafId = requestAnimationFrame(stepSpring);
    };

    const ensureSpring = () => {
      if (!rafId) {
        lastTime = performance.now();
        rafId = requestAnimationFrame(stepSpring);
      }
    };

    const syncToActive = (instant: boolean) => {
      if (isPressed) return;
      const btns = getButtons();
      const act = btns.find((b) => b.dataset.segVal === valueRef.current) || btns[0];
      if (!act || act.offsetWidth === 0) return;

      targetX = act.offsetLeft;
      targetW = act.offsetWidth;
      if (instant || !initialized) {
        x = targetX;
        w = targetW;
        vx = 0;
        vw = 0;
        initialized = true;
        renderLens();
      } else {
        ensureSpring();
      }
    };

    const setPreviewBtn = (btn: HTMLButtonElement | null) => {
      hoveredBtn = btn;
      getButtons().forEach((b) => b.classList.toggle('preview-active', b === btn));
    };

    const findBtnAtLocalX = (localX: number) => {
      const btns = getButtons();
      if (!btns.length) return null;
      let closest = btns[0]!;
      let bestDist = Infinity;
      for (const b of btns) {
        const left = b.offsetLeft;
        const right = left + b.offsetWidth;
        if (localX >= left && localX <= right) return b;
        const d = Math.abs(localX - (left + b.offsetWidth / 2));
        if (d < bestDist) {
          bestDist = d;
          closest = b;
        }
      }
      return closest;
    };

    const liftLens = () => {
      if (settleTimer) clearTimeout(settleTimer);
      container.classList.add('is-lifting');
      underPill.classList.add('lifting');
      overLens.classList.add('lifting');
    };

    const settleLens = () => {
      const holdLeft = Math.max(0, 130 - (performance.now() - pressTime));
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        underPill.classList.remove('lifting');
        overLens.classList.remove('lifting');
        container.classList.remove('is-lifting');
        getButtons().forEach((b) => b.classList.remove('preview-active'));
      }, holdLeft);
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const btns = getButtons();
      if (!btns.length) return;
      const rect = container.getBoundingClientRect();
      const localX = e.clientX - rect.left;
      const hitBtn = (e.target as HTMLElement).closest<HTMLButtonElement>(btnSelector) || findBtnAtLocalX(localX);
      if (!hitBtn) return;

      syncToActive(!initialized);
      pointerId = e.pointerId;
      isPressed = true;
      isDragging = false;
      pressTime = performance.now();
      pressClientX = e.clientX;
      container.setPointerCapture(pointerId);

      liftLens();
      setPreviewBtn(hitBtn);
      targetX = hitBtn.offsetLeft;
      targetW = hitBtn.offsetWidth;
      dragOffsetX = localX - hitBtn.offsetLeft;
      ensureSpring();
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!isPressed || e.pointerId !== pointerId) return;
      const btns = getButtons();
      if (!btns.length) return;
      if (!isDragging && Math.abs(e.clientX - pressClientX) > 4) {
        isDragging = true;
        const rect = container.getBoundingClientRect();
        dragOffsetX = e.clientX - rect.left - x;
      }
      if (!isDragging) return;

      const rect = container.getBoundingClientRect();
      const localX = e.clientX - rect.left;
      const hitBtn = findBtnAtLocalX(localX);
      if (hitBtn) {
        setPreviewBtn(hitBtn);
        targetW = hitBtn.offsetWidth;
      }

      const firstBtn = btns[0]!;
      const lastBtn = btns[btns.length - 1]!;
      const minX = firstBtn.offsetLeft;
      const maxX = lastBtn.offsetLeft + lastBtn.offsetWidth - targetW;
      let desiredX = localX - dragOffsetX;
      const maxOvershoot = 7;
      const dampOver = (over: number) => {
        const a = Math.abs(over);
        return (Math.sign(over) * (maxOvershoot * a)) / (a + maxOvershoot * 4.5);
      };
      if (desiredX < minX) desiredX = minX + dampOver(desiredX - minX);
      else if (desiredX > maxX) desiredX = maxX + dampOver(desiredX - maxX);

      targetX = desiredX;
      ensureSpring();
    };

    const finishPointer = (e: PointerEvent, cancelled: boolean) => {
      if (!isPressed || e.pointerId !== pointerId) return;
      isPressed = false;
      isDragging = false;
      try {
        container.releasePointerCapture(pointerId);
      } catch {
        // ignore
      }
      pointerId = null;

      const targetBtn = !cancelled
        ? hoveredBtn
        : getButtons().find((b) => b.dataset.segVal === valueRef.current);

      if (targetBtn) {
        targetX = targetBtn.offsetLeft;
        targetW = targetBtn.offsetWidth;
        ensureSpring();
      }

      if (!cancelled && targetBtn?.dataset.segVal && targetBtn.dataset.segVal !== valueRef.current) {
        onChangeRef.current(targetBtn.dataset.segVal as T);
      }
      settleLens();
    };

    const onPointerUp = (e: PointerEvent) => finishPointer(e, false);
    const onPointerCancel = (e: PointerEvent) => finishPointer(e, true);

    container.addEventListener('pointerdown', onPointerDown);
    container.addEventListener('pointermove', onPointerMove);
    container.addEventListener('pointerup', onPointerUp);
    container.addEventListener('pointercancel', onPointerCancel);

    syncFnRef.current = syncToActive;

    const ro = new ResizeObserver(() => {
      if (!document.body.classList.contains('is-resizing')) syncToActive(true);
    });
    ro.observe(container);
    const onSplitResizeEnd = () => syncToActive(true);
    window.addEventListener('qa-split-resize-end', onSplitResizeEnd);
    let ioRaf = 0;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        if (ioRaf) cancelAnimationFrame(ioRaf);
        ioRaf = requestAnimationFrame(() => {
          ioRaf = 0;
          syncToActive(true);
        });
      }
    });
    io.observe(container);
    const initRaf = requestAnimationFrame(() => syncToActive(true));

    return () => {
      syncFnRef.current = null;
      cancelAnimationFrame(initRaf);
      if (ioRaf) cancelAnimationFrame(ioRaf);
      if (rafId) cancelAnimationFrame(rafId);
      if (settleTimer) clearTimeout(settleTimer);
      ro.disconnect();
      io.disconnect();
      window.removeEventListener('qa-split-resize-end', onSplitResizeEnd);
      container.removeEventListener('pointerdown', onPointerDown);
      container.removeEventListener('pointermove', onPointerMove);
      container.removeEventListener('pointerup', onPointerUp);
      container.removeEventListener('pointercancel', onPointerCancel);
    };
  }, [variant]);

  // Smooth spring glide whenever value changes programmatically
  useEffect(() => {
    syncFnRef.current?.(false);
  }, [value]);

  const itemClass = variant === 'mode-pills' ? 'mode-pill' : 'segmented-btn';

  return (
    <div ref={containerRef} id={id} className={variant}>
      <div ref={underPillRef} className="seg-pill-under" aria-hidden="true">
        <div className="seg-pill-body" />
      </div>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          data-seg-val={opt.value}
          className={`${itemClass}${opt.value === value ? ' active' : ''}`}
          onClick={(e) => {
            // Keyboard activation fallback (pointer interactions commit in pointerup)
            if (e.detail === 0 && opt.value !== value) {
              onChange(opt.value);
            }
          }}
        >
          {opt.label}
        </button>
      ))}
      <div ref={overLensRef} className="seg-lens-over" aria-hidden="true">
        <div ref={glassRef} className="seg-lens-glass" />
      </div>
    </div>
  );
}
