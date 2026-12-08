# Quiet Agent — Engineering Constitution, Architecture & Project State

> 本文件供人类开发者与 AI 编程助手在开启新会话时快速对齐项目现状、设计红线、工程约束与已知避坑清单。
> 建议每次开工前同时通读本文件与 `docs/design/DESIGN_SPEC.md`。

---

## 1. 项目定位与当前完成状态

- **产品定位**：Quiet Agent（「一本会自己干活的静谧笔记本」）—— 纯本地优先（Local-first）、零账号登录的桌面端 **Agent Harness**（Electron + Vite + React 19 + TypeScript + pnpm monorepo）。
- **核心目录**：项目位于 `/home/lyrecoul/下载/用户界面调研/quiet-agent/`（父目录中的 `design-showcase.html`、`DESIGN_SPEC.md`、`tokens.css` 与 `图标包/` 为原始设计资产，切勿随意破坏）。

### 已落地并验证通过的功能（MVP 核心已闭环）
1. **Core 协议与 Agent 运行时（`packages/core`）**
   - 统一 Item 化协议（`ConversationItem[]`）与语义流事件（`RunEvent`），浏览器安全入口 `.` 与 Node 专用入口 `./node` 严格分离。
   - **四大最新官方协议适配器**（均实现 `stream()`、`testConnection()`、`listModels()`，`formatProviderHttpError()` 统一解析可读错误）：
     - `openai-responses`（OpenAI Responses / Open Responses + 原生 `compact()`）
     - `anthropic-messages`（Claude `thinking: { type: "adaptive" }` + 根级 `output_config.effort` + `signature` 透传）
     - `google-gemini`（`thinkingConfig.thinkingLevel` / Gemini 2.5 `thinkingBudget: -1` + `thoughtSignature` 透传）
     - `openai-chat-compat`（DeepSeek / OpenRouter / SiliconFlow / Ollama 等兼容端点 + 工具调用回传 `reasoning_content` 防 400）
     - `fixture`（无 Key 本地回放夹具，供单测与离线调试）
   - **思考强度六档统一抽象**（`ThinkingEffort`）：`auto`（自动自适应）、`none`、`low`、`medium`、`high`、`xhigh`，已映射到四大官方协议原生语义。
   - **`models.dev` 社区模型目录接入**（`packages/core/src/providers/models-dev.ts`）：启动 24h 静默拉取与本地缓存（`models-dev.json`），自动补全各供应商 `/models` 缺失的上下文长度与视觉/思考/工具能力标签，离线优雅降级。
   - **四档权限治理与本地工作区工具**：`review` / `default` / `auto` / `turbo`，在 `packages/core/src/policy/permissions.ts` 强制拦截与审批；本地工具执行器 `LocalWorkspaceToolExecutor` 严格限制在绑定工作区目录边界内。
   - **单元测试**：6 套件 / 15 项测试全部通过（`permissions`、`fixture`、`adapters`、`models-dev`、`executor`、`agent-loop`）。
2. **Electron 主进程与安全存储（`apps/desktop/src/main` & `preload`）**
   - `LocalHarnessStorage` 管理全部本地持久化（路径：`app.getPath('userData')/quiet-agent-data/`，均采用 `.tmp` + `renameSync` 原子写入）：
     - `workspace.json`：`projects`、`conversations`、`itemsByConv`（Item 历史）、`artifactsByConv`
     - `settings.json`：主题、字体、栏宽、输出模式、选中模型、分模型思考档位（`modelEfforts`）、置顶模型等
     - `providers.json`：15 个默认内置供应商 + 自定义供应商配置（不含明文密钥）
     - `secrets.enc.json`：经 Electron `safeStorage`（OS 钥匙串）加密存储的 API Key
     - `models.json`：云端同步/预设/手动添加的模型目录与启停开关
     - `models-dev.json`：`models.dev/api.json` 精简能力快照
3. **纸感桌面前端（`apps/desktop/src/renderer`）**
   - **设计系统**：6 套纸感主题（默认 / 暖米 / 宣纸 / 竹青 / 雾灰 / 墨石）、实时字体/栏宽预览、Glisse 液态玻璃分段控件、渐进羽化顶栏与输入底座、Office 跟随光标、右侧可拖拽产物分屏。
   - **工作区侧边栏（`Sidebar.tsx` & `ContextMenu.tsx`）**：内联新建/重命名/删除文件夹与绑定本地目录、全部/仅置顶/进行中筛选、会话一键固定置顶与跨文件夹移动、运行中会话脉冲提示与侧边栏一键暂停/停止作业、延迟 420ms 悬停详情浮卡。
   - **对话舞台（`ConversationStage.tsx` & `MarkdownProse.tsx`）**：流式墨迹去雾显现（含 rAF 节流平滑队列、代码块逐行显现、Mermaid 草图到 SVG 显影）、非流式 172° 聚光灯瀑布浮现、可折叠低噪思考/工具时间轴、内联权限审批条、无 Toast 渐隐变形复制按钮（`CopyIconMorph`）、原地回滚重新生成（`regenerateTurn`）。
   - **模型提供方与选择器（`SettingsModal.tsx` & `ModelSelector.tsx`）**：15 个内置主流供应商 + `rikkahub_icons_collection` 官方 SVG 品牌图标（单色 `?raw` 适配暗黑主题，多色 `<img>` 隔离梯度 ID + 悬停绽放色）、主从三步式管理页（左右独立惯性滚动 + 动态上下羽化模糊 + 固定底部「添加供应商」）、宽敞右侧独立创建页（快捷模板 + 一键创建并拉取）、自绘 Portal 自动翻转下拉框（`QuietSelect`）、与输入浮岛 `ModelSelector` 严格 1:1 同步（底部厂商栏支持鼠标滚轮横向滚动 + 动态左右羽化模糊）。

---

## 2. UI & Design System Constitution（不可违背的视觉与交互宪法）

- 必须首先查阅 `docs/design/DESIGN_SPEC.md` 与 `apps/desktop/src/renderer/styles/tokens.css`，**严禁在业务组件中写死 Hex 颜色、任意圆角或魔法间距值**。
- 严格遵循「纸感编辑极简风」：壳层 `--bg-shell` 承托圆角纸面 `--bg-canvas`；Agent 回复无气泡，使用 `--font-prose`（默认 Serif）直接排版呈现。
- 严禁使用紫蓝渐变、发光描边、多层嵌套卡片；单屏仅允许一个强调色 `--accent`。
- 严禁在 `globals.css` 引入 Tailwind Preflight（会破坏衬线排版与 Markdown 列表样式）；全应用**禁止使用浏览器原生 `<select>`、原生复选框、`window.prompt()`、`window.confirm()`**（Electron `sandbox: true` 下 `window.prompt` 不可用，且原生控件破坏纸感一致性；下拉统一用 `QuietSelect`，开关用 `.quiet-switch`，重命名/新建用内联输入框）。
- 底部输入浮岛采用「底座 `mask-image` 渐进羽化（`--glass-dock-blur`）+ 薄雾输入岛（`--glass-bg-island` / `--glass-island-blur`）」，严禁在底座叠不透明纯色遮罩；`Glisse` 材质仅克制点缀浮层菜单与微控件。
- 图标统一使用 `Lucide`（`stroke-width: 1.5`）；模型商图标默认静置低饱和灰度，仅悬停或选中时绽放品牌色（`.p-svg`）。
- Agent 思考与工具调用态必须低噪音单行展示，可点击展开左侧细竖线时间轴，禁止堆叠大卡片。
- **禁止冗余 Toast 噪音**：有原位视觉状态变化的交互（复制按钮变绿勾、切换模型/思考强度/权限/置顶/主题）仅做平滑原位反馈，不弹角落 Toast。
- **读者优先滚动纪律**：
  - 严禁在 AI 流式输出期间自动滚底劫持用户阅读视野；仅在下方存在未读内容时显示手动跳转 `↓` 按钮。
  - 仅在「发送新消息 / 点击重新生成」进入 `streaming` 时，以及「非流式瀑布模式」正文刚渲染完成时（且用户未主动上翻历史），使用 `getBoundingClientRect()` 精确对齐到该轮顶端（常规模式 `topbar + 28px` 完整避开顶部羽化裙边；挂顶模式 `topbar + 4px`）。
- 设置窗口保持统一稳重尺寸（`min(900px, 94vw) × min(610px, 88vh)`），切换标签页不得突兀改变弹窗大小。

---

## 3. Harness Architecture Rules（架构红线）

- **Local-first & Zero Auth**：纯本地桌面端 Agent Harness，不引入账号登录/注册；API Key 必须通过 Electron `safeStorage` 加密存储，严禁明文落盘或传回 Renderer 状态。
- **Core 与 Electron 解耦**：所有协议类型、模型适配、`models.dev` 解析、权限策略、本地工具与状态机逻辑必须放在 `packages/core`，严禁在 `packages/core` 中 `import 'electron'`。
- **Item 化协议与不透明字段透传**：对话历史以 `ConversationItem[]` 为单一事实来源；多轮工具调用时，各模型厂商的 opaque 思考元数据（OpenAI `encrypted_content`、Anthropic `thinking.signature`、Gemini `thoughtSignature`、DeepSeek `reasoning_content`）必须在同协议续聊时原样回传，切换不同协议模型时由 `sanitizeItemsForProtocol` 安全降级。
- **权限边界强制在 Core 生效**：四档权限预设必须在本地工具执行前由 `packages/core/src/policy/permissions.ts` 强制拦截与审批，严禁仅在前端做 UI 拦截。
- **协议可测性**：新增或修改任何 Provider 适配器时，必须同步补充对应的单元测试 / SSE Fixture 测试，保证无 API Key 也能跑通完整回归。

---

## 4. 关键实现不变量与避坑清单（DO NOT REGRESS）

1. **Electron Preload 必须输出 CJS**：`apps/desktop/package.json` 声明了 `"type": "module"`，而 Electron `sandbox: true` 要求 preload 为 CommonJS。务必保留 `electron.vite.config.ts` 中的 `preload.build.rollupOptions.output = { format: 'cjs', entryFileNames: 'index.cjs' }`，主进程引用 `../preload/index.cjs`。
2. **Markdown 流式零闪烁**：`MarkdownProse.tsx` 中 `STATIC_MD_COMPONENTS` 必须保持模块级静态常量引用（通过 `StreamBlockContext` 传递动态状态），严禁在组件渲染函数内联创建 `components` 对象，否则每来一个 token 都会导致代码块与列表卸载重挂载、反复重播 `opacity: 0` 动画而长时间白屏。
3. **弹层关闭零 1 帧闪现**：`ModelSelector.tsx` 的 `popoverPhase` / `sidePhase` 必须使用同步 `useLayoutEffect` 切换 `open -> closing -> closed` 并配合 `lastDrilledModelRef`，严禁退回 `useEffect`（会产生 1 帧 `display: none` 闪烁）。
4. **滚动容器布局与防漂移**：
   - `.workspace-view` 必须保留 `display: flex; flex: 1; min-height: 0; position: relative;`；`.settings-body.providers-body` 必须保留 `display: flex; flex-direction: column; min-height: 0; overflow: hidden;`，否则子滚动区会被撑开导致不能滚动或左右共享滚动。
   - `.stage-scroll` 必须保留 `overflow-anchor: none;`，防止折叠思考栏或瀑布块渲染时 Chromium 隐式推动 `scrollTop`。
   - 嵌套使用 `useSmoothWheelScroll` 时依赖 `e.stopPropagation()` 与 `rebindKey` 处理动态挂载面板。
5. **模型选择器与设置页单一事实源**：`ModelSelector` 严格镜像 `providers` 与 `models` 的启用开关；凡在 `useAppStore` 修改供应商启停、模型启停、同步或删除操作，均需经过 `reconcileModelSelection` 同步兜底 `activeModelId` 并持久化。
6. **主进程/Preload 修改需重启 `pnpm dev`**：Vite HMR 仅热更 Renderer；修改 `apps/desktop/src/main/*`、`preload/*` 或被主进程引用的 `packages/core/src/*` 后，需重启 `pnpm dev` 使主进程生效。
7. **Node v26 下 Electron 安装异常兜底**：在 Node v26 环境中，`electron@36.9.5/install.js` 内置的 `extract-zip` 可能静默提前退出导致 `Error: Electron uninstall`（缺少 `dist/electron` 与 `path.txt`）。若重新 `pnpm install` 后触发此错误，可从 `~/.cache/electron/` 解压对应 zip 到 `node_modules/.pnpm/electron@36.9.5/node_modules/electron/dist/` 并在其上级目录写入 `path.txt`（内容为 `electron`）。

---

## 5. 常用开发与验证命令

在仓库父目录（`/home/lyrecoul/下载/用户界面调研`）执行：

```bash
pnpm --dir quiet-agent dev        # 启动 Electron 桌面端开发模式
pnpm --dir quiet-agent typecheck  # 全量 TypeScript 类型检查（core + main + preload + renderer）
pnpm --dir quiet-agent test       # 运行 packages/core 单元测试（Vitest）
pnpm --dir quiet-agent build      # 全量生产构建（Main + Preload + Renderer）
pnpm --dir quiet-agent dist:dir   # 本地快速打包解包验证（不生成安装包）
pnpm --dir quiet-agent dist       # 打包当前宿主机平台安装包（输出至 apps/desktop/release/<version>/）
```

每次代码改动后，至少应运行 `typecheck`（涉及 `core` 或状态逻辑时同时运行 `test`；涉及 `main`/`preload`/静态资源时额外运行 `build`）。

---

## 6. 后续演进路线（Backlog / Next Milestones）

- **存储层演进（可选优先项）**：当前所有会话存于单一 `workspace.json`，轻量零依赖；若需要支持海量长会话、全文检索（⌘K 搜正文）、单会话导入导出或分支对话树，建议平滑迁移为 **按会话拆分 JSONL（`conversations/<convId>.jsonl`）** 或 **本地 SQLite + FTS5**。
- **Milestone 4 — 打包与开源发布准备**：
  - 配置 `electron-builder`（Linux AppImage/deb、macOS dmg、Windows nsis）。
  - 编写 `CONTRIBUTING.md`（自定义 Provider 接入、`AuthStrategy` OAuth 订阅登录扩展、SSE Fixture 测试编写规范）。
  - 添加 GitHub Actions CI 工作流（`typecheck` + `test` + `build`）。
- **Phase 2 功能规划**：定时自动化任务（Scheduled Automations）、快捷键自定义编辑器、对话多分支（Branching）、MCP Server 接入管理、官方订阅 OAuth `AuthStrategy` 插件。
