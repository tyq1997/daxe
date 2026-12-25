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

## Daxe Studio 工具（TAN-11269，13 个）

Studio 工具全部只通过 REST 控制面访问 Studio（不直接读写本机文件或启动进程），并接入 `mcp-policy` 风险分级：查询类自动放行，建站/预览启停/核销/构建等写操作需要确认或在已授权会话内放行。

| 工具 | REST | 说明 |
| --- | --- | --- |
| `studio_list_templates` | `GET /api/studio/templates` | 按项目类型、来源（官方 `builtin` / 自定义 / 外部市场 `registry_remote`）、可见范围、标签、关键字检索 |
| `studio_create_project` | `POST /api/studio/projects/from-template` + `POST /api/studio/projects` | 基于模板与可选 `designMarkdown`（写入 `.daxe/DESIGN.md`）建站并自动注册 Studio 项目 |
| `studio_get_project` | `GET /api/studio/projects/:id` + `/files/content` | 读取 `.daxe/project.yaml`、`DESIGN.md`/`rules.md` 摘要与脚本 |
| `studio_save_project_as_template` | `POST /api/studio/templates/from-project` | 复用 S9 接口将项目沉淀为可复用模板 |
| `studio_check_env` | `POST /api/studio/env/check` | Node、包管理器、Git 环境检查 |
| `studio_start_preview` | `POST /api/studio/projects/:id/sessions/start` | 启动/复用预览会话与隔离代理 |
| `studio_stop_preview` | `POST /api/studio/sessions/:sessionId/stop` | 按 `sessionId` 停止单个，或按 `projectId` 停止全部活跃预览 |
| `studio_get_status` | `GET /api/studio/projects/:id` / `GET /api/studio/sessions/:sessionId` | 返回 phase、`ready`、`hmrReady`、`previewTarget` 与错误数 |
| `studio_get_errors` | `GET /api/studio/sessions/:sessionId/diagnostics` | 用 `sessionId` 或 `projectId` 聚合编译/类型/运行时/控制台/网络/构建诊断 |
| `studio_capture_preview` | `POST /api/studio/sessions/:sessionId/screenshots/capture` + `GET` 资产 | 桌面原生或 Playwright 截图；默认同时返回可直接查看的 PNG image content 做视觉自检 |
| `studio_list_annotations` | `GET /api/studio/projects/:id/annotations` | 拉取页面元素批注队列（可按状态/路由/会话过滤） |
| `studio_resolve_annotation` | `PATCH /api/studio/annotations/:annotationId` | 核销批注（默认 `resolved`，可写核销说明） |
| `studio_build_project` | `POST /api/studio/projects/:id/build` | 执行生产构建，返回 `ok`/产物清单/诊断日志 |

**标准 AI 自主验证闭环**（同时写入 Studio 默认 `.daxe/rules.md` 与内置 MCP 引导）：

`修改代码 → studio_get_status 等 HMR 就绪 → studio_get_errors 确认 0 错误 → studio_capture_preview 截图肉眼自检排版/白屏 → 如有用户批注则调 studio_resolve_annotation 核销`

HMR `updated` / `full-reload` 成功后会清理旧页面实例的编译、运行时、控制台与网络诊断，确保修复后 `studio_get_errors` 能归零；若新页面仍出错，桥接脚本会重新上报。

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
