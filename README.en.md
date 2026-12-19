# Daxe — Local-First Multi-Agent Collaboration Workbench

<p align="center">
  <img src="apps/web/src/assets/brand/daxe.svg" width="72" height="72" alt="Daxe Logo" />
</p>

<p align="center">
  <strong>Local-First · Multi-Agent Collaboration · Linear-Style Issue Tracking · Unattended Auto-Patrol</strong>
</p>

<p align="center">
  <a href="README.md">中文 / Bilingual README</a> ·
  <a href="docs/user-guide.md">User Guide</a> ·
  <a href="docs/architecture.md">Architecture</a> ·
  <a href="LICENSE">AGPL-3.0 License</a>
</p>

---

## Overview

**Daxe** is a **local-first multi-agent engineering workbench** combining an **Electron desktop shell**, a **React 19 + Tailwind CSS v4 web workspace**, a **Fastify 5 + SQLite backend**, and a **unified MCP & adapter control plane**.

Instead of scattering tasks across isolated terminal tabs and chat windows, Daxe connects **DSH, Codex, AntiGravity, WorkBuddy, Claude Code, Gemini CLI, Coze, OpenClaw, SuperAgent**, custom CLIs, and remote-device agents onto a single Linear-style project board—supporting split-pane native chat, AI-assisted issue planning, unattended automated patrol execution, isolated Git worktree delivery, and shared team memory.

> Current Desktop Release: **v0.2.38** · License: **AGPL-3.0**

## Core Capabilities

### 1. Multi-Agent Hub & 6-Dimension Health Matrix
- Supports **DSH, Codex, AntiGravity, WorkBuddy, Claude Code, Gemini CLI, Coze, OpenClaw, SuperAgent**, custom CLIs, and remote Workers.
- Monitors 6 real-time dimensions (**Installed, Authenticated, Session Ready, Task Ready, MCP Tools, Shared Memory**) with one-click self-check, local MCP repair, and copyable troubleshooting prompts.
- **LAN-First + End-to-End Encrypted Cloud Relay**: remote Workers prefer direct LAN connections and seamlessly fail over to encrypted HTTPS cloud relay with idempotent request receipts.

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

### 5. Built-In MCP Server, Memory & Cost Analytics
- Built-in `daxe` MCP supports cross-agent session handoff (`codex://`, `dsh://`, `claude://`), issue dispatching, patrol control, knowledge base search, and team/common memory.
- Tracks per-model **completed count, first-pass rate, average duration, token consumption, and CNY cost** with team budget guards.
- API keys are encrypted locally using **AES-256-GCM** (`~/.daex/master.key`).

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
