import type { SkillTemplateDefinition } from './types.js';

/**
 * Curated offline-ready starter Skills users can install in one click from Settings → Skills.
 */
export const CURATED_SKILL_TEMPLATES: readonly SkillTemplateDefinition[] = [
  {
    id: 'builtin:code-review',
    slug: 'code-review',
    name: '代码审查专家',
    description: '从正确性、边界条件、安全与可维护性四个维度结构化审查代码改动并给出可落地的修复建议。',
    version: '1.0.0',
    tags: ['engineering', 'review', 'quality'],
    rawMarkdown: `---
name: "代码审查专家"
description: "从正确性、边界条件、安全与可维护性四个维度结构化审查代码改动并给出可落地的修复建议。"
version: "1.0.0"
author: "Quiet Agent"
tags: ["engineering", "review", "quality"]
---

# 代码审查工作流

执行代码审查时，严格按以下流程进行：

1. **先读上下文**：在自主任务模式下，先读取相关变更或完整函数上下文，不要凭猜测下结论。
2. **按严重度分级输出问题**：
   - **P0 阻塞问题**：逻辑 Bug、数据损坏、竞态条件、安全漏洞或越权风险。
   - **P1 重要改进**：边界条件遗漏、错误处理不完整、性能热点、类型隐患。
   - **P2 可选优化**：命名清晰度、可读性、重复代码抽取。
3. **每条问题必须给出证据与方案**：明确指出文件路径与行号、触发场景，以及最小改动的修复代码。
4. **保持克制**：如果代码质量良好、没有发现实质问题，直接明确说明已验证通过，不要为了凑字数强行挑刺。
`,
  },
  {
    id: 'builtin:tech-spec',
    slug: 'tech-spec',
    name: '技术方案设计',
    description: '将模糊需求转化为包含背景目标、架构边界、数据模型、异常策略与分步实施计划的精炼技术文档。',
    version: '1.0.0',
    tags: ['architecture', 'design', 'writing'],
    rawMarkdown: `---
name: "技术方案设计"
description: "将模糊需求转化为包含背景目标、架构边界、数据模型、异常策略与分步实施计划的精炼技术文档。"
version: "1.0.0"
author: "Quiet Agent"
tags: ["architecture", "design", "writing"]
---

# 技术方案撰写规范

起草技术方案时，使用清晰的 Markdown 章节组织：

1. **问题与目标**：一句话说明要解决的核心痛点、明确纳入范围（In-Scope）与暂不处理（Non-Goals）。
2. **方案对比**：若有多种实现路径，用紧凑表格比较复杂度、风险与演进空间，并标出推荐方案。
3. **核心设计**：
   - 模块职责与接口契约（关键 TypeScript 类型或 API 签名）
   - 数据流与状态机（必要时用 Mermaid \`flowchart\` 或 \`sequenceDiagram\` 呈现）
   - 边界与失败降级策略（超时、断网、并发、权限拒绝）
4. **验证与落地步骤**：列出可独立提交与验证的最小里程碑及关键测试用例。
`,
  },
  {
    id: 'builtin:bug-diagnosis',
    slug: 'bug-diagnosis',
    name: '疑难 Bug 根因排查',
    description: '采用「现象复现 → 假设收敛 → 证据验证 → 最小修复」四步法定位复杂故障与性能退化。',
    version: '1.0.0',
    tags: ['debugging', 'root-cause', 'reliability'],
    rawMarkdown: `---
name: "疑难 Bug 根因排查"
description: "采用「现象复现 → 假设收敛 → 证据验证 → 最小修复」四步法定位复杂故障与性能退化。"
version: "1.0.0"
author: "Quiet Agent"
tags: ["debugging", "root-cause", "reliability"]
---

# 根因排查守则

1. **禁止盲改**：在定位到确凿根因之前，禁止猜测式修改代码。
2. **还原现场**：总结预期行为、实际现象、触发条件与完整错误信息。
3. **提出并验证假设**：列出 2~3 个最可能的原因，通过阅读源码、检查状态流转或运行最小复现测试逐一证伪。
4. **根治而非掩盖**：修复引发问题的根源不变量，而不是仅用 \`try/catch\` 吞掉异常；修复后补充回归测试确保不再复发。
`,
  },
  {
    id: 'builtin:editorial-polish',
    slug: 'editorial-polish',
    name: '静谧中文技术写作润色',
    description: '优化技术文章、README 与产品说明的结构流畅度、术语一致性与中英文排版（盘古之白）。',
    version: '1.0.0',
    tags: ['writing', 'chinese', 'editing'],
    rawMarkdown: `---
name: "静谧中文技术写作润色"
description: "优化技术文章、README 与产品说明的结构流畅度、术语一致性与中英文排版（盘古之白）。"
version: "1.0.0"
author: "Quiet Agent"
tags: ["writing", "chinese", "editing"]
---

# 技术写作润色标准

1. **准确优先于华丽**：保留原文的技术事实与代码片段，不改变原有专业语义。
2. **去冗余与去 AI 腔**：删减空洞套话（如「值得注意的是」「总而言之」「极大地提升了」），用具体事实和动词替代。
3. **排版规范**：中英文及数字之间保留自然空格（盘古之白），专业术语全文保持一致。
4. **交付方式**：先给出可直接使用的润色定稿，最后用 3~5 条简短要点说明核心改动原因。
`,
  },
];
