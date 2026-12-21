# Daex MCP 控制面（TAN-9854 / M3-3）

`@daex/mcp-server` 是一个 **stdio MCP server**：把 Daex 本地 REST 包装成受控工具，供内置 DSH 智能体「用对话操作软件」。

## 启动

```bash
pnpm --filter @daex/mcp-server build
DAEX_API_URL=http://127.0.0.1:5181 DAEX_TOKEN=dev-token node packages/mcp-server/dist/cli.js
```

- 协议：JSON-RPC 2.0，逐行（一个 JSON 一行）；支持 `initialize` / `notifications/initialized` / `tools/list` / `tools/call` / `ping`。
- 鉴权：`DAEX_TOKEN`（或 `AUTH_TOKEN`）作为 `x-daex-token` 发给 REST。
- 写操作带 `Idempotency-Key`；server 端持久化去重并回放，MCP 调用写 `audit_log`。

## DSH `mcp.json` 片段

```json
{
  "mcpServers": {
    "daex": {
      "command": "node",
      "args": ["C:/work/daex/packages/mcp-server/dist/cli.js"],
      "env": {
        "DAEX_API_URL": "http://127.0.0.1:5181",
        "DAEX_TOKEN": "dev-token"
      }
    }
  }
}
```

## 工具清单（19）

| 工具 | REST | 说明 |
| --- | --- | --- |
| `list_issues` | `GET /api/issues` | 按 team/state/assignee 过滤，游标分页 |
| `get_issue` | `GET /api/issues/:id` | |
| `create_issue` | `POST /api/issues` | 返回 `identifier`（DCL-N）、`version` |
| `update_issue` | `PATCH /api/issues/:id` | 需 `version` 乐观锁 |
| `set_state` | 同上 | 只改 state |
| `set_priority` | 同上 | 只改 priority |
| `add_labels` | `PUT /api/issues/:id/labels` | 整组覆盖 |
| `assign_issue_to_agent` | `PATCH /api/issues/:id` | `agentId=null` 取消指派 |
| `assign_project_to_agent` | `PATCH /api/projects/:id` | 写 `defaultAgentId` |
| `set_project_auto_assign` | `PATCH /api/projects/:id` | 写 `autoAssignNewIssues` |
| `list_agents` | `GET /api/agents` | |
| `get_agent_status` | `GET /api/agents/status` | 实时状态（run/心跳/队列） |
| `set_agent_auto_mode` | `POST /api/agents/:id/enabled` | 自动接单开关（等价 enabled） |
| `start_run` | `POST /api/issues/:id/run` | 异步启动，返回 run |
| `get_run` | `GET /api/runs/:id` | 状态/日志/产物 |
| `cancel_run` | `POST /api/runs/:id/cancel` | |
| `search` | `GET /api/issues` + 本地过滤 | 标题/编号；返回 `scanned` |
| `add_comment` | `POST /api/issues/:id/comments` | 作者类型固定 agent |
| `list_projects` | `GET /api/projects` | 含进度 |

## 错误约定（验收 2）

`tools/call` 永远返回 MCP 结果而不是 JSON-RPC 崩溃：

```json
{
  "isError": true,
  "content": [{ "type": "text", "text": "{\"code\":\"INVALID_ARGUMENT\",\"message\":\"title: Required\"}" }],
  "structuredContent": { "code": "INVALID_ARGUMENT", "message": "title: Required" }
}
```

- 入参校验失败：`INVALID_ARGUMENT`（带字段路径）
- REST 4xx/5xx：透传服务端 `error.code`（如 `NOT_FOUND`/`CONFLICT`）
- 未知工具：JSON-RPC `-32602`

## 审计与幂等（验收 3）

- 每次 `tools/call` 成功/失败都会 `POST /api/audit`，写入 `audit_log`（run_id、actor、tool、decision、detail、time）；`GET /api/audit?runId=...` 可按 run 查询。
- 写调用带 `Idempotency-Key`；server 端 `idempotency_keys` 会占位、缓存首次响应，重试回放且不重复写。
- issue 的创建/状态/优先级/指派/标签仍写 `activities`，可二次追溯。

## 暂未启用

- `search_kb` / `get_doc` 依赖 M9-4/K2 向量检索与文档读取端点；当前未加入 `tools/list`，避免暴露必然 404 的工具。

## 测试

```bash
node packages/mcp-server/src/mcp-server.test.ts   # 9/9
pnpm verify                                       # typecheck + lint + test + build
```

覆盖：initialize、tools/list（21 个）、create_issue 请求体与幂等键、非法参数、未知工具、add_comment、REST 错误映射、search 过滤、Zod 错误格式。

## 策略门禁与确认（TAN-10027 / TAN-10035）

- **默认开启（fail-closed）**：未设置环境变量时，写/危险/批量工具一律先走服务端
  `POST /api/mcp-policy/evaluate`，返回 `confirmation_required` 且**不执行 handler**。
  只有显式 `DAEX_MCP_POLICY=0` 且 `NODE_ENV !== 'production'` 才允许直连（本地调试用）。
- **会话隔离**：每个 MCP stdio 进程在启动时生成 `PROCESS_SESSION_ID`
  （优先级 `DAEX_MCP_SESSION` > `DAEX_RUN_ID` > `mcp-<pid>-<随机>`），
  `session_allow` 授权只对该会话生效，跨进程/跨连接不共享。
- **批准后重放**：`tools/call` 可在 `params._meta.confirmationId`（或 `params.confirmationId`）
  带上一次确认单 id。服务端校验「同会话 + 同工具 + 参数指纹一致 + 未消费」后放行**一次**，
  并标记已消费；换参数、跨会话或重复重放都会重新要求确认。
- 审计：每次 evaluate / 决议写 JSONL，重启后仍可追溯。
