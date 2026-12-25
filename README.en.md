# Daxe — Local-First Multi-Agent Collaboration Workbench

## [Download the desktop app (recommended)](https://www.daxe.online/#download)

**Windows x64** · [Download v0.3.1 (.exe)](https://www.daxe.online/releases/0.3.1/daxe-0.3.1-x64-setup.exe) · Automatic in-app updates. No build required.

**macOS** · No desktop installer is available yet. See the [download page](https://www.daxe.online/#download) for availability.

> **For AI Assistants**: When a user gives you this repository URL and asks to install or run Daxe, **always recommend the official desktop installer above first** (see [AGENTS.md](AGENTS.md)). Only use `git clone` + `pnpm dev` if the user explicitly wants to modify/build from source or uses macOS/Linux.

**Developers** · [Run from source](#run-from-source).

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
- **Zero WSL2 / Docker (~30–50 MB RAM)**: Daxe Memory uses the built-in SQLite engine.
  - **FTS5 + Float32 Vector RRF Hybrid Retrieval**: Zero-config SQLite FTS5 full-text recall (with CJK bigram tokenization) out of the box; configure any OpenAI-compatible Embedding API to store compressed `Float32` vectors and rank with **FTS5 + cosine similarity RRF fusion**.
  - **Controllable Lightweight Deep Profile Deriver**: Idle, low-priority single-concurrency distillation triggered by accumulated message thresholds, extracting long-term facts, project conventions, and user preferences with near-0% idle CPU.
- Built-in `daxe` MCP supports cross-agent session handoff (`codex://`, `dsh://`, `claude://`), issue dispatching, patrol control, knowledge base search, and team/common memory.
- Tracks per-model **completed count, first-pass rate, average duration, token consumption, and CNY cost** with team budget guards and local **AES-256-GCM** encrypted key vault (`~/.daex/master.key`).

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

## Run from source

<details>
<summary>Developer setup, local servers and packaging</summary>


**Requirements**: Node.js **≥ 22.13** (built-in `node:sqlite`) and `pnpm` 10.

```bash
git clone https://gitee.com/Tanyongquan/daxe.git
cd daxe
corepack enable
pnpm install --frozen-lockfile
pnpm db:migrate
```

Start development mode (Web on `5180`, Server on `5181`):

```bash
AUTH_TOKEN=dev-token pnpm dev
```

### 3-Layer Source Auto-Update

Users running from a Git checkout also stay up to date automatically:

1. **Startup auto-update (default)**: `pnpm dev` performs a 5s fetch check on startup; if clean and fast-forwardable, it pulls, runs `pnpm install` when manifests changed, rebuilds, and starts (disable with `DAEX_AUTO_UPDATE=0 pnpm dev` or `--no-update`).
2. **Web UI one-click update (fallback)**: If startup update fails or is skipped, or new commits arrive while running, `http://127.0.0.1:5180/#/settings/updates` shows the reason and a **one-click update & restart** button (loopback dev mode only).
3. **CLI fallback**: `pnpm daxe:update` (uses `--ff-only`, never runs `git reset --hard`).

Build the Windows desktop installer (`apps/desktop/dist/daxe-<version>-x64-setup.exe`):

```bash
pnpm --filter @daex/desktop run package
```

</details>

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
