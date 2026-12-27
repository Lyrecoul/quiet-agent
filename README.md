# Quiet Agent

> 纯本地优先的桌面端 AI Agent 工作台（Local-first Desktop AI Agent Harness）

Quiet Agent 是一个基于 **Electron + Vite + React 19 + TypeScript** 构建的纯本地、零账号登录、自带 API Key（BYOK）的桌面端 AI Agent 工作台与 Harness。它将多协议大模型统一接入、本地工作区工具执行、跨平台 OS 级安全沙箱、MCP / Skills 扩展生态与克制的纸感编辑排版体验结合在一起。

## 界面预览

![Quiet Agent 主工作台与产物分屏](docs/screenshots/workspace-split.png)

*主工作台（默认纸感主题）：侧边栏工作区、可折叠思考与沙箱工具时间轴、Markdown / KaTeX 排版与右侧代码产物分屏*

![Quiet Agent 墨石深色主题与架构文档预览](docs/screenshots/workspace-dark.png)

*墨石深色主题：右侧 Markdown 与 Mermaid 流程图实时预览*

| 多厂商模型选择器与六档思考强度面板 | 多协议模型提供方与密钥管理页 |
| :---: | :---: |
| ![多厂商模型选择器与六档思考强度面板](docs/screenshots/model-selector.png) | ![多协议模型提供方与密钥管理页](docs/screenshots/settings-providers.png) |

## 界面设计与交互巧思

除了底层的 Agent 能力，Quiet Agent 在阅读质感、排版细节和微交互上花了不少心思，尽量让长时间的复杂协作保持安静、跟手、不刺眼：

### 视觉材质与纸感美学

- **壳层托纸面与无气泡排版**：冷调壳层承托圆角纸面画布，Agent 回复取消聊天气泡，直接以默认衬线体（支持 Serif / Sans / Mono 三轨字体与窄 / 标准 / 宽三档阅读栏宽实时切换）排版呈现；单屏严格克制仅保留单一强调色，避免霓虹渐变与多层嵌套卡片。
- **6 套纸韵主题与自适应自定义背景**：内置默认、暖米、宣纸、竹青、雾灰、墨石 6 套主题；支持导入自定义纸面背景图，并提供原图 / 色彩融合（Harmony）/ 双色调水墨（Duotone）三种主题协调滤镜、可调柔焦模糊与居中阅读雾纱（Readability Scrim），兼顾氛围感与正文对比度。
- **动态渐进羽化与克制玻璃材质**：顶栏、底部输入底座、产物标签栏、设置列表与底部厂商栏均通过 `mask-image` 实现动态边缘羽化（滚动到边界时自动启闭，避免文字被生硬腰斩）；薄雾输入岛与 Glisse 液态玻璃分段控件仅克制用于浮层与微控件。
- **静置灰度 · 悬停绽放的品牌图标**：15 家模型服务商官方 SVG 图标默认静置低饱和灰度，仅在悬停或选中时绽放原生品牌色，降低常驻界面噪音。

### 阅读、排版与滚动体验

- **双输出显影模式**：流式输出通过 `requestAnimationFrame` 平滑队列实现「墨迹去雾显现」（代码块逐行显现、Mermaid 从草图平滑显影至 SVG，模块级静态节点引用保证零闪烁）；非流式模式提供 172° 聚光灯瀑布浮现。
- **读者优先的滚动纪律**：流式生成期间绝不强制滚底劫持正在回看历史的用户，仅在下方存在未读内容时显示手动回底按钮；发送新消息时精确避让顶部羽化区对齐新轮顶端；切换会话自动隔离并恢复各自精确滚动位置；搭配惯性平滑滚轮与 `overflow-anchor: none` 防布局漂移。
- **GPU 合成丝滑文本选区**：自定义选区背景引擎替代 Chromium 原生生硬跳变的 `::selection`，选区伸缩时平滑滑移并柔淡退场，同时避免破坏粘性气泡与顶栏的毛玻璃合成层。
- **数学公式原子选中与 LaTeX 无损复制**：划选包含 KaTeX 公式的段落时，公式整体呈干净实心高亮而非零碎字形碎片；复制时自动将混排公式还原为规范单行 Markdown LaTeX（`$...$` / `$$...$$`）。
- **中文阅读细节与长回复滚动索引**：内置高性能 DOM 自动盘古留白与 `text-autospace` 中西文呼吸感间距、代码块折叠与 GFM 脚注；长回复右侧自动生成按标题层级与要点组织的轻量滚动索引，一键跳转章节。

### 细腻的微交互与桌面手感

- **Office 风格平滑呼吸光标**：输入区通过镜像排版层实时同步光标坐标，键入与移动时呈现丝滑滑移与呼吸动效，并完整兼容中文输入法（IME）组合态。
- **二级菜单安全走廊瞄准（Menu Aim）**：在模型选择器中悬停展开右侧「思考强度」面板时，内置三角形安全走廊与 180ms 驻留防误触机制，鼠标斜向移向右侧面板不会误切到相邻模型行。
- **原位状态变形，拒绝 Toast 轰炸**：复制按钮采用双层交叉淡入与微缩模糊变形（原位变为绿勾）；模型切换、思考强度、权限档位、置顶与主题切换均以原位微动效反馈（含状态胶囊文字上滑与宽度平滑变形），避免角落弹窗打断心流。
- **低噪音时间轴与全自绘纸感控件**：多步思考与工具调用统一收束于左侧细竖线交错时间轴内，已处理审批自动收拢为折叠历史抽屉；全应用摒弃浏览器原生 `<select>` 与弹窗，采用支持自动视口翻转的 Portal 下拉菜单、内联重命名与延迟悬停会话详情浮卡。

## 核心功能

### 多协议模型统一接入与思考强度控制

- **统一 Item 协议与四大原生适配器**：以 `ConversationItem[]` 为单一事实来源，原生实现 `openai-responses`（含原生 `compact`）、`anthropic-messages`（Adaptive Thinking + `signature` 透传）、`google-gemini`（`thinkingLevel` / `thinkingBudget` + `thoughtSignature` 透传）以及 `openai-chat-compat`（含 DeepSeek `reasoning_content` 工具调用回传兼容）。同协议多轮续聊原样回传不透明思考字段，跨协议切换模型自动安全降级。
- **内置 15 家主流服务商**：开箱支持 OpenAI、Anthropic、Google Gemini、DeepSeek、OpenRouter、SiliconFlow、Moonshot、DashScope、智谱 GLM、火山引擎、MiniMax、Groq、xAI、Mistral 与 Ollama，并支持添加自定义供应商。
- **`models.dev` 能力目录同步**：启动后静默拉取并缓存社区模型目录，自动补全上下文窗口长度与视觉 / 思考 / 工具能力标签，离线时优雅降级。
- **统一思考强度与网络韧性**：支持 `auto` / `none` / `low` / `medium` / `high` / `xhigh` 六档思考强度并按模型记忆；内置瞬态 HTTP 错误自动重试与鉴权错误快速恢复。

### 本地工作区 Agent 执行引擎与产物工作流

- **对话 / 任务双模式**：覆盖轻量问答与完整工作区执行任务；内置工作区边界约束下的 `read_file`、`write_file`、`edit_file`、`list_dir`、`grep_search` 与 `run_command` 工具。
- **并行工具调度与后台任务**：只读工具支持并行调度；长耗时命令可转入后台运行，通过 `list_background_tasks`、`check_background_task`、`stop_background_task` 及顶部后台任务浮层实时查看增量输出并安全终止进程树。
- **工作聚焦、任务清单与交付物分屏**：实时呈现当前工作焦点与 `update_todos` 进度清单；提供单轮文件变更与交付物 Diff 概览，以及可拖拽多标签的右侧产物预览分屏（支持代码、Markdown、Mermaid、HTML、图片、SVG 及本地文档等格式预览，不可预览文件自动回退系统默认应用打开）。
- **交互式卡片工具**：支持结构化提问卡片（`ask_user_question`）、交互式 SVG 图表（`render_chart`）与沙箱化交互微件（`render_widget`）。

### 四档权限治理与跨平台 OS 级命令沙箱

- **核心层强制权限拦截**：提供 `review` / `default` / `auto` / `turbo` 四档权限策略，在工具执行前于 `@quiet-agent/core` 强制拦截与审批；支持行内审批条、已处理审批折叠历史抽屉、运行中动态切换权限，以及可选的**辅助决策模型（Decision Model）**参与审批评估。
- **跨平台 OS 级命令沙箱**：
  - **Linux**：基于 **Bubblewrap（`bwrap`）** 的命名空间隔离；
  - **macOS**：基于 **Seatbelt（`sandbox-exec`）** 的策略沙箱；
  - **Windows**：基于 Zig 构建的原生 **AppContainer + Job Object** 沙箱（`packages/core/native/win-sandbox`）。
  - 支持在受控审批流程下由 Agent 发起沙箱绕过申请。

### 生态扩展：MCP、Skills、联网搜索与文档阅读

- **MCP Server 集成**：支持 `stdio`、Streamable HTTP 与 SSE 三种传输协议，提供可视化配置面板与 Agent 工具桥接。
- **Skills 管理**：支持 Skill 安装、更新、在线编辑、全局共享目录自动发现（支持符号链接与扫描根目录管理）、输入框 `/` 斜杠指令唤起以及运行时 `use_skill` 按需加载。
- **联网搜索与抓取**：内置 **18 家**搜索 API 服务商（Tavily、Exa、Brave Search、Serper、Firecrawl、Jina、Perplexity、博查 Bocha、智谱 Web Search、DeepSeek Search、Kimi Search、豆包搜索、秘塔搜索、SearXNG、LinkUp、Ollama Search、Grok Search、Tinyfish），提供 `search_web` 与 `scrape_web` 工具。
- **多模态附件与本地文档解析**：支持窗口拖拽与粘贴图片及文档附件；内置本地 PDF 与 Office（OOXML / DOCX 等）解析引擎，支持分页视觉阅读（`read_attachment_pages`）、文档内检索（`search_attachment_document`）及文档预览弹窗。

### 上下文压缩、提示词体系与本地安全存储

- **上下文压缩与自动标题**：实时计量上下文占用并提供端到端压缩（OpenAI Responses 优先调用原生 `compact`）；支持按 Agent 模式、标题生成、上下文压缩与决策模型分别定制系统提示词，以及自动生成会话标题。
- **本地优先与密钥加密**：零账号登录，所有数据保存在本地；API Key 经 Electron `safeStorage`（OS 钥匙串）加密存储，绝不明文落盘或传回渲染层。
- **分片历史与内容寻址存储**：会话历史采用**按会话分片 + SHA-256 内容寻址 Blob 外置 + 原子写入**（`WorkspaceHistoryStore`），降低长会话与大附件带来的写入放大；支持工作区文件夹、会话置顶、归档视图 / 搜索恢复及 Markdown 导出。

### 快捷工作流与零 Key 可测性

- **快捷导航与草稿管理**：内置全局命令面板（`Ctrl/Cmd+K`）、对话内查找、草稿队列与多会话快速导航。
- **桌面端细节适配**：提供自定义窗口控制、窗口尺寸持久化与 Linux Wayland 原生 IME 启动包装。
- **零 Key 可测性**：内置 SSE Fixture 回放模式，支持无 API Key 预览渲染层 UI 与运行核心单元测试（Vitest）。

## 目录结构

```text
.
├── .github/workflows/           # GitHub Actions 多平台验证、打包与发布工作流
├── docs/design/                 # 视觉与交互设计规范 (DESIGN_SPEC.md) 及设计变量 (tokens.css)
├── packages/core/               # 平台无关的 Agent Harness 核心引擎
│   ├── src/
│   │   ├── protocol/            # 统一 Item 协议、语义事件与 IPC 类型
│   │   ├── providers/           # 四大协议适配器、SSE 解析、Fixture 与 models.dev 目录同步
│   │   ├── runtime/             # Agent 循环、并行工具调度器与后台任务管理
│   │   ├── tools/               # 本地工作区工具执行器与 Diff 工具
│   │   ├── policy/              # 四档权限治理与审批决策模型
│   │   ├── sandbox/             # Linux bwrap / macOS Seatbelt / Windows AppContainer 沙箱封装
│   │   ├── mcp/                 # MCP 客户端（stdio / Streamable HTTP / SSE）与管理器
│   │   ├── skills/              # Skills 解析、目录发现、安装管理与运行时工具
│   │   ├── documents/           # 本地 PDF / OOXML 文档解析与分页阅读工具
│   │   ├── search/              # 18 家联网搜索服务商适配与网页抓取
│   │   ├── interactive/         # 提问卡片、SVG 图表、微件、聚焦状态与 Todo 工具
│   │   ├── context/             # 上下文压缩与会话标题自动生成
│   │   ├── prompts/             # 分场景系统提示词管理
│   │   └── storage/             # 分片会话历史与内容寻址 Blob 存储引擎
│   └── native/win-sandbox/      # Windows AppContainer 原生沙箱辅助程序（Zig）
└── apps/desktop/                # Electron + Vite + React 19 桌面端应用
    ├── src/main/                # Electron 主进程、安全存储（safeStorage）与 IPC 服务
    ├── src/preload/             # 沙箱化 CJS Preload 桥接层
    ├── src/renderer/            # React 19 渲染层界面、Zustand 状态与主题样式
    └── scripts/                 # 开发启动、图标生成与 Linux 打包后处理脚本
```

## 快速开始

环境要求：**Node.js >= 22**、**pnpm >= 12**（在 Windows 上构建原生 AppContainer 沙箱需要安装 Zig）。

```bash
pnpm install
pnpm typecheck         # 全量 TypeScript 类型检查
pnpm test              # 运行 @quiet-agent/core 单元测试（Vitest）
pnpm dev               # 启动 Electron 桌面端开发模式
pnpm dev:web           # 仅在浏览器中预览渲染层 UI（使用内置 Fixture 回放模式）
pnpm build             # 全量生产构建（Main + Preload + Renderer）
pnpm build:win-sandbox # 构建 Windows 原生 AppContainer 沙箱辅助程序（需 Zig）
```

## 多平台打包与发布

使用 `electron-builder`（配置文件位于 `apps/desktop/electron-builder.yml`）支持 macOS（dmg / zip，arm64 + x64）、Windows（NSIS 安装包 / portable，x64 + arm64）与 Linux（AppImage / deb / tar.gz，x64 + arm64）：

```bash
pnpm dist:dir       # 本地快速解包验证（不生成安装包，输出至 apps/desktop/release/<version>/）
pnpm dist           # 打包当前宿主机平台安装包
pnpm dist:mac       # 打包 macOS（需在 macOS 宿主机运行）
pnpm dist:win       # 打包 Windows（NSIS + Portable）
pnpm dist:linux     # 打包 Linux（AppImage + deb + tar.gz）
pnpm icons:generate # 从 apps/desktop/build/icon.svg 重新生成各平台图标（PNG / ICO / ICNS）
```

推送 `v*` 标签或在 GitHub Actions 中手动触发 `.github/workflows/quiet-agent-release.yml` 即可在云端自动构建三平台安装包并生成 Draft Release。

> 提示：在 Arch Linux 本地构建 `.deb` 时，若 `fpm` 提示缺少 `libcrypt.so.1`，安装 `libxcrypt-compat` 即可；`AppImage` 与 `tar.gz` 无需额外系统依赖。
