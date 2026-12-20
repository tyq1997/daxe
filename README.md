# Daxe（多智能体协同工作台 / Local-First Multi-Agent Workbench）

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
   - **免 WSL2 / Docker，开箱即用（~30–50 MB 内存）**：复用本地 SQLite 构建三层轻量混合记忆引擎，同时保留外置/云端 Honcho 作为可选后端与一键迁移工具：
     - **FTS5 + 向量混合检索（RRF 融合）**：零配置即可用 SQLite 原生 FTS5（含中文 bigram 分词）毫秒级召回；配置任意 OpenAI 兼容 Embedding API（火山方舟 / 硅基流动 / OpenAI 等）后，以压缩 `Float32 BLOB` 存储向量并自动启用 **FTS5 关键词 + 向量余弦相似度 RRF 融合排序**。
     - **可控轻量「深层画像推演（Deriver）」**：按累积条数触发 + 闲时低优先级单并发队列，调用快模型增量提炼「长期事实 / 项目约定 / 用户偏好 / 结论」并去重合并，支持界面一键开关与调频，闲置 CPU 接近 0%。
   - 内置 `daxe` MCP（支持跨智能体会话交接 `codex://` / `dsh://` / `claude://`、事项派单、轮巡控制、知识库检索与团队/共有记忆读写）。
   - 支持基于项目与模型的 **完成数、首次通过率、平均耗时、Token 与人民币成本统计** 及团队预算拦截；API 密钥使用 **AES-256-GCM** 本地加密存储（主密钥位于 `~/.daex/master.key`）。

### 持续学习（规划中）

如果一个智能体修好了远程任务重复领取的问题，下次另一个智能体处理断线重连时，Daxe 可以把经过验证的去重方法和测试步骤交给它。我们计划让记忆库优先复用原任务的交付总结和审核结果，保留来源，允许用户纠正或停用经验。

功能将默认关闭，用户在设置中开启后默认使用**标准模式**。轻量模式只用本地规则。标准模式自动复用交付总结，只有手动确认提炼才会额外调用大模型。深度模式可单独授权空闲时合并分析新证据，仍受资源和预算限制。向外部服务发送数据需要另行授权。

**以下为规划预期，非实测数据。** 各项均以关闭持续学习、完成同等质量的同类任务为对照。实际效果随模型、任务重复度与经验质量变化，可能没有节省，甚至增加消耗。

| 指标 | 轻量模式 | 标准模式 | 深度模式 |
| :--- | ---: | ---: | ---: |
| 额外 Token 开销 | 0～2% | 1～5% | 5～15% |
| 重复工作减少 | 5～10% | 15～30% | 20～40% |
| 返修次数减少 | 3～8% | 10～25% | 15～35% |
| 人工干预减少 | 5～10% | 15～30% | 20～40% |
| 工作效率提升 | 3～8% | 10～25% | 15～35% |
| **预期综合 Token 净节省** | **0～5%** | **5～20%** | **0～25%** |
| 产生负收益的风险 | 低 | 较低 | 较高 |

净节省按每份同等质量交付的总 Token 用量变化估算，已计入学习开销。各行不能相加。比如对照组消耗 12 万 Token，开启后含学习开销共消耗 9.9 万，估算净节省为 17.5%。这只是计算示例。

计划中的「学习效果」页会分列实测用量与估算收益。样本不足时不下结论。若可比任务持续多耗 Token，效率和质量也没有明显改善，Daxe 会先缩短注入的摘要，再逐步暂停自动提炼和新增经验注入。用户可以查看原因并手动恢复。

[查看官网上的持续学习计划](https://www.daxe.online/#learning)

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
   - **Zero WSL2 / Docker Required (~30–50 MB RAM)**: Built directly on SQLite with optional external Honcho compatibility and one-click migration:
     - **FTS5 + Float32 Vector RRF Hybrid Retrieval**: Works out of the box with SQLite FTS5 (including CJK bigram tokenization); add any OpenAI-compatible Embedding API to store compressed `Float32` vector BLOBs and automatically rank results with **FTS5 + cosine similarity RRF fusion**.
     - **Controllable Lightweight Deep Profile Deriver**: Runs an idle, low-priority single-concurrency queue triggered by accumulated message count, using a fast model to distill long-term facts, project conventions, and user preferences with near-0% idle CPU.
   - Exposes `daxe` MCP for cross-agent session handoff (`codex://`, `dsh://`, `claude://`), issue dispatching, patrol control, KB search, and team/common memory.
   - Tracks per-model **completed issues, first-pass rate, average duration, token usage, and CNY cost** with budget enforcement and local **AES-256-GCM** encrypted key vault (`~/.daex/master.key`).

### Continuous learning (planned)

When one agent fixes duplicate task pickup, the next agent working on reconnects could reuse the verified fix and its regression test. Daxe would draw on existing delivery summaries and review outcomes, with links back to the evidence. Users could correct or disable individual lessons.

The feature would be off by default. **Standard** would be the initial mode after opt-in. Light would use local rules only. Standard would reuse summaries automatically and require confirmation for a separate model call. Deep could batch new evidence during idle time with separate permission and within the user's budget. Sending data to an external service would require explicit permission.

**Planning estimates only. No benchmark results are available yet.** The baseline is comparable work of the same quality with learning turned off. Results may vary by model, task repetition and quality of prior lessons. Token usage could increase.

| Metric | Light | Standard | Deep |
| :--- | ---: | ---: | ---: |
| Additional token usage | 0–2% | 1–5% | 5–15% |
| Reduction in repeated work | 5–10% | 15–30% | 20–40% |
| Fewer rework cycles | 3–8% | 10–25% | 15–35% |
| Fewer manual interventions | 5–10% | 15–30% | 20–40% |
| Productivity gain | 3–8% | 10–25% | 15–35% |
| **Estimated net token savings** | **0–5%** | **5–20%** | **0–25%** |
| Risk of a net loss | Low | Lower | Higher |

Net savings would compare total tokens per equivalent delivery, including learning overhead. The percentages overlap and cannot be added. For example, 120,000 tokens with learning off and 99,000 with learning on would imply 17.5% net savings. These numbers are illustrative.

The planned dashboard would report measured costs separately from estimated benefits. With too little evidence it would withhold a verdict. If comparable tasks repeatedly cost more without clear gains in quality or speed, Daxe would shorten context, then pause automatic analysis and eventually stop inserting new lessons. Users could inspect the reason and resume manually.

[Explore the roadmap on the Daxe website](https://www.daxe.online/#learning)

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
