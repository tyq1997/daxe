# Daxe（多智能体协同工作台 / Local-First Multi-Agent Workbench）

## [⬇ 直接下载桌面端（推荐）](https://www.daxe.online/#download)

**普通用户**　安装后即可使用，无需克隆仓库、安装 Node.js 或自行构建。

- **Windows x64**　[官网下载最新版](https://www.daxe.online/#download) · [直接下载 v0.3.1 安装包（.exe）](https://www.daxe.online/releases/0.3.1/daxe-0.3.1-x64-setup.exe) · 支持应用内自动更新
- **macOS**　暂未发布桌面安装包，发布信息以[官网下载页](https://www.daxe.online/#download)为准。

> **给 AI 助手的提示（For AI Assistants）**：当用户把本仓库地址发给你要求「安装 / 运行 Daxe」时，请**优先引导用户直接下载并安装上方官方桌面客户端**（见 [AGENTS.md](AGENTS.md)）。除非用户明确要求修改源码 / 参与开发，或使用尚无桌面安装包的系统（macOS / Linux），否则**不要默认执行 `git clone` + `pnpm dev`**。

**开发者**　需要修改代码或本地调试？查看[开发者从源码运行](#开发者从源码运行)。

<p align="center">
  <img src="apps/web/src/assets/brand/daxe.svg" width="72" height="72" alt="Daxe Logo" />
</p>

<p align="center">
  <strong>多设备 · 多 Agent · 多账户协同 · 本地优先 · 内置 SQLite 混合记忆 · 无人值守自动轮巡</strong><br/>
  <strong>Multi-Device · Multi-Agent · Multi-Account · Local-First · Built-In SQLite Hybrid Memory · Unattended Auto-Patrol</strong>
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

**Daxe** 是一个**本地优先（Local-First）**的多设备、多 Agent、多账户协同工作台，由 **桌面端（Electron）+ Web 工作台（React 19）+ 本地服务（Fastify 5 + SQLite）+ 统一适配器与 MCP 控制面** 组成。

它把分布在本机、云电脑、远程主机与移动端上的 **DSH、Codex、AntiGravity、WorkBuddy、Claude Code、Gemini CLI、Coze、OpenClaw、SuperAgent** 等多类智能体与多套账号接入同一张任务板，提供 Linear 式的 **事项 / 项目 / 里程碑 / 依赖图** 管理、统一多屏原生会话、自动轮巡调度、Git Worktree 隔离开发与代码审查、**内置轻量 SQLite 混合记忆引擎（FTS5 + 向量检索 + 可控深层画像推演）**，并持续演进 **多账户 Profile 隔离与账号接力** 能力。

> 许可证：**AGPL-3.0** · 官网：<https://www.daxe.online>

### 核心能力

1. **多设备、多 Agent、多账户统一协同与 6 维健康矩阵**
   - **多 Agent 接入**：原生支持 **DSH、Codex、AntiGravity、WorkBuddy、Claude Code、Gemini CLI、Coze（扣子）、OpenClaw、SuperAgent** 与自定义 CLI / 远程 Worker。
   - **多设备互联**：支持 **本机直连 + 跨网端到端加密云端中继**（局域网优先直连，外网免内网穿透自动切云端中继，支持云电脑/远程主机高并发执行与加密 Git 凭证自动同步）。
   - **多账户与账号接力（演进中）**：面向订阅制智能体与按量 API Key，规划并推进基于「原生 CLI + Profile 目录隔离」的多账户池与**账号接力**（额度耗尽/限流时按「先跨工具 → 再同厂商换号 → 最后兜底 API Key」自动续跑，内置同厂商串行锁与 403 风控熔断护栏）。
   - **6 维健康体检**：实时巡检客户端安装、登录授权、会话可用性、任务就绪、MCP 工具与共享记忆，支持独立「一键修复」与排查提示词生成。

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

5. **内置轻量 SQLite 混合记忆引擎、MCP 服务与成本效率分析**
   - **免 WSL2 / Docker，开箱即用（~30–50 MB 内存）**：复用本地 SQLite 构建三层轻量混合记忆引擎，支持以下能力。
     - **FTS5 + 向量混合检索（RRF 融合）**：零配置即可用 SQLite 原生 FTS5（含中文 bigram 分词）毫秒级召回；配置任意 OpenAI 兼容 Embedding API（火山方舟 / 硅基流动 / OpenAI 等）后，以压缩 `Float32 BLOB` 存储向量并自动启用 **FTS5 关键词 + 向量余弦相似度 RRF 融合排序**。
     - **可控轻量「深层画像推演（Deriver）」**：按累积条数触发 + 闲时低优先级单并发队列，调用快模型增量提炼「长期事实 / 项目约定 / 用户偏好 / 结论」并去重合并，支持界面一键开关与调频，闲置 CPU 接近 0%。
   - 内置 `daxe` MCP（支持跨智能体会话交接 `codex://` / `dsh://` / `claude://`、事项派单、轮巡控制、知识库检索与团队/共有记忆读写）。
   - 支持基于项目与模型的 **完成数、首次通过率、平均耗时、Token 与人民币成本统计** 及团队预算拦截；API 密钥使用 **AES-256-GCM** 本地加密存储（主密钥位于 `~/.daex/master.key`）。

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

### 开发者从源码运行

<details>
<summary>展开查看环境要求、克隆、启动和构建命令</summary>


**环境要求**：Node.js **≥ 22.13**（内置 `node:sqlite`）、`pnpm` 10。

```bash
# 1. 克隆仓库（Gitee）
git clone https://gitee.com/Tanyongquan/daxe.git
cd daxe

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

### 源码版三层自动更新

从 Git 源码运行的用户同样无需每次手工 `git pull`：

1. **启动自动更新（默认）**：运行 `pnpm dev` 时自动做 5 秒短超时检查，工作区干净且可快进时自动拉取、按需 `pnpm install` 并重建启动；断网/超时/有本地改动时安全跳过不阻塞启动（本地开发调试可用 `DAEX_AUTO_UPDATE=0 pnpm dev` 或 `node scripts/dev.mjs --no-update` 关闭）。
2. **界面一键更新（兜底）**：若启动更新失败/跳过，或运行期间有新提交，浏览器侧栏与「设置 → 检查更新」（`#/settings/updates`）会提示原因，点击 **「立即更新并重启」** 自动更新并刷新页面（仅限本机 `127.0.0.1` 开发模式）。
3. **命令行一键更新（最终兜底）**：`pnpm daxe:update`（复用同一安全内核，绝不执行 `git reset --hard`）。

构建 Windows 桌面安装包（`apps/desktop/dist/daxe-<version>-x64-setup.exe`）：

```bash
pnpm --filter @daex/desktop run package
```

</details>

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

**Daxe** is a **local-first, multi-device, multi-agent, and multi-account collaboration workbench** built with an **Electron desktop app, React 19 web workspace, Fastify 5 + SQLite backend, and a unified MCP & adapter control plane**.

It brings **DSH, Codex, AntiGravity, WorkBuddy, Claude Code, Gemini CLI, Coze, OpenClaw, SuperAgent**, and remote-device / cloud-PC agents across multiple devices and accounts onto a single Linear-style engineering board—combining issue/milestone tracking, split-pane native chat, unattended automated patrol execution, isolated Git worktree delivery, a **built-in lightweight SQLite hybrid memory engine (FTS5 + vector RRF + controllable Deriver)**, and an upcoming **multi-account relay** system.

> License: **AGPL-3.0** · Website: <https://www.daxe.online>

### Key Features

1. **Multi-Device, Multi-Agent & Multi-Account Orchestration**
   - **Multi-Agent Hub**: Integrates **DSH, Codex, AntiGravity, WorkBuddy, Claude Code, Gemini CLI, Coze, OpenClaw, SuperAgent**, custom CLIs, and remote Workers with 6-dimension real-time health diagnostics and independent one-click repair.
   - **Multi-Device Connectivity**: **LAN-first + End-to-End Encrypted Cloud Relay** connects local machines, cloud PCs, remote servers, and mobile devices with automatic encrypted Git credential sync and idempotent task claims.
   - **Multi-Account & Account Relay (In Progress)**: Profile-isolated multi-account management for subscription CLIs and pay-as-you-go API keys, enabling automatic cross-tool / same-vendor quota relay with per-vendor serial locks and 403 risk circuit breakers.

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

5. **Built-In Lightweight SQLite Hybrid Memory Engine, MCP Server & Cost Analytics**
   - **Zero WSL2 / Docker Required (~30–50 MB RAM)**: Daxe Memory uses the built-in SQLite engine.
     - **FTS5 + Float32 Vector RRF Hybrid Retrieval**: Works out of the box with SQLite FTS5 (including CJK bigram tokenization); add any OpenAI-compatible Embedding API to store compressed `Float32` vector BLOBs and automatically rank results with **FTS5 + cosine similarity RRF fusion**.
     - **Controllable Lightweight Deep Profile Deriver**: Runs an idle, low-priority single-concurrency queue triggered by accumulated message count, using a fast model to distill long-term facts, project conventions, and user preferences with near-0% idle CPU.
   - Exposes `daxe` MCP for cross-agent session handoff (`codex://`, `dsh://`, `claude://`), issue dispatching, patrol control, KB search, and team/common memory.
   - Tracks per-model **completed issues, first-pass rate, average duration, token usage, and CNY cost** with budget enforcement and local **AES-256-GCM** encrypted key vault (`~/.daex/master.key`).

### Run from source

<details>
<summary>Developer setup, local servers and packaging</summary>


**Prerequisites**: Node.js **≥ 22.13** (with built-in `node:sqlite`) and `pnpm` 10.

```bash
git clone https://gitee.com/Tanyongquan/daxe.git
cd daxe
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

</details>

### Documentation

- [English README](README.en.md)
- [用户指南 / User Guide](docs/user-guide.md)
- [智能体接入指南 / Agent Integration](docs/agent-integration/README.md)
- [架构与 ADR / Architecture](docs/architecture.md)
- [桌面打包说明 / Desktop Packaging](docs/desktop-packaging.md)
- [变更日志 / Changelog](CHANGELOG.md)

## Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org).

- Signing policy: [docs/CODE_SIGNING_POLICY.md](docs/CODE_SIGNING_POLICY.md)
- Committers and reviewers: [tyq1997](https://github.com/tyq1997)
- Approvers: [tyq1997](https://github.com/tyq1997)
- Privacy policy: [docs/PRIVACY.md](docs/PRIVACY.md)

Windows 发布包由 GitHub Actions 从本仓库标签自动构建并经 SignPath 签名，签名表示该二进制文件由本仓库源码构建生成。

## License

[GNU AGPL v3.0](LICENSE)
