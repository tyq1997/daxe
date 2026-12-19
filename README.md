# Daxe（多智能体协同工作台 / Local-First Multi-Agent Workbench）

<p align="center">
  <img src="apps/web/src/assets/brand/daxe.svg" width="72" height="72" alt="Daxe Logo" />
</p>

<p align="center">
  <strong>本地优先 · 多智能体协同 · Linear 式任务管理 · 无人值守自动轮巡</strong><br/>
  <strong>Local-First · Multi-Agent Collaboration · Linear-Style Issue Tracking · Unattended Auto-Patrol</strong>
</p>

<p align="center">
  <a href="#中文介绍">中文介绍</a> ·
  <a href="#english-introduction">English</a> ·
  <a href="README.en.md">Full English README</a> ·
  <a href="docs/user-guide.md">用户指南</a> ·
  <a href="docs/architecture.md">架构文档</a> ·
  <a href="LICENSE">AGPL-3.0 License</a>
</p>

---

<a id="中文介绍"></a>

## 中文介绍

**Daxe** 是一个**本地优先（Local-First）**的多智能体协同工作台，由 **桌面端（Electron）+ Web 工作台（React 19）+ 本地服务（Fastify 5 + SQLite）+ 统一适配器与 MCP 控制面** 组成。

它把 **DSH、Codex、AntiGravity、WorkBuddy、Claude Code、Gemini CLI、Coze、OpenClaw、SuperAgent** 以及远程设备上的 CLI/HTTP 智能体接入同一张任务板，提供 Linear 式的 **事项 / 项目 / 里程碑 / 依赖图** 管理、统一多屏原生会话、自动轮巡调度、Git Worktree 隔离开发与代码审查、以及团队/共有记忆库。

> 当前桌面端版本：**v0.2.38** · 许可证：**AGPL-3.0**

### 核心能力

1. **多智能体统一接入与 6 维健康矩阵**
   - 原生支持 **DSH、Codex、AntiGravity、WorkBuddy、Claude Code、Gemini CLI、Coze（扣子）、OpenClaw、SuperAgent** 与自定义 CLI / 远程 Worker。
   - 提供 **客户端安装、登录授权、会话可用性、任务就绪、MCP 工具、共享记忆** 6 维分层体检与「一键修复」（自动探测修复并生成可复制的排查提示词）。
   - 支持 **本机直连 + 跨网端到端加密云端中继**（局域网优先直连，断连自动切云端中继，共用请求幂等回执不重复领单）。

2. **统一多屏原生会话（人工会话 / 轮巡会话）**
   - 左侧会话栏按 **「人工会话」 / 「轮巡会话」** 统一聚合所有已接入智能体的对话，每条会话前以官方品牌图标标识所属智能体，支持时间倒序、置顶、归档、重命名与跨智能体检索。
   - 支持 **单屏 / 双分屏（1×2）/ 四宫格（2×2）** 并发对话，独立流式 SSE 互不串台，支持拖拽打开、窗口焦点反馈、截图粘贴/拖拽与记忆回写控制。

3. **Linear 式项目、里程碑与智能新建事项**
   - 完整支持团队、项目、里程碑（自动按完成度归档）、事项状态流转、依赖关系（`blocks`）、标签、评论与全局搜索。
   - **智能新建事项（Smart Issues）**：输入需求或粘贴截图/文档后，实时流式输出规划分析过程；结合候选模型的**能力档位（强/中/弱）与历史通过率/平均耗时/成本**自动调整拆分粒度并匹配推荐执行者，支持一键确认建单。

4. **无人值守自动轮巡与隔离交付闭环**
   - 按依赖拓扑（DAG）自动排序派单，支持团队/设备并发上限与动态背压控制。
   - 每个事项在独立 **Git Worktree** 或托管隔离克隆中执行，内置基线验证缓存（Verification Cache）、基线故障对照与自动返修、阻塞自动诊断与一键恢复。
   - 提供 **统一执行工作台**：Git Diff 逐行对比、指定代码行评论发回返修、测试报告、合并记录与一键回滚。

5. **本地 MCP 服务、记忆库与成本效率分析**
   - 内置 `daxe` MCP（支持跨智能体会话交接 `codex://` / `dsh://` / `claude://`、事项派单、轮巡控制、知识库检索与团队/共有记忆读写）。
   - 支持基于项目与模型的 **完成数、首次通过率、平均耗时、Token 与人民币成本统计** 及团队预算拦截。
   - API 密钥使用 **AES-256-GCM** 本地加密存储（主密钥位于 `~/.daex/master.key`），界面仅展示掩码。

### 架构总览

```mermaid
flowchart LR
  subgraph Client[客户端 · 桌面端 Electron / Web 5180 / 移动端]
    UI[统一工作台 UI<br/>事项 / 里程碑 / 轮巡 / 多屏会话 / Diff 审查]
  end
  subgraph Server[本地服务端 · Fastify 5 · 5181]
    API[REST + SSE 事件流]
    PATROL[自动轮巡引擎<br/>DAG 调度 / 隔离 Worktree / 合并验证]
    CHAT[原生会话与云端中继<br/>LAN 优先 + 加密中继]
    MCP[Daxe MCP Server<br/>跨会话交接 / 派单 / 记忆]
    VAULT[AES-256-GCM 密钥库]
  end
  subgraph Agents[智能体适配器 · packages/adapters]
    A1[DSH / Codex / AntiGravity]
    A2[WorkBuddy / Claude / Gemini / Coze]
    A3[远程设备 Bridge / 自定义 CLI]
  end
  DB[(SQLite · ~/.daex/daex.db)]
  Client -->|同源 /api/*| API
  API --> PATROL
  API --> CHAT
  API --> MCP
  API --> VAULT
  PATROL --> Agents
  CHAT --> Agents
  Server --> DB
```

### 快速开始

**环境要求**：Node.js **≥ 22.13**（内置 `node:sqlite`）、`pnpm` 10。

```bash
# 1. 克隆仓库（Gitee / GitHub 任选其一）
git clone https://gitee.com/Tanyongquan/daex.git
cd daex

# 2. 安装依赖与初始化数据库
corepack enable
pnpm install --frozen-lockfile
pnpm db:migrate
```

启动开发环境（Web `5180` + Server `5181`）：

```powershell
# Windows PowerShell
$env:AUTH_TOKEN = 'dev-token'
pnpm dev
```

```bash
# macOS / Linux
AUTH_TOKEN=dev-token pnpm dev
```

- Web 工作台：<http://127.0.0.1:5180>
- 服务端健康检查：<http://127.0.0.1:5181/health>

构建 Windows 桌面安装包（`apps/desktop/dist/daxe-<version>-x64-setup.exe`）：

```bash
pnpm --filter @daex/desktop run package
```

### 目录结构

```text
apps/
  desktop/          # Electron 桌面壳（内置 server + 托盘 + NSIS 增量更新）
  web/              # React 19 + Tailwind CSS v4 工作台前端
  server/           # Fastify 5 + Drizzle + SQLite 服务端
packages/
  core/             # 领域模型、模型目录、调度策略、MCP 指南
  adapters/         # 多智能体适配器与进程监管器
  protocol/         # 跨端事件协议与 RunEvent
  mcp-server/       # Daxe MCP 服务端实现
  device-agent/     # 远程设备桥接代理
  installer/        # 环境检测与依赖安装工具
docs/               # 架构设计、ADR、用户手册与智能体接入指南
```

---

<a id="english-introduction"></a>

## English Introduction

**Daxe** is a **local-first multi-agent collaboration workbench** built with an **Electron desktop app, React 19 web workspace, Fastify 5 + SQLite backend, and a unified MCP & adapter control plane**.

It brings **DSH, Codex, AntiGravity, WorkBuddy, Claude Code, Gemini CLI, Coze, OpenClaw, SuperAgent**, and remote-device CLI/HTTP agents onto a single Linear-style engineering board—combining issue/milestone tracking, split-pane native chat, unattended automated patrol execution, isolated Git worktree delivery, and shared team memory.

> Latest Desktop Version: **v0.2.38** · License: **AGPL-3.0**

### Key Features

1. **Unified Multi-Agent Hub & 6-Dimension Health Matrix**
   - Integrates **DSH, Codex, AntiGravity, WorkBuddy, Claude Code, Gemini CLI, Coze, OpenClaw, SuperAgent**, custom CLIs, and remote Workers.
   - Real-time 6-dimension diagnostics (**Installed, Authenticated, Session Ready, Task Ready, MCP Tools, Shared Memory**) with one-click self-check, auto-repair, and copyable troubleshooting prompts.
   - **LAN-first + End-to-End Encrypted Cloud Relay**: remote agents connect over LAN first and seamlessly fail over to encrypted HTTPS cloud relay without duplicate task claims.

2. **Split-Pane Native Chat (`Manual` / `Patrol` Sessions)**
   - Unified sidebar separating **Manual Sessions** and **Patrol Sessions** across all agents with official brand icons, pin/archive/rename, and instant cross-agent switching.
   - Supports **1×1, 1×2 Split, and 2×2 Grid** concurrent SSE streaming without cross-talk, drag-and-drop session loading, focus indicators, image paste/drop, and per-turn memory write control.

3. **Linear-Style Projects, Milestones & Smart Issue Planning**
   - Full support for teams, projects, milestones (auto-grouped when 100% completed), issue states, `blocks` dependencies, labels, and comments.
   - **Smart Issues**: live SSE streaming draft generation with attachment parsing; enriches candidate models with **capability tiers (`high`/`medium`/`low`) and historical first-pass rate, avg duration, and cost** to automatically split finer for weaker models or consolidate for stronger models.

4. **Unattended Auto-Patrol & Isolated Git Delivery**
   - Topological DAG scheduling with team/device concurrency caps and adaptive backpressure.
   - Isolated **Git worktree** / managed clone execution per issue, verification caching, baseline failure diagnosis & auto-repair, and automated blocker recovery.
   - Built-in **Execution Workbench**: file-level Git diff viewer, inline line comments sent back for rework, structured test reports, merge records, and one-click rollback.

5. **Built-In MCP Server, Memory Library & Cost Analytics**
   - Exposes `daxe` MCP for cross-agent session handoff (`codex://`, `dsh://`, `claude://`), issue dispatching, patrol control, KB search, and team/common memory.
   - Tracks per-model **completed issues, first-pass rate, average duration, token usage, and CNY cost** with budget enforcement.
   - Local **AES-256-GCM** encrypted key vault (`~/.daex/master.key`).

### Quick Start

**Prerequisites**: Node.js **≥ 22.13** (with built-in `node:sqlite`) and `pnpm` 10.

```bash
git clone https://gitee.com/Tanyongquan/daex.git
cd daex
corepack enable
pnpm install --frozen-lockfile
pnpm db:migrate
```

Run the dev server (Web `5180` + API `5181`):

```bash
AUTH_TOKEN=dev-token pnpm dev
```

Package the Windows NSIS installer:

```bash
pnpm --filter @daex/desktop run package
```

### Verification & Commands

```bash
pnpm dev            # Web (5180) + Server (5181)
pnpm typecheck      # TypeScript checks
pnpm lint           # ESLint
pnpm test           # node:test suites
pnpm verify         # Full verification pipeline
```

### Documentation

- [English README](README.en.md)
- [用户指南 / User Guide](docs/user-guide.md)
- [智能体接入指南 / Agent Integration](docs/agent-integration/README.md)
- [架构与 ADR / Architecture](docs/architecture.md)
- [桌面打包说明 / Desktop Packaging](docs/desktop-packaging.md)
- [变更日志 / Changelog](CHANGELOG.md)

## License

[GNU AGPL v3.0](LICENSE)
