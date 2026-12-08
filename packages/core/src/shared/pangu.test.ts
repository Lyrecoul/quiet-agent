import { describe, expect, it } from 'vitest';
import {
  isCjkCharCode,
  needsPanguBoundarySpace,
  needsPanguSpacing,
  panguSpacing,
} from './pangu.js';

describe('panguSpacing', () => {
  it('adds spaces between CJK and Latin letters or digits', () => {
    expect(panguSpacing('使用React19和TypeScript构建')).toBe('使用 React19 和 TypeScript 构建');
    expect(panguSpacing('2026年12月8日')).toBe('2026 年 12 月 8 日');
    expect(panguSpacing('第3章:核心原理')).toBe('第 3 章:核心原理');
    expect(panguSpacing('支持PNG、JPG、WebP、AVIF格式')).toBe('支持 PNG、JPG、WebP、AVIF 格式');
    expect(panguSpacing('把繁琐交给Agent，让文字慢慢成形')).toBe('把繁琐交给 Agent，让文字慢慢成形');
  });

  it('handles percentages, currencies, temperatures, C++/C#, and shortcuts', () => {
    expect(panguSpacing('性能提升50%以上')).toBe('性能提升 50% 以上');
    expect(panguSpacing('共花费$100美元')).toBe('共花费 $100 美元');
    expect(panguSpacing('延迟约~50ms左右')).toBe('延迟约 ~50ms 左右');
    expect(panguSpacing('室温25℃很舒适')).toBe('室温 25℃ 很舒适');
    expect(panguSpacing('使用C++和C#编写插件')).toBe('使用 C++ 和 C# 编写插件');
    expect(panguSpacing('按⌘K打开命令面板')).toBe('按 ⌘K 打开命令面板');
  });

  it('handles half-width brackets and paired quotes cleanly without inner padding', () => {
    expect(panguSpacing('模型提供方(Providers)管理')).toBe('模型提供方 (Providers) 管理');
    expect(panguSpacing('中文[tag]测试')).toBe('中文 [tag] 测试');
    expect(panguSpacing('她说"你好"然后离开')).toBe('她说 "你好" 然后离开');
    expect(panguSpacing('输入`pnpm test`运行测试')).toBe('输入 `pnpm test` 运行测试');
    // Unpaired quote stays safe
    expect(panguSpacing('"中文')).toBe('"中文');
  });

  it('preserves full-width punctuation, hashtags, compact CJK slashes, and whitespace', () => {
    expect(panguSpacing('请打开「设置」页面（默认主题）。')).toBe('请打开「设置」页面（默认主题）。');
    expect(panguSpacing('#标签')).toBe('#标签');
    expect(panguSpacing('新建/重命名/删除')).toBe('新建/重命名/删除');
    expect(panguSpacing('  中文ABC  ')).toBe('  中文 ABC  ');
    expect(panguSpacing('\n\t中文123\n')).toBe('\n\t中文 123\n');
  });

  it('is strictly idempotent and returns original reference on fast-path skip', () => {
    const samples = [
      '',
      '纯中文排版测试，不需要任何修改。',
      'Pure English UI label 12345',
      '已经 排好 空格的 React 19 文本',
      '使用React19构建100%本地应用(Electron)',
    ];

    for (const s of samples) {
      const once = panguSpacing(s);
      const twice = panguSpacing(once);
      expect(twice).toBe(once);
    }

    expect(needsPanguSpacing('纯中文排版测试')).toBe(false);
    expect(needsPanguSpacing('Pure English 123')).toBe(false);
    expect(needsPanguSpacing('已加空格 React 19 文本')).toBe(false);
    expect(needsPanguSpacing('未加空格React19文本')).toBe(true);
  });

  it('detects CJK char codes and cross-node inline boundaries accurately', () => {
    expect(isCjkCharCode('中'.charCodeAt(0))).toBe(true);
    expect(isCjkCharCode('あ'.charCodeAt(0))).toBe(true);
    expect(isCjkCharCode('，'.charCodeAt(0))).toBe(false);
    expect(isCjkCharCode('A'.charCodeAt(0))).toBe(false);

    expect(needsPanguBoundarySpace('用'.charCodeAt(0), 'R'.charCodeAt(0))).toBe(true);
    expect(needsPanguBoundarySpace('t'.charCodeAt(0), '构'.charCodeAt(0))).toBe(true);
    expect(needsPanguBoundarySpace('%'.charCodeAt(0), '完'.charCodeAt(0))).toBe(true);
    expect(needsPanguBoundarySpace('用'.charCodeAt(0), '中'.charCodeAt(0))).toBe(false);
    expect(needsPanguBoundarySpace('a'.charCodeAt(0), 'b'.charCodeAt(0))).toBe(false);
    expect(needsPanguBoundarySpace('，'.charCodeAt(0), 'R'.charCodeAt(0))).toBe(false);
  });

  it('meets strict performance budgets for fast-path and mixed-text workloads', () => {
    const fastPathInputs = [
      '请打开设置页面，调整正文字体与阅读栏宽，让文字和想法慢慢成为自己的形状。',
      'OpenAI Responses / Anthropic Messages / Google Gemini API 2.5 Pro',
      '使用 React 19 和 TypeScript 构建本地优先的 Quiet Agent 工作台。',
      '128K context · 15.5 px · 1.75',
    ];

    const mixedInputs = [
      '使用React19和Electron36构建100%本地优先的Quiet Agent桌面工作台。',
      '支持PNG、JPG、WebP与AVIF图片，默认叠加15%–30%柔调滤镜。',
      '按⌘K打开命令面板，或输入`pnpm test`运行96项Vitest单元测试。',
      '模型提供方(Providers)已同步models.dev目录，共新增12个模型。',
    ];

    // Warm up JIT
    for (let i = 0; i < 500; i++) {
      panguSpacing(fastPathInputs[i & 3]!);
      panguSpacing(mixedInputs[i & 3]!);
    }

    // Benchmark 20,000 fast-path calls (simulating large DOM / already-spaced text)
    const t0 = performance.now();
    for (let i = 0; i < 20_000; i++) {
      panguSpacing(fastPathInputs[i & 3]!);
    }
    const fastElapsedMs = performance.now() - t0;

    // Benchmark 5,000 unspaced mixed-text calls (simulating heavy initial mount / streaming)
    const t1 = performance.now();
    for (let i = 0; i < 5_000; i++) {
      panguSpacing(mixedInputs[i & 3]!);
    }
    const mixedElapsedMs = performance.now() - t1;

    // Very generous upper bounds for CI variance while ensuring real sub-ms frame safety
    // (Typical runtime on modern CPU: ~2-5ms for 20k fast-path, ~5-15ms for 5k mixed)
    expect(fastElapsedMs).toBeLessThan(150);
    expect(mixedElapsedMs).toBeLessThan(250);
  });
});
