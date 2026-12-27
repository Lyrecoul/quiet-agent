import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, Pin, Plus, Search, X } from 'lucide-react';
import { THINKING_EFFORT_META, type ModelDefinition, type ProviderId } from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { getEstimatedFrameDt, recordObservedFrameDt } from '../hooks/useQuietScroll';
import { ProviderBrandIcon } from './icons/BrandAndProviderIcons';
import {
  isPointInSafeCorridor,
  resolveSidePanelRect,
  SUBMENU_AIM_ADVANCE_PX,
  SUBMENU_AIM_DWELL_MS,
  SUBMENU_AIM_IDLE_EXPIRE_MS,
  type AimPoint,
  type AimRect,
} from '../utils/submenuAim';

const BUILTIN_TAB_LABELS: Record<string, string> = {
  pinned: '常用',
  google: 'Google',
  anthropic: 'Claude',
  deepseek: 'DeepSeek',
  openai: 'OpenAI',
};

export function ModelSelector() {
  const allModels = useAppStore((s) => s.models);
  const providers = useAppStore((s) => s.providers);
  const activeModelId = useAppStore((s) => s.settings.activeModelId);
  const activeEffort = useAppStore((s) => s.settings.activeThinkingEffort);
  const pinnedModelIds = useAppStore((s) => s.settings.pinnedModelIds);
  const activePopover = useAppStore((s) => s.activePopover);
  const drilledId = useAppStore((s) => s.modelSideDrilledId);

  const enabledProviderIds = useMemo(
    () => new Set(providers.filter((p) => p.enabled).map((p) => p.id)),
    [providers]
  );

  // Strict 1:1 mirror of Settings → 模型提供方 (only enabled models from enabled providers)
  const models = useMemo(
    () =>
      allModels.filter(
        (m) => m.enabled !== false && enabledProviderIds.has(m.providerId)
      ),
    [allModels, enabledProviderIds]
  );

  const providerTabs = useMemo(() => {
    const tabs: { id: ProviderId | 'pinned'; label: string; name?: string }[] = [
      { id: 'pinned', label: '常用' },
    ];
    const providersWithEnabledModels = new Set(models.map((m) => m.providerId));
    const eligible = providers.filter(
      (p) => p.enabled && providersWithEnabledModels.has(p.id)
    );

    // Configured providers appear first, followed by other enabled providers with enabled models
    const configured = eligible.filter((p) => p.hasStoredSecret);
    const unconfigured = eligible.filter((p) => !p.hasStoredSecret);
    const orderedProviders = [...configured, ...unconfigured];

    for (const p of orderedProviders) {
      tabs.push({ id: p.id, label: BUILTIN_TAB_LABELS[p.id] ?? p.name, name: p.name });
    }
    return tabs;
  }, [providers, models]);

  const setActivePopover = useAppStore((s) => s.setActivePopover);
  const setModelSideDrilledId = useAppStore((s) => s.setModelSideDrilledId);
  const selectModel = useAppStore((s) => s.selectModel);
  const togglePinModel = useAppStore((s) => s.togglePinModel);
  const openSettings = useAppStore((s) => s.openSettings);

  const [providerTab, setProviderTab] = useState<ProviderId | 'pinned'>('google');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [kbIndex, setKbIndex] = useState(-1);
  const [popoverPhase, setPopoverPhase] = useState<'closed' | 'open' | 'closing'>('closed');
  const [sidePhase, setSidePhase] = useState<'closed' | 'open' | 'closing'>('closed');
  const [confirmFlash, setConfirmFlash] = useState(false);
  const [isAimingSide, setIsAimingSide] = useState(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const tabsScrollRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const sidePanelRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<(HTMLDivElement | null)[]>([]);
  const lastDrilledModelRef = useRef<ModelDefinition | null>(null);

  // Safe-corridor (menu-aim) refs to prevent accidental model switches during diagonal movement to the side panel
  const drilledIdRef = useRef<string | null>(drilledId);
  drilledIdRef.current = drilledId;
  const lastDrilledPosRef = useRef<AimPoint | null>(null);
  const corridorOriginRef = useRef<AimPoint | null>(null);
  const corridorUpdatedAtRef = useRef<number>(0);
  const lastAimProgressXRef = useRef<number>(-Infinity);
  const pendingModelIdRef = useRef<string | null>(null);
  const dwellTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isOpen = activePopover === 'model';
  const currentModel = models.find((m) => m.id === activeModelId) ?? models[0] ?? null;
  const liveDrilledModel = isOpen && drilledId ? (models.find((m) => m.id === drilledId) ?? null) : null;
  if (liveDrilledModel) {
    lastDrilledModelRef.current = liveDrilledModel;
  }
  const renderedDrilledModel = liveDrilledModel ?? (sidePhase === 'closing' ? lastDrilledModelRef.current : null);

  const commitDrilledId = useCallback(
    (nextId: string | null) => {
      drilledIdRef.current = nextId;
      setModelSideDrilledId(nextId);
    },
    [setModelSideDrilledId]
  );

  const clearDwellTimer = useCallback(() => {
    if (dwellTimerRef.current !== null) {
      clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }
  }, []);

  const resetAimState = useCallback(() => {
    clearDwellTimer();
    pendingModelIdRef.current = null;
    corridorOriginRef.current = null;
    corridorUpdatedAtRef.current = 0;
    lastAimProgressXRef.current = -Infinity;
    setIsAimingSide(false);
  }, [clearDwellTimer]);

  const getSidePanelTargetRect = useCallback((): AimRect | null => {
    const sideRect = sidePanelRef.current?.getBoundingClientRect() ?? null;
    const popoverRect = popoverRef.current?.getBoundingClientRect() ?? null;
    return resolveSidePanelRect(sideRect, popoverRect);
  }, []);

  const schedulePendingCommit = useCallback(
    (targetId: string) => {
      clearDwellTimer();
      pendingModelIdRef.current = targetId;
      dwellTimerRef.current = setTimeout(() => {
        dwellTimerRef.current = null;
        const pendingId = pendingModelIdRef.current;
        if (!pendingId) return;
        pendingModelIdRef.current = null;
        corridorOriginRef.current = null;
        corridorUpdatedAtRef.current = 0;
        lastAimProgressXRef.current = -Infinity;
        setIsAimingSide(false);
        commitDrilledId(pendingId);
      }, SUBMENU_AIM_DWELL_MS);
    },
    [clearDwellTimer, commitDrilledId]
  );

  const handleCandidateRowEnter = useCallback(
    (modelId: string, point: AimPoint, openWhenClosed: boolean) => {
      const currentDrilled = drilledIdRef.current;
      if (!currentDrilled) {
        if (!openWhenClosed) return;
        resetAimState();
        lastDrilledPosRef.current = point;
        commitDrilledId(modelId);
        return;
      }

      if (currentDrilled === modelId) {
        resetAimState();
        lastDrilledPosRef.current = point;
        return;
      }

      const now = performance.now();
      if (
        corridorOriginRef.current &&
        corridorUpdatedAtRef.current > 0 &&
        now - corridorUpdatedAtRef.current > SUBMENU_AIM_IDLE_EXPIRE_MS
      ) {
        corridorOriginRef.current = null;
        corridorUpdatedAtRef.current = 0;
        lastAimProgressXRef.current = -Infinity;
      }

      const origin = corridorOriginRef.current ?? lastDrilledPosRef.current;
      const targetRect = getSidePanelTargetRect();

      if (origin && targetRect && isPointInSafeCorridor(point, origin, targetRect)) {
        if (!corridorOriginRef.current) {
          corridorOriginRef.current = origin;
          corridorUpdatedAtRef.current = now;
          lastAimProgressXRef.current = Math.max(origin.x, point.x);
          setIsAimingSide(true);
          schedulePendingCommit(modelId);
        } else {
          const madeRightwardProgress = point.x > lastAimProgressXRef.current;
          if (madeRightwardProgress) {
            lastAimProgressXRef.current = point.x;
            corridorUpdatedAtRef.current = now;
            if (point.x - corridorOriginRef.current.x >= SUBMENU_AIM_ADVANCE_PX) {
              corridorOriginRef.current = point;
            }
          }
          setIsAimingSide(true);
          if (
            pendingModelIdRef.current !== modelId ||
            madeRightwardProgress ||
            dwellTimerRef.current === null
          ) {
            schedulePendingCommit(modelId);
          }
        }
        return;
      }

      resetAimState();
      lastDrilledPosRef.current = point;
      commitDrilledId(modelId);
    },
    [commitDrilledId, getSidePanelTargetRect, resetAimState, schedulePendingCommit]
  );

  // Clear aim state whenever popover or companion panel closes
  useEffect(() => {
    if (!isOpen || !drilledId) {
      resetAimState();
      lastDrilledPosRef.current = null;
    }
  }, [isOpen, drilledId, resetAimState]);

  // Continuously evaluate safe-corridor escape while gliding toward the right-side panel
  useEffect(() => {
    if (!isOpen || !drilledId) return;

    const onWindowMouseMove = (e: MouseEvent) => {
      const origin = corridorOriginRef.current;
      if (!origin) return;

      const point: AimPoint = { x: e.clientX, y: e.clientY };
      const now = performance.now();
      const targetRect = getSidePanelTargetRect();

      if (
        !targetRect ||
        (corridorUpdatedAtRef.current > 0 && now - corridorUpdatedAtRef.current > SUBMENU_AIM_IDLE_EXPIRE_MS) ||
        !isPointInSafeCorridor(point, origin, targetRect)
      ) {
        const pendingId = pendingModelIdRef.current;
        resetAimState();
        if (pendingId && pendingId !== drilledIdRef.current) {
          lastDrilledPosRef.current = point;
          commitDrilledId(pendingId);
        }
        return;
      }

      if (point.x > lastAimProgressXRef.current) {
        lastAimProgressXRef.current = point.x;
        corridorUpdatedAtRef.current = now;
        if (point.x - origin.x >= SUBMENU_AIM_ADVANCE_PX) {
          corridorOriginRef.current = point;
        }
        if (pendingModelIdRef.current) {
          schedulePendingCommit(pendingModelIdRef.current);
        }
      }
    };

    window.addEventListener('mousemove', onWindowMouseMove, { passive: true });
    return () => window.removeEventListener('mousemove', onWindowMouseMove);
  }, [isOpen, drilledId, commitDrilledId, getSidePanelTargetRect, resetAimState, schedulePendingCommit]);

  // Keep active tab synced whenever Settings enables/disables providers or models
  useEffect(() => {
    if (providerTab === 'pinned') return;
    if (!providerTabs.some((t) => t.id === providerTab)) {
      const nextTab =
        (currentModel && providerTabs.some((t) => t.id === currentModel.providerId)
          ? currentModel.providerId
          : providerTabs.find((t) => t.id !== 'pinned')?.id) ?? 'pinned';
      setProviderTab(nextTab);
    }
  }, [providerTab, providerTabs, currentModel]);

  // Synchronous pre-paint phase transitions eliminate the 1-frame `display: none -> flex` close flash!
  useLayoutEffect(() => {
    if (isOpen) {
      setPopoverPhase('open');
    } else if (popoverPhase === 'open') {
      setPopoverPhase('closing');
      setSearchOpen(false);
      setSearchQuery('');
    }
  }, [isOpen, popoverPhase]);

  useEffect(() => {
    if (popoverPhase !== 'closing') return;
    const timer = setTimeout(() => setPopoverPhase('closed'), 195);
    return () => clearTimeout(timer);
  }, [popoverPhase]);

  useLayoutEffect(() => {
    if (liveDrilledModel) {
      setSidePhase('open');
    } else if (sidePhase === 'open') {
      setSidePhase('closing');
    }
  }, [liveDrilledModel, sidePhase]);

  useEffect(() => {
    if (sidePhase !== 'closing') return;
    const timer = setTimeout(() => {
      setSidePhase('closed');
      lastDrilledModelRef.current = null;
    }, 195);
    return () => clearTimeout(timer);
  }, [sidePhase]);

  const confirmRafRef = useRef<number>(0);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (confirmRafRef.current) cancelAnimationFrame(confirmRafRef.current);
      if (confirmTimerRef.current !== null) clearTimeout(confirmTimerRef.current);
      if (dwellTimerRef.current !== null) clearTimeout(dwellTimerRef.current);
    };
  }, []);

  const triggerQuietConfirm = () => {
    if (confirmRafRef.current) cancelAnimationFrame(confirmRafRef.current);
    if (confirmTimerRef.current !== null) clearTimeout(confirmTimerRef.current);
    setConfirmFlash(false);
    confirmRafRef.current = requestAnimationFrame(() => {
      confirmRafRef.current = 0;
      setConfirmFlash(true);
    });
    confirmTimerRef.current = setTimeout(() => {
      confirmTimerRef.current = null;
      setConfirmFlash(false);
    }, 430);
  };

  const formatParam = (m: ModelDefinition, effort = m.id === activeModelId ? activeEffort : m.defaultEffort) => {
    if (effort && m.supportedEfforts.length > 0) {
      return `${THINKING_EFFORT_META[effort].shortLabel} · ${m.contextLabel}`;
    }
    return m.contextLabel;
  };

  const filteredModels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (searchOpen && q) {
      return models.filter(
        (m) =>
          m.displayName.toLowerCase().includes(q) ||
          m.providerId.toLowerCase().includes(q) ||
          m.contextLabel.toLowerCase().includes(q) ||
          m.capabilitiesSummary.toLowerCase().includes(q)
      );
    }
    if (providerTab === 'pinned') {
      return models.filter((m) => pinnedModelIds.includes(m.id));
    }
    return models.filter((m) => m.providerId === providerTab);
  }, [models, providerTab, searchOpen, searchQuery, pinnedModelIds]);

  useEffect(() => {
    if (!searchOpen) return;
    const raf = requestAnimationFrame(() => searchInputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [searchOpen]);

  // Smooth horizontal wheel scrolling + dynamic left/right feather fade on bottom provider tab bar
  useEffect(() => {
    const el = tabsScrollRef.current;
    if (!el || searchOpen) return;

    const updateEdges = () => {
      const canLeft = el.scrollLeft > 2;
      const canRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
      el.classList.toggle('fade-left', canLeft);
      el.classList.toggle('fade-right', canRight);
    };

    let target = el.scrollLeft;
    let current = el.scrollLeft;
    let rafId = 0;
    let lastTime = 0;
    let nativeMomentumUntil = 0;

    const cancel = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      lastTime = 0;
      target = el.scrollLeft;
      current = el.scrollLeft;
    };

    const step = (now: number) => {
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
      target = Math.max(0, Math.min(maxScroll, target));
      const rawDt = lastTime === 0 ? getEstimatedFrameDt() : (now - lastTime) / 1000;
      if (lastTime !== 0) {
        recordObservedFrameDt(rawDt);
      }
      const dt = Math.max(0, Math.min(rawDt, 0.05));
      lastTime = now;

      const dpr = Math.max(1, window.devicePixelRatio || 1);
      const settleEps = Math.max(0.35, 0.55 / dpr);
      const remaining = target - current;

      if (Math.abs(remaining) <= settleEps) {
        current = target;
        el.scrollLeft = target;
        updateEdges();
        lastTime = 0;
        rafId = 0;
        return;
      }

      const alpha = 1 - Math.exp(-14 * dt);
      const minStep = (55 / dpr) * dt;
      let deltaStep = remaining * alpha;
      if (Math.abs(deltaStep) < minStep) {
        deltaStep = Math.sign(remaining) * Math.min(Math.abs(remaining), minStep);
      }
      current = Math.max(0, Math.min(maxScroll, current + deltaStep));
      el.scrollLeft = current;
      updateEdges();

      rafId = requestAnimationFrame(step);
    };

    const onWheel = (e: WheelEvent) => {
      const maxScroll = el.scrollWidth - el.clientWidth;
      if (maxScroll <= 0) return;
      const rawDelta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (rawDelta === 0) return;

      // For native horizontal trackpad swipes, let OS momentum handle scroll directly
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && e.deltaMode === 0) {
        const now = performance.now();
        const looksLikeTrackpad = Math.abs(e.deltaX) < 48 || !Number.isInteger(e.deltaX);
        if (looksLikeTrackpad || now < nativeMomentumUntil) {
          nativeMomentumUntil = now + 200;
          cancel();
          return;
        }
      }

      e.preventDefault();
      e.stopPropagation();

      let delta = rawDelta;
      if (e.deltaMode === 1) delta *= 28;
      else if (e.deltaMode === 2) delta *= el.clientWidth * 0.8;

      if (!rafId) {
        const startLeft = el.scrollLeft;
        current = startLeft;
        target = startLeft;
        lastTime = 0;
        rafId = requestAnimationFrame(step);
      }
      if ((delta > 0 && target < current) || (delta < 0 && target > current)) {
        target = current;
      }
      target = Math.max(0, Math.min(maxScroll, target + delta * 0.95));
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('scroll', updateEdges, { passive: true });
    el.addEventListener('pointerdown', cancel, { passive: true });
    const ro = new ResizeObserver(updateEdges);
    ro.observe(el);
    const edgeRaf = requestAnimationFrame(updateEdges);

    return () => {
      cancelAnimationFrame(edgeRaf);
      cancel();
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('scroll', updateEdges);
      el.removeEventListener('pointerdown', cancel);
      ro.disconnect();
    };
  }, [isOpen, searchOpen, providerTabs.length, providerTab]);

  // Smoothly keep the newly expanded active tab fully visible inside the horizontal bar
  useEffect(() => {
    if (!isOpen || searchOpen) return;
    const container = tabsScrollRef.current;
    if (!container) return;
    const id = requestAnimationFrame(() => {
      const activeEl = container.querySelector<HTMLElement>('.provider-tab.active');
      if (activeEl) {
        activeEl.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
      }
      const canLeft = container.scrollLeft > 2;
      const canRight = container.scrollLeft + container.clientWidth < container.scrollWidth - 2;
      container.classList.toggle('fade-left', canLeft);
      container.classList.toggle('fade-right', canRight);
    });
    return () => cancelAnimationFrame(id);
  }, [isOpen, searchOpen, providerTab, providerTabs.length]);

  useEffect(() => {
    if (!isOpen) return;
    setKbIndex(-1);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    if (searchOpen && searchQuery.trim() && filteredModels.length > 0) {
      setKbIndex(0);
    } else {
      setKbIndex(-1);
    }
  }, [isOpen, searchOpen, searchQuery, filteredModels.length]);

  useEffect(() => {
    if (!isOpen || kbIndex < 0) return;
    rowRefs.current[kbIndex]?.scrollIntoView({ block: 'nearest' });
  }, [isOpen, kbIndex, filteredModels]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const inSearchInput = document.activeElement === searchInputRef.current;
      const inExternalInput =
        !inSearchInput &&
        document.activeElement instanceof HTMLElement &&
        !popoverRef.current?.contains(document.activeElement) &&
        (document.activeElement.tagName === 'INPUT' ||
          document.activeElement.tagName === 'TEXTAREA' ||
          document.activeElement.isContentEditable);

      if (e.key === '/' && !searchOpen && !inSearchInput && !inExternalInput) {
        e.preventDefault();
        setSearchOpen(true);
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        resetAimState();
        lastDrilledPosRef.current = null;
        if (filteredModels.length === 0) return;
        setKbIndex((i) => (i < 0 ? 0 : (i + 1) % filteredModels.length));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        resetAimState();
        lastDrilledPosRef.current = null;
        if (filteredModels.length === 0) return;
        setKbIndex((i) => (i <= 0 ? filteredModels.length - 1 : i - 1));
      } else if (e.key === 'ArrowRight') {
        if (inSearchInput && searchQuery.length > 0) return;
        const focused = filteredModels[kbIndex] ?? currentModel;
        if (focused) {
          resetAimState();
          lastDrilledPosRef.current = null;
          commitDrilledId(focused.id);
        }
      } else if (e.key === 'ArrowLeft' && drilledId) {
        if (inSearchInput && searchQuery.length > 0) return;
        e.preventDefault();
        resetAimState();
        lastDrilledPosRef.current = null;
        commitDrilledId(null);
      } else if (e.key === 'Enter' && kbIndex >= 0 && filteredModels[kbIndex]) {
        e.preventDefault();
        resetAimState();
        lastDrilledPosRef.current = null;
        selectModel(filteredModels[kbIndex]!.id);
        triggerQuietConfirm();
        setActivePopover(null);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        resetAimState();
        lastDrilledPosRef.current = null;
        if (searchOpen) {
          setSearchOpen(false);
          setSearchQuery('');
        } else if (drilledId) {
          commitDrilledId(null);
        } else {
          setActivePopover(null);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, searchOpen, searchQuery, filteredModels, kbIndex, drilledId, currentModel, selectModel, setActivePopover, commitDrilledId, resetAimState]);

  const openList = (e: React.MouseEvent) => {
    e.stopPropagation();
    resetAimState();
    lastDrilledPosRef.current = null;
    if (isOpen && !drilledId) {
      setActivePopover(null);
      return;
    }
    const targetTab =
      (currentModel && providerTabs.some((t) => t.id === currentModel.providerId)
        ? currentModel.providerId
        : providerTabs.find((t) => t.id !== 'pinned')?.id) ?? 'pinned';
    setProviderTab(targetTab);
    commitDrilledId(null);
    setActivePopover('model');
  };

  const openDrill = (e: React.MouseEvent) => {
    e.stopPropagation();
    resetAimState();
    lastDrilledPosRef.current = null;
    if (!currentModel) {
      openSettings('providers');
      return;
    }
    if (isOpen && drilledId === currentModel.id) {
      setActivePopover(null);
      return;
    }
    if (e.detail > 0) {
      const clickPoint: AimPoint = { x: e.clientX, y: e.clientY };
      lastDrilledPosRef.current = clickPoint;
      corridorOriginRef.current = clickPoint;
      corridorUpdatedAtRef.current = performance.now();
      lastAimProgressXRef.current = clickPoint.x;
    }
    setProviderTab(currentModel.providerId);
    setActivePopover('model');
    commitDrilledId(currentModel.id);
  };

  const activeGroupLabel =
    searchOpen && searchQuery.trim()
      ? `搜索结果 · ${filteredModels.length}`
      : providerTab === 'pinned'
        ? '常用置顶'
        : (providerTabs.find((t) => t.id === providerTab)?.label ?? '模型');

  const providerNameById = useMemo(
    () => new Map(providers.map((p) => [p.id, p.name])),
    [providers]
  );

  const resolvedEffort = currentModel
    ? (currentModel.id === activeModelId ? activeEffort : currentModel.defaultEffort)
    : undefined;
  const hasEffortTag = Boolean(currentModel && resolvedEffort && currentModel.supportedEfforts.length > 0);

  return (
    <div className="popover-anchor model-popover-anchor">
      <div className={`model-split-trigger${isOpen ? ' open' : ''}${confirmFlash ? ' quiet-confirm' : ''}`}>
        <button
          type="button"
          className="mst-main"
          title={currentModel ? `${currentModel.displayName} — 点击切换模型` : '切换模型'}
          onClick={openList}
        >
          {currentModel && (
            <ProviderBrandIcon
              provider={currentModel.providerId}
              name={providerNameById.get(currentModel.providerId)}
            />
          )}
          <span className="mst-main-label truncate">
            {currentModel ? currentModel.displayName : '未启用模型'}
          </span>
        </button>
        {hasEffortTag ? (
          <>
            <span className="mst-divider" aria-hidden="true" />
            <button
              type="button"
              className="mst-effort"
              title={`${formatParam(currentModel!)} — 直接调节当前模型思考层级与参数`}
              onClick={openDrill}
            >
              <span>{THINKING_EFFORT_META[resolvedEffort!].shortLabel}</span>
            </button>
          </>
        ) : !currentModel ? (
          <>
            <span className="mst-divider" aria-hidden="true" />
            <button
              type="button"
              className="mst-effort"
              title="前往配置模型提供方"
              onClick={openDrill}
            >
              <span>去配置</span>
            </button>
          </>
        ) : null}
      </div>

      {/* Bottom-Gravity Model Selector Popover */}
      <div
        ref={popoverRef}
        className={`popover elevated-popover model-popover${popoverPhase === 'open' ? ' open' : popoverPhase === 'closing' ? ' closing' : ''}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div id="modelListPanel">
          <div className="ms-top-meta">
            <span>{activeGroupLabel}</span>
            <span className="mono" style={{ fontSize: 11, opacity: 0.72 }}>
              {filteredModels.length} 项
            </span>
          </div>

          <div
            className={`ms-list${isAimingSide ? ' aiming-side' : ''}`}
            role="listbox"
            onScroll={() => resetAimState()}
          >
            {filteredModels.length === 0 ? (
              <div className="ms-empty">
                {providerTab === 'pinned' && !searchQuery
                  ? '暂无常用置顶模型，点开任意模型参数即可置顶'
                  : '未找到匹配的模型'}
              </div>
            ) : (
              filteredModels.map((m, idx) => {
                const isSelected = m.id === activeModelId;
                const isPinned = pinnedModelIds.includes(m.id);
                const isDrilled = drilledId === m.id;
                const showProviderIco = providerTab === 'pinned' || (searchOpen && searchQuery.trim().length > 0);

                return (
                  <div
                    key={m.id}
                    ref={(el) => {
                      rowRefs.current[idx] = el;
                    }}
                    role="option"
                    aria-selected={isSelected}
                    className={`model-row${isSelected ? ' selected' : ''}${isDrilled ? ' side-target' : ''}${idx === kbIndex ? ' kb-focus' : ''}`}
                    onMouseEnter={(e) => {
                      handleCandidateRowEnter(m.id, { x: e.clientX, y: e.clientY }, false);
                    }}
                    onMouseMove={(e) => {
                      if (drilledIdRef.current === m.id) {
                        lastDrilledPosRef.current = { x: e.clientX, y: e.clientY };
                      }
                    }}
                    onMouseLeave={() => {
                      if (pendingModelIdRef.current === m.id) {
                        pendingModelIdRef.current = null;
                        clearDwellTimer();
                        setIsAimingSide(false);
                      }
                    }}
                    onClick={() => {
                      resetAimState();
                      lastDrilledPosRef.current = null;
                      selectModel(m.id);
                      triggerQuietConfirm();
                      setActivePopover(null);
                    }}
                  >
                    <div className="model-row-left">
                      <span className="model-check">
                        {isSelected && <Check size={13} strokeWidth={2.2} />}
                      </span>
                      {showProviderIco && (
                        <ProviderBrandIcon
                          provider={m.providerId}
                          name={providerNameById.get(m.providerId)}
                        />
                      )}
                      <span className="truncate">{m.displayName}</span>
                      {m.isNew && <span className="badge-new">New</span>}
                      {isPinned && !showProviderIco && (
                        <span className="pin-dot" title="已置顶">
                          <Pin size={11} strokeWidth={1.8} />
                        </span>
                      )}
                    </div>

                    <button
                      type="button"
                      className="param-chip"
                      title="展开右侧思考强度面板 (→)"
                      onMouseEnter={(e) => {
                        handleCandidateRowEnter(m.id, { x: e.clientX, y: e.clientY }, true);
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        resetAimState();
                        lastDrilledPosRef.current = { x: e.clientX, y: e.clientY };
                        commitDrilledId(m.id);
                      }}
                    >
                      {formatParam(m)} ›
                    </button>
                  </div>
                );
              })
            )}
          </div>

          <div className="ms-bottom-bar">
            {!searchOpen && (
              <>
                <div className="provider-tabs-wrap">
                  <div className="provider-tabs" ref={tabsScrollRef}>
                    {providerTabs.map((tab) => {
                      const active = providerTab === tab.id;
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          className={`provider-tab${active ? ' active' : ''}`}
                          title={tab.label}
                          onClick={() => {
                            resetAimState();
                            lastDrilledPosRef.current = null;
                            setProviderTab(tab.id);
                            setKbIndex(-1);
                          }}
                        >
                          <ProviderBrandIcon provider={tab.id} name={tab.name} colored={active} />
                          <span className="pt-label">{tab.label}</span>
                        </button>
                      );
                    })}
                  </div>
                  <div className="ms-tabs-fade left" aria-hidden="true" />
                  <div className="ms-tabs-fade right" aria-hidden="true" />
                </div>

                <button
                  type="button"
                  className="ms-header-btn"
                  title="配置模型提供方与 API Key"
                  onClick={() => {
                    setActivePopover(null);
                    openSettings('providers');
                  }}
                >
                  <Plus size={14} strokeWidth={1.6} />
                </button>
                <button
                  type="button"
                  className="ms-header-btn"
                  title="搜索全部模型 (/)"
                  onClick={() => setSearchOpen(true)}
                >
                  <Search size={14} strokeWidth={1.6} />
                </button>
              </>
            )}

            <div className={`ms-search-bar${searchOpen ? ' open' : ''}`}>
              <Search size={13.5} strokeWidth={1.6} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
              <input
                ref={searchInputRef}
                className="ms-search-input"
                type="text"
                placeholder="搜索全部厂商模型（如 opus / flash / 1M）…"
                value={searchQuery}
                onChange={(e) => {
                  resetAimState();
                  lastDrilledPosRef.current = null;
                  setSearchQuery(e.target.value);
                }}
              />
              <button
                type="button"
                className="ms-header-btn"
                style={{ width: 20, height: 20 }}
                title="退出搜索 (Esc)"
                onClick={() => {
                  resetAimState();
                  lastDrilledPosRef.current = null;
                  setSearchOpen(false);
                  setSearchQuery('');
                }}
              >
                <X size={12} strokeWidth={1.8} />
              </button>
            </div>
          </div>
        </div>

        {/* Right-Side Companion Thinking Effort Panel */}
        <div
          ref={sidePanelRef}
          className={`model-side-panel elevated-popover${sidePhase === 'open' ? ' open' : sidePhase === 'closing' ? ' closing' : ''}`}
          onMouseEnter={() => {
            resetAimState();
            lastDrilledPosRef.current = null;
          }}
        >
          {renderedDrilledModel && (
            <>
              <div className="side-header">
                <div className="side-title-wrap">
                  <ProviderBrandIcon provider={renderedDrilledModel.providerId} colored />
                  <span className="truncate">{renderedDrilledModel.displayName}</span>
                </div>
                <button
                  type="button"
                  className={`pin-toggle-btn${pinnedModelIds.includes(renderedDrilledModel.id) ? ' pinned' : ''}`}
                  title={pinnedModelIds.includes(renderedDrilledModel.id) ? '取消置顶' : '置顶到「常用」分组'}
                  onClick={() => togglePinModel(renderedDrilledModel.id)}
                >
                  <Pin size={13.5} strokeWidth={1.6} />
                </button>
              </div>

              <div className="side-section-label">思考强度</div>
              {renderedDrilledModel.supportedEfforts.length > 0 ? (
                <div className="effort-list">
                  {(renderedDrilledModel.supportedEfforts.includes('auto')
                    ? renderedDrilledModel.supportedEfforts
                    : (['auto', ...renderedDrilledModel.supportedEfforts] as const)
                  ).map((level) => {
                    const meta = THINKING_EFFORT_META[level];
                    const isCurrent =
                      renderedDrilledModel.id === activeModelId
                        ? activeEffort === level
                        : renderedDrilledModel.defaultEffort === level;
                    return (
                      <button
                        key={level}
                        type="button"
                        className={`effort-option${isCurrent ? ' active' : ''}`}
                        title={`${meta.label} — ${meta.hint}`}
                        onClick={() => {
                          selectModel(renderedDrilledModel.id, level);
                          triggerQuietConfirm();
                          setActivePopover(null);
                        }}
                      >
                        <span className="effort-option-main">
                          <span className="effort-option-label">{meta.shortLabel}</span>
                          <span className="effort-option-sub truncate">{meta.hint}</span>
                        </span>
                        <span className="effort-option-check">
                          {isCurrent && <Check size={13.5} strokeWidth={2.2} />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="effort-unsupported">该模型为极速直出模式，无额外思考档位。</div>
              )}

              <div className="side-meta-footer">
                <div className="side-meta-row">
                  <span className="side-meta-label">上下文</span>
                  <span className="side-meta-val mono">{renderedDrilledModel.contextLabel}</span>
                </div>
                <div className="side-meta-row">
                  <span className="side-meta-val truncate" style={{ color: 'var(--text-muted)', fontSize: 11 }}>
                    {renderedDrilledModel.capabilitiesSummary}
                  </span>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
