import { Check, ChevronDown, Globe, Settings2 } from 'lucide-react';
import {
  DEFAULT_WEB_SEARCH_SETTINGS,
  isSearchProviderReady,
} from '@quiet-agent/core';
import { useAppStore } from '../store/useAppStore';
import { ProviderBrandIcon } from './icons/BrandAndProviderIcons';

export function WebSearchSelector() {
  const webSearch = useAppStore((s) => s.settings.webSearch) ?? DEFAULT_WEB_SEARCH_SETTINGS;
  const searchProviders = useAppStore((s) => s.searchProviders);
  const activePopover = useAppStore((s) => s.activePopover);
  const setActivePopover = useAppStore((s) => s.setActivePopover);
  const setWebSearchEnabled = useAppStore((s) => s.setWebSearchEnabled);
  const setActiveSearchProvider = useAppStore((s) => s.setActiveSearchProvider);
  const openSettings = useAppStore((s) => s.openSettings);

  const isOpen = activePopover === 'search';
  const readyProviders = searchProviders.filter((p) => isSearchProviderReady(p));
  const activeProvider =
    searchProviders.find((p) => p.id === webSearch.activeProviderId) ?? readyProviders[0];
  const activeReady = isSearchProviderReady(activeProvider);
  const isOn = Boolean(webSearch.enabled && activeReady);

  const triggerLabel = isOn && activeProvider ? activeProvider.name : '联网搜索';

  const handleToggleSearch = () => {
    if (readyProviders.length === 0) {
      setActivePopover(isOpen ? null : 'search');
      return;
    }
    if (isOpen) {
      setActivePopover(null);
    }
    setWebSearchEnabled(!isOn);
  };

  return (
    <div className="search-anchor-wrap">
      <span className="composer-toolbar-sep" aria-hidden="true" />
      <div className="perm-aligned-anchor">
        <div
          className={`search-split-pill${isOpen ? ' open' : ''}${isOn ? ' is-active' : ''}`}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setActivePopover(isOpen ? null : 'search');
          }}
        >
          <button
            type="button"
            className="search-split-main"
            aria-pressed={isOn}
            title={
              readyProviders.length === 0
                ? '尚未配置联网搜索 API，点击前往配置'
                : isOn && activeProvider
                  ? `已开启联网搜索（${activeProvider.name}），点击关闭`
                  : `点击开启联网搜索（${activeProvider?.name ?? readyProviders[0]!.name}）`
            }
            onClick={(e) => {
              e.stopPropagation();
              handleToggleSearch();
            }}
          >
            <Globe size={13.5} strokeWidth={1.6} className="search-trig-icon" />
            <span className="search-trig-label">{triggerLabel}</span>
          </button>

          <span className="search-split-divider" aria-hidden="true" />

          <button
            type="button"
            className="search-split-caret"
            aria-expanded={isOpen}
            aria-haspopup="dialog"
            title="选择搜索提供商或管理配置"
            onClick={(e) => {
              e.stopPropagation();
              setActivePopover(isOpen ? null : 'search');
            }}
          >
            <ChevronDown className="perm-trig-chevron" size={12} strokeWidth={1.6} />
          </button>
        </div>

        <div
          className={`search-aligned-menu elevated-popover${isOpen ? ' open' : ''}`}
          role="dialog"
          aria-label="选择联网搜索提供商"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="search-pop-section-head">
            <span>搜索提供商</span>
            {activeProvider && activeReady && (
              <span className="search-pop-status">
                {isOn ? '已开启' : '未开启'}
              </span>
            )}
          </div>

          {readyProviders.length > 0 ? (
            <div className="search-pop-list">
              {readyProviders.map((provider) => {
                const selected = provider.id === activeProvider?.id;
                return (
                  <button
                    key={provider.id}
                    type="button"
                    className={`search-pop-item${selected ? ' selected' : ''}`}
                    onClick={() => {
                      setActiveSearchProvider(provider.id);
                      if (!webSearch.enabled) {
                        setWebSearchEnabled(true);
                      }
                      setActivePopover(null);
                    }}
                  >
                    <ProviderBrandIcon
                      provider={provider.type}
                      name={provider.name}
                      colored={selected}
                    />
                    <div className="search-pop-item-body">
                      <span className="search-pop-item-name truncate">{provider.name}</span>
                      <span className="search-pop-item-meta">
                        {provider.supportsScrape && webSearch.commonOptions.enableScrape
                          ? '搜索 · 网页抓取'
                          : '网页搜索'}
                      </span>
                    </div>
                    {selected && (
                      <span className="perm-check" aria-hidden="true">
                        <Check size={13.5} strokeWidth={2.2} />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="search-pop-empty">
              尚未配置可用的搜索 API。支持 Tavily、Exa、博查、智谱、DeepSeek、Kimi、Brave、Serper、SearXNG 等 18 种搜索服务。
            </div>
          )}

          <div className="perm-menu-footer">
            <div className="perm-footer-actions">
              <button
                type="button"
                className="perm-footer-btn primary"
                style={{ width: '100%', justifyContent: 'center' }}
                onClick={() => openSettings('search')}
              >
                <Settings2 size={11.5} strokeWidth={1.7} />
                <span>{readyProviders.length > 0 ? '管理搜索 API 与参数' : '配置搜索 API'}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
