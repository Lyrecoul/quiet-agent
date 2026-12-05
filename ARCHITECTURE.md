# Quiet Agent — 系统架构与统一协议设计

> **定位**：纯本地运行、零登录门槛的桌面端 Agent Harness（Electron + React 19 + TypeScript），以「静谧纸感笔记本」承载多厂商推理模型与本地工作区工具流。

---

## 1. 整体分层架构

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ apps/desktop · Renderer (React 19 + Vite + Tailwind v4 + Glisse/Radix) │
│  - 6 套纸面主题 & tokens.css                                              │
│  - 三态侧边栏 / 顶栏面包屑 / 对话流与时间线 / 输入浮岛 / 右侧产物分屏       │
│  - 仅通过 window.quietAgent (Typed IPC Bridge) 与本地 Core 交互           │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ Electron contextBridge / Typed IPC Stream
┌───────────────────────────────▼─────────────────────────────────────────┐
│ apps/desktop · Main Process (薄壳宿主)                                   │
│  - BrowserWindow 生命周期 & 原生文件/目录选择对话框                        │
│  - OS 钥匙串加密存储 (Electron safeStorage)                               │
│  - SQLite 本地数据库 & IPC 路由转发                                       │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ Direct TS Import (零 Electron 依赖)
┌───────────────────────────────▼─────────────────────────────────────────┐
│ packages/core · Harness Core Engine                                     │
│  ├─ protocol/   Item 模型、统一语义事件、领域对象、IPC 契约                │
│  ├─ providers/  多厂商 API 适配器 + AuthStrategy + SSE Fixture 回放器     │
│  ├─ policy/     四档权限评估引擎（逐项审查 / 默认保护 / 智能自动 / 全自动） │
│  └─ tools/      本地工作区工具（文件读写/编辑/检索/Shell 执行/Git 状态）    │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 2. 统一模型协议层（基于最新官方 API 规范）

### 2.1 四大协议适配器

| 协议 ID | 定位 | 核心规范与参数映射 | 多轮工具调用的不透明状态 (`providerOpaque`) |
| :--- | :--- | :--- | :--- |
| `openai-responses` | **主力标准**（OpenAI 官方 & 符合 Open Responses 规范的网关/本地服务） | `POST /v1/responses`，Item 化输入输出；`reasoning: { effort, summary }`；语义流事件 `response.output_item.added` / `response.reasoning_summary_text.delta` / `response.output_text.delta` / `response.function_call_arguments.delta` / `response.completed`；上下文压缩支持 `/v1/responses/compact` | 保存并回传 `reasoning` / `compaction` 项中的 `encrypted_content`（支持 `store: false` 无状态多轮） |
| `anthropic-messages` | Claude 官方及兼容代理 | `POST /v1/messages`；新模型使用 `thinking: { type: "adaptive" }` + 顶层 `output_config: { effort }`（`low`/`medium`/`high`/`xhigh`/`max`），旧模型回退 `budget_tokens`；流事件 `content_block_start/delta/stop` | 必须原样保留助手消息中的 `thinking` 块与加密 `signature` 回传至后续工具轮次 |
| `google-gemini` | Gemini 官方 API（`@google/genai`） | `streamGenerateContent`（及新版 Interactions API）；新模型使用 `thinkingConfig: { thinkingLevel, includeThoughts: true }`，旧 2.5 模型回退 `thinkingBudget` | 保留并回传 `thoughtSignature` |
| `openai-chat-compat` | **兼容兜底**（DeepSeek、第三方聚合中转、私有部署） | `POST /v1/chat/completions`；流式解析 `delta.reasoning_content` / `delta.content` / `delta.tool_calls` | **DeepSeek 关键兼容**：开启思考模式且触发工具调用时，必须在后续请求中将 `assistant.reasoning_content` 原样带回，防止 HTTP 400 |

### 2.2 AuthStrategy 扩展边界（BYOK 优先，订阅认证预留）

- **MVP 实现 (`api_key`)**：用户输入 API Key（+ 可选自定义 Base URL），经 Electron `safeStorage` 加密后落盘；支持一键连通性测试与模型列表拉取。
- **预留扩展 (`oauth_subscription`)**：通过 `AuthStrategy` 接口抽象凭据获取与刷新，不阻塞首期开发，开源后社区可针对 Claude / ChatGPT 官方订阅按同一接口提交插件 PR。

### 2.3 SSE Fixture 录制与回放

- 内置 `FixtureProviderAdapter`（见 `packages/core/src/providers/fixture.ts`），支持直接回放标准化的 `RunEvent` / 录制 SSE 夹具。
- 即使在**无任何 API Key / 无付费订阅**的本地开发或 CI 环境中，也能完整验证流式去雾、瀑布浮现、工具调用时间线、行内审批暂停/恢复、停止生成与错误重试。

---

## 3. 首期 MVP 范围边界

- **纳入 MVP**：三态侧边栏、6 套纸面主题与实时排版设置、工作区绑定与 Git 分支展示、会话 CRUD、多厂商 BYOK 配置、模型与思考强度选择器、流式/瀑布双输出动效、增量 Markdown / Shiki / Mermaid 渲染、本地工具链 + 四档权限行内审批、右侧多标签产物分屏、`@` 文件引用、`/` 快捷指令、`⌘K` 命令面板。
- **延后至二期**：自动化定时任务、自定义快捷键设置页、消息分支会话、官方订阅 OAuth 登录。
