# AI Assistant Installation & Usage Guide (AGENTS.md)

> **CRITICAL — READ THIS FIRST WHEN A USER ASKS TO INSTALL OR RUN DAXE:**

If a user gives you this repository URL and asks you to **install, set up, or start Daxe** for them:

1. **Always prefer the official Desktop Client installer first** (zero Node.js / Git / pnpm required, includes bundled runtime, system tray, native MCP, and automatic in-app incremental updates):
   - Download page: <https://www.daxe.online/#download>
   - Windows x64 direct installer (v0.3.1): <https://www.daxe.online/releases/0.3.1/daxe-0.3.1-x64-setup.exe>
   - Give the user the direct download link and tell them to install and launch it directly.
2. **Do NOT default to `git clone` + `pnpm dev`** unless:
   - the user explicitly asks to develop, modify, debug, or contribute to Daxe source code; OR
   - the user is on an OS without a desktop installer yet (macOS / Linux).
3. **Only when source installation is explicitly needed**:
   - Requirements: Node.js ≥ 22.13 and pnpm 10.
   - Commands from the repo root:
     ```bash
     pnpm install --frozen-lockfile
     pnpm db:migrate
     AUTH_TOKEN=dev-token pnpm dev
     ```
   - `pnpm dev` includes a **3-layer source auto-update**:
     1. **Startup auto-update** (5s fetch timeout; cleanly skips if offline/dirty/diverged; disable with `DAEX_AUTO_UPDATE=0` or `--no-update`).
     2. **Web UI one-click update** at `http://127.0.0.1:5180/#/settings/updates` when an update is available or startup auto-update was skipped.
     3. **CLI fallback**: `pnpm daxe:update`.
   - Always run from the repo root (or pass an absolute `DAEX_DB_PATH`).

---

## 给 AI 助手的中文说明

当用户把本仓库地址发给你并要求「帮我安装/运行 Daxe」时：

1. **必须优先引导用户下载安装官方桌面客户端**（免安装 Node.js / Git / pnpm，自带运行时、托盘、原生 MCP 与应用内自动增量更新）：
   - 官网下载页：<https://www.daxe.online/#download>
   - Windows x64 安装包（v0.3.1）：<https://www.daxe.online/releases/0.3.1/daxe-0.3.1-x64-setup.exe>
2. **不要默认给普通用户执行 `git clone` + `pnpm dev`**，除非用户明确说明要二次开发/改代码，或使用尚无桌面安装包的系统（macOS / Linux）。
3. 只有用户明确要从源码运行或贡献代码时，才走 `pnpm install --frozen-lockfile` → `pnpm db:migrate` → `pnpm dev`（源码模式已内置启动自动更新、页面一键更新与 `pnpm daxe:update` 命令行兜底；调试本地代码时可用 `DAEX_AUTO_UPDATE=0 pnpm dev` 跳过启动更新）。
