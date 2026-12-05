# Quiet Agent

> **一本会自己干活的静谧笔记本** — Local-first Paper-Editorial Desktop Agent Harness.

Quiet Agent 是一个纯本地运行的桌面端 Agent Harness（Electron + React 19 + TypeScript），将克制的纸面编辑排版美学与现代多厂商 Agent 工作流结合在一起。

## 特性规划（MVP）

- **零登录 · 本地优先**：数据持久化于本地 SQLite，API Key 使用系统钥匙串加密（Electron `safeStorage`）。
- **多协议模型统一抽象**：以 OpenAI Responses / Open Responses 的 Item 范式为核心，原生支持 `openai-responses`、`anthropic-messages`、`google-gemini` 与 `openai-chat-compat`（含 DeepSeek `reasoning_content` 工具回传兼容）。
- **纸感编辑美学**：6 套纸面与墨韵主题、三轨排版系统、上下渐进羽化、低噪音工具调用时间线、多标签产物分屏。
- **本地工作区与四档权限治理**：在工作区边界内安全执行文件读写/检索/命令，并通过行内纸面审批条完成人机协同。
- **零 Key 可测性**：内置 SSE Fixture 回放模式，支持无 API Key 开发 UI 与自动化回归测试。

## 目录结构

```text
quiet-agent/
├── docs/design/       # 设计规范 (DESIGN_SPEC.md) 与设计变量 (tokens.css)
├── packages/core/     # 平台无关的 Harness 核心引擎（协议、适配器、权限策略、工具定义）
└── apps/desktop/      # Electron + Vite + React 19 桌面客户端
```

## 快速开始

```bash
pnpm install
pnpm typecheck
pnpm dev        # 启动 Electron 桌面端开发模式
pnpm dev:web    # 仅在浏览器中预览渲染层 UI（使用内置 Fixture 回放模式）
```
