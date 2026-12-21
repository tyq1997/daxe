# Daxe · Multiple agents, connected devices and shared memory

<p align="center">
  <img src="apps/web/src/assets/brand/daxe.svg" width="72" height="72" alt="Daxe Logo" />
</p>

<p align="center">
  <strong>Give agents on different machines the project context they need to work together.</strong>
</p>

<p align="center">
  <a href="README.md">中文 / Bilingual README</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="LICENSE">AGPL-3.0 License</a>
</p>

---

## Overview

**Daxe is a local-first workspace for AI agents running on different machines.** Ask Codex to change the code on your laptop, run regression tests with DSH on a cloud PC, and have WorkBuddy review the results against the same acceptance criteria. Follow the issues, conversations, diffs and test reports in one place.

[Website](https://www.daxe.online/) · [Windows download](https://www.daxe.online/#download) · [GitHub](https://github.com/tyq1997/daxe) · [Gitee](https://gitee.com/Tanyongquan/daxe)

## A handoff across devices

> A customer loses connectivity at checkout and submits again. How do we make sure only one order is created?

| Agent | Device | Handoff |
| --- | --- | --- |
| Codex | Local workstation | Reuse the request ID on retries. Record the rule in project memory so that one request ID always maps to one order. |
| DSH | Cloud PC | Check out the change, look up the rule, test reconnects and double clicks, and attach the results to the issue. |
| WorkBuddy | Laptop | Review the diff and test report against the shared criteria and flag missing cases. |

## What you can do

- **Split work between agents.** Edit the proposed issues, dependencies and assignments before creating them. Dispatch manually or start a patrol to run independent issues in parallel and wait for prerequisites. Check chat, execution and MCP availability separately for each agent.
- **Connect machines.** Remote bridges are available for Codex, DSH, WorkBuddy, Antigravity and TRAE. Daxe tries a direct LAN connection first and can fall back to a configured cloud relay. Keep the controlling desktop and remote bridge online, with the repository and tools available on the target machine.
- **Share memory by permission.** Keep personal preferences, project decisions and team knowledge in their respective scopes. Authorized agents can use the Daxe MCP tools `save_team_memory` and `search_team_memory` to record and retrieve relevant decisions across sessions without sharing entire conversations.
- **Search locally.** SQLite FTS5 provides full-text search out of the box. Configure an embedding model for hybrid retrieval or a language model to extract durable facts. If you choose an external model service, it receives the relevant text.
- **Review the work.** Follow agents in split panes and inspect the queue, logs, Git diffs and deliverables. Use separate Git worktrees for code changes, pause and resume blocked work, and track time, token usage and costs by project and model.

![Illustration of the Daxe execution queue and code review](docs/public/workbench.svg)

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

**Requirements**: Node.js **≥ 22.13** and `pnpm` 10.

```bash
git clone https://github.com/tyq1997/daxe.git
cd daxe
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
docs/               # Public overview and workbench illustration
```

## License

[GNU AGPL v3.0](LICENSE)
