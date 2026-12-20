# Daxe — Local-First Multi-Agent Collaboration Workbench

<p align="center">
  <img src="apps/web/src/assets/brand/daxe.svg" width="72" height="72" alt="Daxe Logo" />
</p>

<p align="center">
  <strong>Multi-Device · Multi-Agent · Multi-Account · Local-First · Built-In SQLite Hybrid Memory · Unattended Auto-Patrol</strong>
</p>

<p align="center">
  <a href="README.md">中文 / Bilingual README</a> ·
  <a href="docs/user-guide.md">User Guide</a> ·
  <a href="docs/architecture.md">Architecture</a> ·
  <a href="LICENSE">AGPL-3.0 License</a>
</p>

---

## Overview

**Daxe** is a **local-first, multi-device, multi-agent, and multi-account engineering workbench** combining an **Electron desktop shell**, a **React 19 + Tailwind CSS v4 web workspace**, a **Fastify 5 + SQLite backend**, and a **unified MCP & adapter control plane**.

Instead of scattering tasks across isolated terminal tabs, machines, and accounts, Daxe connects **DSH, Codex, AntiGravity, WorkBuddy, Claude Code, Gemini CLI, Coze, OpenClaw, SuperAgent**, custom CLIs, and remote-device / cloud-PC agents onto a single Linear-style project board—supporting split-pane native chat, AI-assisted issue planning, unattended automated patrol execution, isolated Git worktree delivery, a **built-in lightweight SQLite hybrid memory engine (FTS5 + vector RRF + controllable Deriver)**, and an upcoming **multi-account relay** workflow.

> License: **AGPL-3.0** · Website: <https://www.daxe.online>

## Core Capabilities

### 1. Multi-Device, Multi-Agent & Multi-Account Hub
- **Multi-Agent**: Supports **DSH, Codex, AntiGravity, WorkBuddy, Claude Code, Gemini CLI, Coze, OpenClaw, SuperAgent**, custom CLIs, and remote Workers with 6-dimension real-time diagnostics and independent one-click repair.
- **Multi-Device**: **LAN-First + End-to-End Encrypted Cloud Relay** connects your local workstation, remote servers, cloud PCs, and mobile companion with automatic encrypted Git credential sync and idempotent receipts.
- **Multi-Account & Account Relay (In Progress)**: Profile-isolated multi-account pools for subscription CLIs and pay-as-you-go API keys, designed for safe automatic quota relay (`cross-tool → same-vendor → API key fallback`) with per-vendor serial locks and 403 risk circuit breakers.

### 2. Unified Split-Pane Native Chat
- Separates **Manual Sessions** and **Patrol Sessions** across all agents in one unified sidebar with official brand icons, pin/archive/rename, and instant agent switching.
- Supports **Single, 1×2 Split, and 2×2 Grid** concurrent SSE streams without cross-talk, drag-and-drop session loading, active-pane focus highlights, image paste/drop, and per-turn memory write toggles.

### 3. Linear-Style Issue Tracking & Adaptive Smart Planning
- Full workflow for teams, projects, milestones (auto-grouped when 100% completed), issue states, `blocks` dependencies, labels, and comments.
- **Smart Issues**: streams live planning progress over SSE, parses uploaded docs/images, and enriches candidate models with **capability tiers (`high`/`medium`/`low`) + historical first-pass rate, average duration, and cost** so weaker models receive finer-grained subtasks while stronger models can consolidate related changes.

### 4. Unattended Auto-Patrol & Git Worktree Delivery
- Topological DAG scheduling with configurable team/device concurrency caps and dynamic backpressure.
- Executes each issue in an isolated **Git worktree** or managed clone, backed by verification caching, baseline failure diagnosis & auto-repair, and automated blocker recovery.
- **Execution Workbench**: file-level Git diff viewer, inline code comments routed back for rework, structured test reports, merge records, and one-click rollback.

### 5. Built-In Lightweight SQLite Hybrid Memory, MCP & Cost Analytics
- **Zero WSL2 / Docker (~30–50 MB RAM)**: Built directly on SQLite with optional external Honcho compatibility and one-click migration:
  - **FTS5 + Float32 Vector RRF Hybrid Retrieval**: Zero-config SQLite FTS5 full-text recall (with CJK bigram tokenization) out of the box; configure any OpenAI-compatible Embedding API to store compressed `Float32` vectors and rank with **FTS5 + cosine similarity RRF fusion**.
  - **Controllable Lightweight Deep Profile Deriver**: Idle, low-priority single-concurrency distillation triggered by accumulated message thresholds, extracting long-term facts, project conventions, and user preferences with near-0% idle CPU.
- Built-in `daxe` MCP supports cross-agent session handoff (`codex://`, `dsh://`, `claude://`), issue dispatching, patrol control, knowledge base search, and team/common memory.
- Tracks per-model **completed count, first-pass rate, average duration, token consumption, and CNY cost** with team budget guards and local **AES-256-GCM** encrypted key vault (`~/.daex/master.key`).

## Continuous learning (planned)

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

## Architecture

```mermaid
flowchart LR
  subgraph Client[Client · Electron / Web 5180 / Mobile]
    UI[Unified Workbench UI<br/>Issues / Milestones / Patrol / Split Chat / Git Diff]
  end
  subgraph Server[Local Server · Fastify 5 · 5181]
    API[REST + SSE Streams]
    PATROL[Auto-Patrol Engine<br/>DAG Scheduler / Isolated Worktree / Merge Verify]
    CHAT[Native Chat & Cloud Relay<br/>LAN-First + Encrypted Relay]
    MCP[Daxe MCP Server<br/>Session Handoff / Dispatch / Memory]
    VAULT[AES-256-GCM Key Vault]
  end
  subgraph Agents[Agent Adapters · packages/adapters]
    A1[DSH / Codex / AntiGravity]
    A2[WorkBuddy / Claude / Gemini / Coze]
    A3[Remote Bridge / Custom CLI]
  end
  DB[(SQLite · ~/.daex/daex.db)]
  Client -->|Same-origin /api/*| API
  API --> PATROL
  API --> CHAT
  API --> MCP
  API --> VAULT
  PATROL --> Agents
  CHAT --> Agents
  Server --> DB
```

## Quick Start

**Requirements**: Node.js **≥ 22.13** (built-in `node:sqlite`) and `pnpm` 10.

```bash
git clone https://gitee.com/Tanyongquan/daex.git
cd daex
corepack enable
pnpm install --frozen-lockfile
pnpm db:migrate
```

Start development mode (Web on `5180`, Server on `5181`):

```bash
AUTH_TOKEN=dev-token pnpm dev
```

Build the Windows desktop installer (`apps/desktop/dist/daxe-<version>-x64-setup.exe`):

```bash
pnpm --filter @daex/desktop run package
```

## Repository Layout

```text
apps/
  desktop/          # Electron desktop shell (embedded server + tray + NSIS updater)
  web/              # React 19 + Tailwind CSS v4 frontend
  server/           # Fastify 5 + Drizzle + SQLite backend
packages/
  core/             # Domain models, provider catalog, scheduling, MCP guide
  adapters/         # Multi-agent adapters and process supervisor
  protocol/         # Shared protocol and RunEvent definitions
  mcp-server/       # Daxe MCP server implementation
  device-agent/     # Remote device bridge agent
  installer/        # Environment detection & dependency installer
docs/               # Architecture, ADRs, user guide, and agent integration docs
```

## License

[GNU AGPL v3.0](LICENSE)
