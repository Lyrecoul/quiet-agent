import type { PermissionPresetId, ProviderId } from '@quiet-agent/core';

// Monochrome currentColor SVGs (imported raw so they seamlessly adapt to light & dark Ink themes)
import openaiRaw from '../../assets/provider-icons/openai.svg?raw';
import openrouterRaw from '../../assets/provider-icons/openrouter.svg?raw';
import ollamaRaw from '../../assets/provider-icons/ollama.svg?raw';
import groqRaw from '../../assets/provider-icons/groq.svg?raw';
import xaiRaw from '../../assets/provider-icons/xai.svg?raw';
import grokRaw from '../../assets/provider-icons/grok.svg?raw';
import githubRaw from '../../assets/provider-icons/github.svg?raw';
import vercelRaw from '../../assets/provider-icons/vercel.svg?raw';

// Multi-color SVGs / PNGs (imported as static asset URLs to isolate internal SVG gradient IDs)
import geminiColorUrl from '../../assets/provider-icons/gemini-color.svg';
import claudeColorUrl from '../../assets/provider-icons/claude-color.svg';
import deepseekColorUrl from '../../assets/provider-icons/deepseek-color.svg';
import siliconflowUrl from '../../assets/provider-icons/siliconflow.svg';
import kimiColorUrl from '../../assets/provider-icons/kimi-color.svg';
import qwenColorUrl from '../../assets/provider-icons/qwen-color.svg';
import zhipuColorUrl from '../../assets/provider-icons/zhipu-color.svg';
import doubaoColorUrl from '../../assets/provider-icons/doubao-color.svg';
import minimaxColorUrl from '../../assets/provider-icons/minimax-color.svg';
import mistralColorUrl from '../../assets/provider-icons/mistral-color.svg';
import perplexityColorUrl from '../../assets/provider-icons/perplexity-color.svg';
import cerebrasColorUrl from '../../assets/provider-icons/cerebras-color.svg';
import nvidiaColorUrl from '../../assets/provider-icons/nvidia-color.svg';
import stepfunColorUrl from '../../assets/provider-icons/stepfun-color.svg';
import hunyuanColorUrl from '../../assets/provider-icons/hunyuan-color.svg';
import cohereColorUrl from '../../assets/provider-icons/cohere-color.svg';
import cloudflareColorUrl from '../../assets/provider-icons/cloudflare-color.svg';
import aihubmixColorUrl from '../../assets/provider-icons/aihubmix-color.svg';
import ai302Url from '../../assets/provider-icons/302ai.svg';
import braveUrl from '../../assets/provider-icons/brave.svg';
import firecrawlUrl from '../../assets/provider-icons/firecrawl.svg';
import jinaUrl from '../../assets/provider-icons/jina.svg';
import metasoUrl from '../../assets/provider-icons/metaso.svg';
import searxngUrl from '../../assets/provider-icons/searxng.svg';
import tavilyUrl from '../../assets/provider-icons/tavily.png';
import exaUrl from '../../assets/provider-icons/exa.png';
import linkupUrl from '../../assets/provider-icons/linkup.png';

type IconAsset =
  | { kind: 'raw'; svg: string }
  | { kind: 'img'; src: string };

const ICON_BY_KEY: Record<string, IconAsset> = {
  openai: { kind: 'raw', svg: openaiRaw },
  anthropic: { kind: 'img', src: claudeColorUrl },
  google: { kind: 'img', src: geminiColorUrl },
  deepseek: { kind: 'img', src: deepseekColorUrl },
  openrouter: { kind: 'raw', svg: openrouterRaw },
  siliconflow: { kind: 'img', src: siliconflowUrl },
  moonshot: { kind: 'img', src: kimiColorUrl },
  dashscope: { kind: 'img', src: qwenColorUrl },
  zhipu: { kind: 'img', src: zhipuColorUrl },
  volcengine: { kind: 'img', src: doubaoColorUrl },
  minimax: { kind: 'img', src: minimaxColorUrl },
  groq: { kind: 'raw', svg: groqRaw },
  xai: { kind: 'raw', svg: xaiRaw },
  mistral: { kind: 'img', src: mistralColorUrl },
  ollama: { kind: 'raw', svg: ollamaRaw },
  perplexity: { kind: 'img', src: perplexityColorUrl },
  cerebras: { kind: 'img', src: cerebrasColorUrl },
  nvidia: { kind: 'img', src: nvidiaColorUrl },
  stepfun: { kind: 'img', src: stepfunColorUrl },
  hunyuan: { kind: 'img', src: hunyuanColorUrl },
  cohere: { kind: 'img', src: cohereColorUrl },
  cloudflare: { kind: 'img', src: cloudflareColorUrl },
  aihubmix: { kind: 'img', src: aihubmixColorUrl },
  '302ai': { kind: 'img', src: ai302Url },
  github: { kind: 'raw', svg: githubRaw },
  vercel: { kind: 'raw', svg: vercelRaw },
  grok: { kind: 'raw', svg: grokRaw },
  kimi: { kind: 'img', src: kimiColorUrl },
  doubao: { kind: 'img', src: doubaoColorUrl },
  brave: { kind: 'img', src: braveUrl },
  firecrawl: { kind: 'img', src: firecrawlUrl },
  jina: { kind: 'img', src: jinaUrl },
  metaso: { kind: 'img', src: metasoUrl },
  searxng: { kind: 'img', src: searxngUrl },
  tavily: { kind: 'img', src: tavilyUrl },
  exa: { kind: 'img', src: exaUrl },
  linkup: { kind: 'img', src: linkupUrl },
};

const FUZZY_ICON_MATCHERS: Array<[RegExp, string]> = [
  [/openai|gpt/i, 'openai'],
  [/anthropic|claude/i, 'anthropic'],
  [/google|gemini/i, 'google'],
  [/deepseek/i, 'deepseek'],
  [/openrouter/i, 'openrouter'],
  [/siliconflow|硅基/i, 'siliconflow'],
  [/moonshot|kimi|月之暗面/i, 'moonshot'],
  [/dashscope|qwen|alibaba|百炼|通义/i, 'dashscope'],
  [/zhipu|智谱|glm/i, 'zhipu'],
  [/volc|doubao|豆包|火山|bytedance/i, 'volcengine'],
  [/minimax/i, 'minimax'],
  [/groq/i, 'groq'],
  [/grok/i, 'grok'],
  [/\bxai\b/i, 'xai'],
  [/mistral/i, 'mistral'],
  [/ollama/i, 'ollama'],
  [/perplexity/i, 'perplexity'],
  [/cerebras/i, 'cerebras'],
  [/nvidia/i, 'nvidia'],
  [/stepfun|阶跃/i, 'stepfun'],
  [/hunyuan|混元/i, 'hunyuan'],
  [/cohere/i, 'cohere'],
  [/cloudflare/i, 'cloudflare'],
  [/aihubmix/i, 'aihubmix'],
  [/302\.?ai/i, '302ai'],
  [/github/i, 'github'],
  [/vercel/i, 'vercel'],
  [/tavily/i, 'tavily'],
  [/\bexa\b/i, 'exa'],
  [/brave/i, 'brave'],
  [/firecrawl/i, 'firecrawl'],
  [/jina/i, 'jina'],
  [/metaso|秘塔/i, 'metaso'],
  [/searxng/i, 'searxng'],
  [/linkup/i, 'linkup'],
];

function resolveIconAsset(provider: string, name?: string): IconAsset | null {
  if (ICON_BY_KEY[provider]) return ICON_BY_KEY[provider]!;
  const haystack = `${provider} ${name ?? ''}`;
  for (const [re, key] of FUZZY_ICON_MATCHERS) {
    if (re.test(haystack)) {
      return ICON_BY_KEY[key] ?? null;
    }
  }
  return null;
}

/**
 * Kept as a no-op mount point for backwards compatibility.
 */
export function SharedSvgDefs() {
  return null;
}

export function BrandStarIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 2.5c.6 5.2 2.8 7.4 8 8-5.2.6-7.4 2.8-8 8-.6-5.2-2.8-7.4-8-8 5.2-.6 7.4-2.8 8-8Z" />
    </svg>
  );
}

export function AnimatedFolderIcon() {
  return (
    <svg
      className="folder-anim-svg"
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path
        className="folder-back"
        d="M3 7a2 2 0 0 1 2-2h4.2l1.9 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"
      />
      <path className="folder-paper" d="M7 10.5h10" strokeWidth="1.4" />
      <path
        className="folder-front"
        d="M3 10.5a1.5 1.5 0 0 1 1.5-1.5h15a1.5 1.5 0 0 1 1.5 1.5V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-6.5Z"
      />
    </svg>
  );
}

export function ProviderBrandIcon({
  provider,
  name,
  colored = false,
}: {
  provider: ProviderId | 'pinned';
  name?: string;
  colored?: boolean;
}) {
  const cls = colored ? 'p-svg colored' : 'p-svg';
  if (provider === 'pinned') {
    return (
      <span className={cls}>
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
        </svg>
      </span>
    );
  }

  const asset = resolveIconAsset(provider, name);
  if (asset?.kind === 'raw') {
    return <span className={cls} dangerouslySetInnerHTML={{ __html: asset.svg }} />;
  }
  if (asset?.kind === 'img') {
    return (
      <span className={cls}>
        <img src={asset.src} alt="" draggable={false} />
      </span>
    );
  }

  return (
    <span className={cls}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <rect x="4" y="4" width="16" height="16" rx="4" />
        <path d="M9 9h6v6H9z" />
      </svg>
    </span>
  );
}

export function PermissionShieldIcon({ preset }: { preset: PermissionPresetId }) {
  switch (preset) {
    case 'review':
      return (
        <svg width="14.5" height="14.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
          <circle cx="12" cy="11" r="2.2" />
        </svg>
      );
    case 'default':
      return (
        <svg width="14.5" height="14.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
          <rect width="6" height="5" x="9" y="10" rx="1" />
        </svg>
      );
    case 'auto':
      return (
        <svg width="14.5" height="14.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
          <path d="M12 8v4" />
          <path d="M10 10h4" />
        </svg>
      );
    case 'turbo':
      return (
        <svg width="14.5" height="14.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
          <path d="M12 8v4" />
          <path d="M12 15.5h.01" />
        </svg>
      );
  }
}
