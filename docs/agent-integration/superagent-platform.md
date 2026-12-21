# DeepSeek SuperAgent 平台核对（TAN-11038）

> 代码：`packages/adapters/src/superagent.ts`（执行）、`packages/core/src/agent/superagent.ts`（契约与 MCP patch）、
> `apps/server/src/modules/agents/superagent-profile.ts`（档案）、`apps/web/src/features/agents/AgentForm.tsx`（可选配置）。
> 核对时间：2026-12-03；真实实例：`C:\dsh-superagent`。

## 1. 版本与边界（真实证据）

| 项            | 实测值                                                                                                   | 证据                                                        |
| ------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| bundle        | `dsh-superagent 0.1.0`                                                                                   | `C:/dsh-superagent/repo/package.json`                       |
| runtime       | `dsh 0.2.2-rc.5`                                                                                         | `DSH_HOME=C:/dsh-superagent/home dsh --version`             |
| 运行方式      | `dsh --profile superagent --no-open`，Web/管理 API 在 `127.0.0.1:3082`                                   | `run-superagent-loop.ps1` 与 `superagent.log`               |
| 管理 API 鉴权 | 只绑定 loopback；必须带 `x-orchestrator-request: 1`，且 Host/Origin 同源                                 | `src/app/http.ts:registerHttp` / `sameOrigin`；无头返回 403 |
| 产品声明      | `dsh-superagent` README 明确写 “Research prototype for reference only, not an official DeepSeek product” | 仓库 README                                                 |

**范围说明**：这里适配的是本机 DSH SuperAgent bundle 的 orchestrator 管理 API，不是任何未验证的云端 SaaS。
没有云端实例、账号或公开 HTTPS 管理接口，因此远端接入标为**暂不支持**。

## 2. 公开扩展接口与异步执行

真实入口（均为 `src/app/http.ts` 注册的 `/orchestrator/api/*`）：

| 操作      | 方法 / 路径                  | 用途                                                                                                        |
| --------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 投递任务  | `POST /intake`               | body: `text`、`chatId`、`actorId`、可选 `messageId`/`addressed`；返回 `ok`、`triggerId`、`thread`、`result` |
| 读取线程  | `GET /threads/:key`          | 返回该线程的 `tickets`、`pending` 与消息预览                                                                |
| 读取结果  | `GET /tickets/:id`           | 返回 `stage`、`summary`（最新 report.summary）、assignments、inputs                                         |
| 停止任务  | `POST /tickets/:id/stop`     | 结束票据与赋值                                                                                              |
| 状态/健康 | `GET /state`、`GET /sources` | 部署检查、Source 健康、worker 队列                                                                          |

异步链路：`intake` 只把 Trigger 入队（`result: "stored"`），随后由 Engine 评估、建 Ticket、启动 worker session；
结果通过 Ticket 的 `summary` 与 stage 回传。适配器轮询票据并写 Daxe `run_events`，不伪造同步返回。

### 2026-12-03 真实实例验收

命令（本机，管理 API 只接受同源头）：

```bash
curl -sS -H 'x-orchestrator-request: 1' -H 'Origin: http://127.0.0.1:3082' \
  http://127.0.0.1:3082/orchestrator/api/state
curl -sS -X POST -H 'x-orchestrator-request: 1' -H 'Origin: http://127.0.0.1:3082' \
  -H 'Content-Type: application/json' \
  --data '{"text":"TAN-11038 适配器连通性自检：仅回复 OK，不要修改任何文件。","chatId":"daxe-tan-11038","actorId":"daxe-adapter","messageId":"tan11038-1796306184","addressed":"direct"}' \
  http://127.0.0.1:3082/orchestrator/api/intake
```

结果：

- `GET /state` 200：`setup.problem.code = "repositoryUnset"`，`health.runtime.state = "paused"`，`maxWorkers = 3`。
- `POST /intake` 200：`{"ok":true,"triggerId":"9ac16559b932a9a22ab44aa801190a0f","thread":"daxe-tan-11038:tan11038-1796306184","result":"stored"}`。
- `GET /threads?filter=evaluating` 能看到该线程 `stage: "queued"`、`pending: 1`，但 `tickets: []`。
- `GET /decisions` 与 `GET /tickets?state=open` 都是空：**没有生成票据，也没有结果回传**。
- `GET /sources`：`github` 处于 `setup` / `repositoryUnset`，`feishu` 等待 bot，`history` 等待 Feishu bot。

结论：**异步投递能力已实测；端到端执行与结果回传被实例的部署检查阻塞**。适配器在该状态下发
`error{code:"SUPERAGENT_SETUP_PENDING"}` + `done{status:"failed"}`，不会等待超时后伪装成功。

## 3. Daxe MCP 工具调用（原生 patch / 无兼容桥冒充）

DSH 自带 `@deepseek-ai/dsh-mcp-client`（官方包文档 `docs/user/guide/mcp-memory.md` 与
`@deepseek-ai/dsh-mcp-client/README.md`）：支持 `transport: streamable-http` + `url` + `headers`，
工具注册为 `mcp__<serverName>__<tool>`；断线有指数退避重连，失败时调用可见报错而非假成功。

`buildSuperAgentClientConfig()` 把 patch 纳入服务端统一的 `McpClientConfig`
（`format: 'superagent-cordis-yaml'`），配置路径与安装步骤由 `apps/server/src/modules/mcp-connect/config.ts`
生成，档案页与 `/api/mcp-connect/config` 共用同一份结构；底层 patch 仍由 `buildSuperAgentMcpPatch()` 生成，
可 `dsh --profile superagent --patch <file>` 加载：

```yaml
- insert:
    - id: mcp-daxe-superagent
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: daxe
        transport: streamable-http
        url: http://127.0.0.1:5181/api/agent-worker/mcp
        headers:
          Authorization: !!js '`Bearer ${process.env.DAXE_AGENT_TOKEN}`'
        reconnect:
          enabled: true
          maxAttempts: 10
```

Bearer 值只从进程环境变量读取，**不写进 patch、数据库或前端**。需先为该 Agent 生成 Worker 密钥并绑定团队；
没有密钥时档案里 `available=false`，不展示为可用。REST 代理列在档案里但标为**暂不支持**，
因为未验证 SuperAgent 内置工具能携带 Bearer 调用 `/api/agent-worker/*`。

## 4. 同一团队 Daxe Memory 读写

与 TAN-11026 相同：Daxe 保存带团队的 Agent 时写入 `agent_memory_connections`，复用同一个 Daxe Memory 服务实例与
`团队 → workspace` 映射，来源身份为 `平台ID:AgentID`。SuperAgent 经 Daxe MCP 工具 `search_team_memory` /
`save_team_memory` 读写同一团队记忆，按绑定权限访问。

档案中的 `memoryConfigured` 来自 Daxe 内置记忆引擎状态。

## 5. 切换为调度 Agent 后的能力归属

`canBeDispatcher` 仅在「平台配置合法 + 管理 API 可达 + 已绑定团队」时为真。满足前置条件后使用 Daxe 既有能力：

| 环节         | 真实实现                                                                                          | 归属            |
| ------------ | ------------------------------------------------------------------------------------------------- | --------------- |
| 周期同步     | `ScheduleService.tick()`（租约、窗口去重、内容指纹）                                              | Daxe            |
| 目标分析     | `schedule_configs.goal` / `conditions` 进入 run prompt                                            | Daxe + 模型判断 |
| 事项增删改查 | MCP 业务工具 `search_issues` / `get_issue` / `create_issue` / `update_issue` / `set_issue_state`  | Daxe MCP        |
| 跨平台派单   | `DispatcherService.deliverToAgent`；桥接 Agent 只登记 queued 等 Worker 认领                       | Daxe            |
| 执行结果回写 | 本机 run 写 `run_events`；Worker 走 `report_issue_result`；SuperAgent ticket summary 由适配器轮询 | Daxe + 适配器   |

这些不是 SuperAgent 原生能力，也没有被说成已端到端验证：档案中统一标 `source: "daxe"` 和 `configured`，
只有 `POST /api/schedule/tick` 实际执行过、或有成功 run 记录后才能标 `ready`。

## 6. 明确「暂不支持 / 未验证」

- 结构化输出：SuperAgent 没有 `--output-schema` 等价参数。
- 会话恢复：管理 API 没有 resume 入口；`adapter.resume()` 固定抛错。
- 远端 HTTPS 管理 API：原生只监听 loopback，且强制同源头。
- 直接改 assignee / 建 run 的 MCP 工具：不存在；派单由 Daxe 调度器执行。
- 无凭据 REST 桥接：未验证，不提供。
- 真实模型 turn 的文本产出：本机实例 setup 未完成，未取得内容层证据。
- 桌面图形界面的 MCP 开关：未验证；只提供 DSH patch 配置路径。

## 7. 验收命令与结果

| 命令                                                                        | 结果                                                               |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `node packages/core/src/agent/superagent.test.ts`                           | 4/4 通过                                                           |
| `node packages/adapters/test/superagent.test.ts`                            | 5/5 通过                                                           |
| `node apps/server/src/modules/agents/superagent-profile.test.ts`            | 3/3 通过                                                           |
| `node apps/server/src/modules/agents/agents.test.ts`                        | 16/16 通过                                                         |
| `node apps/server/src/modules/mcp-connect/config.test.ts`                   | 10/10 通过                                                         |
| `node apps/server/src/db/db.test.ts`                                        | 6/6 通过                                                           |
| `node --test-force-exit apps/web/test/agent-form-superagent.test.ts`        | 1/1 通过                                                           |
| `pnpm --filter @daex/server typecheck`、`pnpm --filter @daex/web typecheck` | 通过                                                               |
| `pnpm --filter @daex/web build`                                             | 通过                                                               |
| `node apps/server/src/modules/mcp-connect/routes.test.ts`                   | 3/8 通过；5 项为基线环境的 MCP initialize HTTP 500，路由文件未改动 |

## 8. 阻塞与恢复条件

部署者需在 SuperAgent Web 面板完成 setup（配置 GitHub 仓库或可用 Source、恢复 Feishu bot），
使 `GET /state` 的 `setup.problem` 为空且 `health.runtime.state` 不是 `paused`；之后才可在真实实例上复验：
`intake → ticket → summary` 回传、原生 MCP 工具发现与调用、同团队 Daxe Memory 读写、调度 Agent 端到端。
本机 plugin `peer-link-v1` 还报 `Cannot find package '@deepseek-ai/dsh-tools'`（见 `superagent.err.log`），
该错误与 MCP patch 无直接因果，但同样是未修复的实例健康问题，保留为证据。
