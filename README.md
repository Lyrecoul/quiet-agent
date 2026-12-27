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
.
├── .github/           # GitHub Actions 多平台打包与发布工作流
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

## 多平台打包

使用 `electron-builder`（配置文件位于 `apps/desktop/electron-builder.yml`）支持 macOS（dmg / zip，arm64 + x64）、Windows（NSIS 安装包 / portable，x64 + arm64）与 Linux（AppImage / deb / tar.gz，x64 + arm64）：

```bash
pnpm dist:dir       # 本地快速解包验证（不生成安装包，输出到 apps/desktop/release/<version>/）
pnpm dist           # 打包当前宿主机平台安装包
pnpm dist:mac       # 打包 macOS（需在 macOS 宿主机运行）
pnpm dist:win       # 打包 Windows（NSIS + Portable）
pnpm dist:linux     # 打包 Linux（AppImage + deb + tar.gz）
pnpm icons:generate # 从 apps/desktop/build/icon.svg 重新生成各平台图标（PNG / ICO / ICNS）
```

推送 `v*` 标签或在 GitHub Actions 中手动触发 `.github/workflows/quiet-agent-release.yml` 即可在云端自动构建三平台安装包并生成 Draft Release。

> 提示：在 Arch Linux 本地构建 `.deb` 时，若 `fpm` 提示缺少 `libcrypt.so.1`，安装 `libxcrypt-compat` 即可；`AppImage` 与 `tar.gz` 无需额外系统依赖。
