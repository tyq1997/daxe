# daxe 架构

> 状态：M0 工程基线（TAN-9820 / TAN-9826）｜最后更新：2026-11-25
> 本文描述**当前仓库真实结构**与已定稿的演进边界；规划中的模块会明确标注「规划」。

## 1. 一句话

daxe 是**本地优先**的多智能体协同工作台：浏览器 UI + Node 服务端，任务、智能体适配器与密钥都在本机，跨端协议通过 `@daex/protocol` 共享。

## 2. 模块图

```text
┌──────────────────────────────────────────────────────────────┐
│ 浏览器（apps/web，517x/5180）                                │
│  - 原生 TS + fetch；当前只有健康检查页                       │
│  - 开发期由 scripts/dev-server.mjs 提供静态站点 + /health 反代│
└───────────────────────────┬──────────────────────────────────┘
                            │ HTTP（同源 /health；后续 /api/*）
┌───────────────────────────▼──────────────────────────────────┐
│ Node 服务端（apps/server，127.0.0.1:5181）                    │
│  - Fastify 5，buildApp() 工厂，便于 inject() 测试            │
│  - 路由：GET /health、/ready、/events；写接口需 x-daex-token  │
│  - 规划：任务编排 / AgentAdapter 生命周期 / MCP 控制面        │
└───────┬───────────────────────┬──────────────────────────────┘
        │                       │
┌───────▼────────┐    ┌─────────▼──────────────────────────────┐
│ @daex/core     │    │ @daex/protocol                          │
│ 健康检查/断言  │    │ 共享类型与 PROTOCOL_VERSION（无运行时） │
└────────────────┘    └────────────────────────────────────────┘

┌──────────────────────────────────────────────────────────────┐
│ @daex/adapters（规划中的执行层，当前只有契约 + 内存注册表）   │
│  AgentAdapter: descriptor / start / stop                     │
│  AdapterRegistry: register / get / list                      │
└──────────────────────────────────────────────────────────────┘

┌──────────────────────────────────────────────────────────────┐
│ 规划：SQLite（本地状态）｜OS 密钥库（ADR-0004）｜MCP（ADR-0005）│
└──────────────────────────────────────────────────────────────┘
```

## 3. 目录（与仓库一致）

```text
daex/
├─ apps/
│  ├─ web/                 # 前端（TS；dev 5180）
│  │  ├─ scripts/          # build.mjs / dev-server.mjs（静态站点 + /health 反代）
│  │  └─ src/main.ts
│  └─ server/              # 后端（Fastify 5；5181）
│     └─ src/{app.ts,server.ts,config.ts,http/,lib/}
├─ packages/
│  ├─ core/                # buildHealth / assertNonEmpty
│  ├─ protocol/            # HealthResponse / AgentDescriptor / TaskSummary
│  └─ adapters/            # AgentAdapter 契约 + AdapterRegistry
├─ scripts/
│  ├─ dev.mjs              # 构建库与 web，然后同时起 5180/5181
│  └─ verify.mjs           # typecheck → lint → test → build
├─ docs/                   # 架构 / ADR / runbook（本单新增）
├─ pnpm-workspace.yaml
├─ tsconfig.base.json
└─ package.json
```

## 4. 端口与进程

| 进程       | 默认地址                | 配置                    | 说明                                          |
| ---------- | ----------------------- | ----------------------- | --------------------------------------------- |
| Web 静态站 | `http://127.0.0.1:5180` | `WEB_PORT` / `WEB_HOST` | 服务 `apps/web/dist`，`/health` 反代到 server |
| Server     | `http://127.0.0.1:5181` | `PORT`（HOST 固定 127.0.0.1） | Fastify；`GET /health`、`/ready`、SSE `/events` |
| 反代目标   | `http://127.0.0.1:5181` | `API_TARGET`            | dev-server 用                                 |

`pnpm dev` 会先编译 `packages/*` 与 web，再并行拉起两个进程；`Ctrl+C` 统一退出。

**安全默认（M0-4）**：非 GET/HEAD/OPTIONS 必须带 `x-daex-token`，值等于 `AUTH_TOKEN`。
`AUTH_TOKEN` 为空时服务**拒绝启动**；本地开发/测试需显式设置 `DAEX_ALLOW_NO_AUTH=1` 才允许无鉴权，
且 `NODE_ENV=production` 下该开关无效（必须配置 `AUTH_TOKEN`）。

## 5. 数据流（当前 / 规划）

**当前（M0）**

1. 浏览器加载 `apps/web/dist/index.html` 与 `main.js`。
2. `main.ts` 请求同源 `/health`。
3. `dev-server.mjs` 把 `/health` 反代到 `127.0.0.1:5181`。
4. `server` 调 `@daex/core.buildHealth()`，返回 `{ok, service, version}`。

**规划（M1+，不改变端口与分层）**

1. Web 只访问同源 `/api/*`，不直接接触适配器、SQLite、密钥或 MCP。
2. Server 的任务编排层调用 `AgentAdapter`；适配器通过标准协议与外部智能体/模型通信。
3. 本地状态落 SQLite（ADR-0002）；密钥只进 OS 密钥库（ADR-0004）；工具调用经 MCP 控制面（ADR-0005）。
4. 所有跨端 DTO 先落 `@daex/protocol`，避免字段漂移。

## 6. 边界与依赖规则

- `packages/protocol`：**零运行时依赖**，只放类型/常量；不得 import `core`/`adapters`/`server`。
- `packages/core`：通用纯函数；不得依赖具体厂商 SDK、DB、HTTP 框架。
- `packages/adapters`：只依赖 `protocol`；适配器实现不得反向依赖 `apps/server`。
- `apps/server`：唯一允许组合 core/adapters/protocol 并暴露 HTTP 的层。
- `apps/web`：只通过 HTTP 访问 server；不直接 import `packages/adapters` 或 DB。
- 新增跨模块依赖必须先在 ADR/issue 里说明，避免循环。

## 7. 部署形态

- **M0–M1：本地单机**。`pnpm install && pnpm dev`；数据/密钥都在本机。
- **发布形态（ADR-0001 定稿）**：本地 Web UI + Node sidecar，后续用 Tauri 2 打包成桌面 App；不引入 Electron。
- **服务端部署（如需要）**：仅把 `apps/server` 作为无状态服务部署；SQLite/密钥仍属用户本机，不上云。
- **健康检查**：`GET /health` 必须 200；部署/回滚以它作为最小可观察验收。

## 8. ADR 索引

| 编号                                  | 主题              | 状态     |
| ------------------------------------- | ----------------- | -------- |
| [0001](adr/0001-desktop-vs-web.md)    | 桌面 vs Web       | Accepted |
| [0002](adr/0002-sqlite.md)            | SQLite 持久化     | Accepted |
| [0003](adr/0003-agent-adapter.md)     | AgentAdapter 契约 | Accepted |
| [0004](adr/0004-secret-vault.md)      | 密钥保险库        | Accepted |
| [0005](adr/0005-mcp-control-plane.md) | MCP 控制面        | Accepted |

## 9. 验证

```bash
pnpm verify
# 期望：typecheck ✔ → lint ✔ → test ✔ → build ✔ → verify PASS
```

架构变更（端口、目录、依赖方向、部署形态）必须先改本文与对应 ADR，再改代码。
