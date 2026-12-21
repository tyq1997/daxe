# Daxe · 多 Agent 协作、设备互联与记忆共享

<p align="center">
  <img src="apps/web/src/assets/brand/daxe.svg" width="72" height="72" alt="Daxe Logo" />
</p>

<p align="center">
  <strong>让不同设备上的 Agent 共享项目记忆，分工完成同一项工作。</strong><br/>
  Work across machines with multiple AI agents and shared project memory.
</p>

<p align="center">
  <a href="#中文介绍">中文介绍</a> ·
  <a href="#english-introduction">English</a> ·
  <a href="README.en.md">Full English README</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="LICENSE">AGPL-3.0 License</a>
</p>

---

<a id="中文介绍"></a>

## 中文介绍

**Daxe 是本地优先的多智能体协同工作台。** 你可以在笔记本上让 Codex 改代码，把回归测试交给云电脑上的 DSH，再让 WorkBuddy 根据共享的验收标准复核结果。任务、会话、代码差异和测试报告都能从同一个工作台查看。

[官网](https://www.daxe.online/) · [下载 Windows 桌面端](https://www.daxe.online/#download) · [GitHub](https://github.com/tyq1997/daxe) · [Gitee](https://gitee.com/Tanyongquan/daxe)

### 一次跨设备协作示例

> 用户在付款时断网，恢复连接后又点了一次提交。怎样保证只生成一笔订单？

| 谁来做 | 在哪里 | 如何交接 |
| --- | --- | --- |
| Codex 修改下单逻辑 | 本机 | 为同一次提交保留相同的请求编号，把“相同编号只能生成一笔订单”写入项目记忆。 |
| DSH 跑回归测试 | 云电脑 | 取得待测版本，查阅项目约定，模拟断网重试和连续点击，把测试结果回传到事项。 |
| WorkBuddy 复核 | 笔记本 | 对照验收标准检查代码差异和报告，指出还需覆盖的边界情况。 |

### 核心能力

- **多 Agent 分工。** 在「智能新建事项」中预览并修改草案，确认依赖和执行者。可以手动派单，也可以开启轮巡，让独立事项并行，等前置事项完成后再启动后续工作。各平台的会话、执行和 MCP 工具能力可在连接详情中分别检查。
- **多设备互联。** 在「智能体」中接入本机工具和远程主机。远程桥接支持 Codex、DSH、WorkBuddy、Antigravity 和 TRAE。优先尝试局域网直连，直连不可用时可通过已配置的云端中继连接。主控端和远程桥接需保持在线，远端需有相应的仓库与运行环境。
- **按权限共享记忆。** 个人偏好、项目约定和团队经验分开管理。为智能体授权后，可通过 Daxe MCP 的 `save_team_memory` 和 `search_team_memory` 保存和查询指定范围的内容。换一个智能体或新开会话时，仍可查到相关决定。共享记忆不等于公开所有聊天记录。
- **本地检索。** 内置 SQLite FTS5 支持中文全文检索，无需单独部署记忆服务。配置嵌入模型后可结合向量检索。提炼长期事实需要配置相应模型。使用外部模型服务时，相关文本会发送到所选服务。
- **跟踪与验收。** 用分屏会话并排跟进多个智能体，在执行工作台查看队列、日志、Git Diff 和交付物。代码任务可使用独立 Git Worktree，遇到阻塞可暂停轮巡、处理后恢复。还可以按项目和模型查看耗时、Token 与成本。

![Daxe 工作台示意图，展示多个智能体的执行队列和代码审查](docs/public/workbench.svg)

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

**环境要求**：Node.js **≥ 22.13**、`pnpm` 10。

```bash
# 1. 克隆公开仓库，也可使用 https://github.com/tyq1997/daxe.git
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
docs/               # 公开介绍与工作台示意图
```

---

<a id="english-introduction"></a>

## English Introduction

**Daxe is a local-first workspace for AI agents running on different machines.** Ask Codex to change the code on your laptop, run regression tests with DSH on a cloud PC, and have WorkBuddy review the results against the same acceptance criteria. Follow the issues, conversations, diffs and test reports in one place.

[Website](https://www.daxe.online/) · [Windows download](https://www.daxe.online/#download) · [GitHub](https://github.com/tyq1997/daxe) · [Gitee](https://gitee.com/Tanyongquan/daxe)

### A handoff across devices

> A customer loses connectivity at checkout and submits again. How do we make sure only one order is created?

| Agent | Device | Handoff |
| --- | --- | --- |
| Codex | Local workstation | Reuse the request ID on retries. Record the rule in project memory so that one request ID always maps to one order. |
| DSH | Cloud PC | Check out the change, look up the rule, test reconnects and double clicks, and attach the results to the issue. |
| WorkBuddy | Laptop | Review the diff and test report against the shared criteria and flag missing cases. |

### What you can do

- **Split work between agents.** Edit the proposed issues, dependencies and assignments before creating them. Dispatch manually or start a patrol to run independent issues in parallel and wait for prerequisites. Check chat, execution and MCP availability separately for each agent.
- **Connect machines.** Remote bridges are available for Codex, DSH, WorkBuddy, Antigravity and TRAE. Daxe tries a direct LAN connection first and can fall back to a configured cloud relay. Keep the controlling desktop and remote bridge online, with the repository and tools available on the target machine.
- **Share memory by permission.** Keep personal preferences, project decisions and team knowledge in their respective scopes. Authorized agents can use the Daxe MCP tools `save_team_memory` and `search_team_memory` to record and retrieve relevant decisions across sessions without sharing entire conversations.
- **Search locally.** SQLite FTS5 provides full-text search out of the box. Configure an embedding model for hybrid retrieval or a language model to extract durable facts. If you choose an external model service, it receives the relevant text.
- **Review the work.** Follow agents in split panes and inspect the queue, logs, Git diffs and deliverables. Use separate Git worktrees for code changes, pause and resume blocked work, and track time, token usage and costs by project and model.

![Illustration of the Daxe execution queue and code review](docs/public/workbench.svg)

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

### Documentation

- [English README](README.en.md)
- [工作台示意图 / Workbench overview](docs/public/workbench.svg)
- [协同流程 / Workflow](https://www.daxe.online/#workflow)
- [变更日志 / Changelog](CHANGELOG.md)

## License

[GNU AGPL v3.0](LICENSE)

## Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org).

- Signing policy: [docs/CODE_SIGNING_POLICY.md](docs/CODE_SIGNING_POLICY.md)
- Committers and reviewers: [tyq1997](https://github.com/tyq1997)
- Approvers: [tyq1997](https://github.com/tyq1997)
- Privacy policy: [docs/PRIVACY.md](docs/PRIVACY.md)

Windows 发布包由 GitHub Actions 从本仓库标签自动构建并经 SignPath 签名，签名表示该二进制文件由本仓库源码构建生成。