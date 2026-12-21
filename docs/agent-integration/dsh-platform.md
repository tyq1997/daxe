# DSH（DeepSeek Harness）平台适配核对与验收（TAN-11036）

> 结论先行：已按真实 `dsh 0.2.2-rc.5` 修正 CLI 契约、工作目录、MCP 配置、超时与结果读取；
> 用真实的 Daxe 服务实例完成 MCP 握手/工具发现、事项增删改查、跨平台派单与结果回写的实测。
> **模型凭据缺失**，因此「模型发起 tools/call」「目标分析结果」「Daxe Memory 实连读写」仍未验证，保留阻塞与证据。

## 1. 核对环境

| 项 | 实测值 | 命令 |
| --- | --- | --- |
| DSH 版本 | `0.2.2-rc.5`（官方 npm 包 `@deepseek-ai/dsh`） | `dsh --version` |
| Node | `v22.22.2` | `node --version` |
| Windows 可执行文件 | `C:\node\dsh`、`C:\node\dsh.cmd`（**没有 dsh.exe**） | `where dsh` |
| 真实 Daxe 实例 | `http://127.0.0.1:5181`，独立临时 SQLite，`DAEX_ENABLE_LOCAL_MCP=1` | `node apps/server/src/server.ts` |
| 平台角色 | DSH Agent（本机 CLI）+ 外部 Worker Agent（MCP/HTTP 桥） | `/api/agents` |

## 2. 修正前后的真实差异

| 项 | 旧配置/旧契约 | 0.2.2-rc.5 实测 | 处理 |
| --- | --- | --- | --- |
| 启动 | `dsh --headless --json --prompt <text>` | `error: --profile <name> is required` | `dsh --profile headless --json -` |
| prompt | `--prompt` 参数 | 位置参数，或单独的 `-` 从 stdin 读取 | prompt 走 stdin，不进入命令行 |
| 工作目录 | `--cwd <dir>` | 没有该参数；取进程 cwd，并回显在首个 `session` 事件 | 由 executor/adapter 设置进程 cwd |
| 续接 | `--resume <sessionId>` | `--session-id <id>`；未知 id 输出 `error` 并退出 1 | 用 `session` 事件的 sessionId，未知 id 不伪造 |
| JSONL | `usage` / `done` 事件 | `session/status/text/thinking/tool_call/tool_result/error/final` | `tool_call.tool`、`tool_result.status`、`final.reason` 全部按真实字段解析 |
| 结果判定 | `done` 事件 | `final` 携带完整答复与 durable turn reason；退出码 0/1 | `final.reason.kind='error'` 映射 failed，并以真实退出码为准 |
| MCP | 通用 `mcpServers` JSON | headless 默认只挂载 `mcp-resources`；需 insert `@deepseek-ai/dsh-mcp-client` | 由 core 生成 cordis patch YAML，凭据只引用环境变量 |
| 模型列表 | `dsh models --json` | 没有该命令；模型由 profile 的 provider 配置决定 | 不再探测/展示虚构模型 |

生成的 patch 顶层必须是 `- insert:`，直接写 `- id:` 会报 `patch: entry "mcp-daxe" not found`。
已用 `dsh --patch <file> --profile headless --dump-config` 验证生成的 patch 中出现 `mcp-daxe / @deepseek-ai/dsh-mcp-client`。

## 3. 三项能力实测（真实平台实例）

### 3.1 Daxe MCP 工具调用：原生 MCP，非兼容桥

1. 用 `/api/mcp/connections` 为 `deepseek-harness` 签发 **native** 凭据（`daxe_mcp_…`，仅日志/响应中出现一次，本文档不记录明文）。
2. 用 core 的 `buildDshMcpPatch()` 生成 patch，`tokenEnv: DAEX_MCP_TOKEN`；
   patch 中只有 ``Authorization: !!js '`Bearer ${process.env.DAEX_MCP_TOKEN}`'``，不落明文。
3. 执行：
   `DAEX_MCP_TOKEN=<一次性凭据> dsh --patch t11036-mcp.yml --profile headless --json - < prompt.txt`
4. 观察：
   - `failOnStartupError: true` 未触发，stderr 没有 `entry did not activate` → streamable-http 握手与工具同步成功；
   - stdout 为真实 `session / status / final` 事件，失败原因是 `MISSING_CREDENTIAL`（模型侧，不是 MCP 侧）；
   - 直接以 MCP SDK 调用 `tools/list` 返回 **30 个真实工具**，包括
     `get_workspace_info / create_issue / update_issue / set_issue_state / add_comment /
     search_team_memory / save_team_memory / claim_issue / renew_issue_lease / report_issue_result`。

失败恢复对照：把 `url` 指向 `http://127.0.0.1:59999/mcp` 后，同一 patch 输出
`mcp-daxe (@deepseek-ai/dsh-mcp-client): initial connection or tool synchronization failed` /
`SdkError: Version negotiation probe failed: fetch failed`；适配器会把这类 stderr 记为
`DSH_MCP_STARTUP` 错误事件（retryable），不会静默当成工具可用。默认重连为指数退避（500ms→30s，最多 10 次）。

### 3.2 同团队共享记忆

使用 `get_memory_status` 查看内置引擎状态。使用 `search_team_memory` 和 `save_team_memory` 进行有权限的读写。

### 3.3 切换为调度 Agent：周期同步 / 目标分析 / 增删改查 / 跨平台派单 / 回写

- 前置条件：DSH Agent 绑定真实团队后，`dsh-profile.team.canBeDispatcher=true`；未绑定时给出明确原因。
- 周期同步：`PUT /api/schedule/configs` 以该 DSH Agent、`goal='周期同步团队事项并分析目标'`、60s 频率写入，
  `GET` 回读一致，`nextRunAt` 为真实计算值。
- 事项增删改查（MCP 真实工具）：`create_issue` → `T11036-1`；`update_issue(priority=high)`；
  `set_issue_state(in_progress)`；`add_comment`；`search_issues`（参数错误时返回明确的 `-32602`，工具契约真实生效）。
- 跨平台派单：创建团队内 **外部 Worker Agent** 并签发 bridge 凭据，把 `T11036-1` 指派给它；
  `claim_issue` 返回真实 `runId` 与 `leaseUntil`，`renew_issue_lease` 返回续租后的时间；
  `report_issue_result({outcome:'succeeded', summary:'…'})` 返回成功，`list_comments` 中出现
  `authorType='agent'` 的回写评论。以 native 用户凭据调用 `claim_issue` 会被
  `FORBIDDEN: 认领与共享记忆写入仅对已授权 Agent 开放` 拒绝，权限边界符合预期。
- 周期目标分析：`POST /api/schedule/run-now` 返回
  `409 调度 Agent 未确认交付：失败 1/1`，因为没有模型凭据，交付回调无法完成。
  **未验证项**：目标分析产出的文本、周期自动执行成功路径。

## 4. 权限与失败恢复记录

| 场景 | 真实结果 |
| --- | --- |
| 无 `x-daex-token` 访问 `/api/mcp` | 401 `Missing or invalid x-daex-token`（本地验收需 `DAEX_ENABLE_LOCAL_MCP=1`） |
| 无 Bearer / 无效 Bearer | 401 `UNAUTHORIZED` |
| 用户作用域凭据调用 `claim_issue` | 403 `FORBIDDEN`，不允许冒领 Agent 任务 |
| 用户未验证邮箱登录 | 403 `EMAIL_NOT_VERIFIED`，经验证流程后才签发 JWT |
| patch 指向不可达 MCP | stderr 明确 `entry did not activate`；适配器发 `DSH_MCP_STARTUP` 可重试错误 |
| `--session-id` 指向不存在会话 | stdout `error` 事件 + 退出码 1，不静默新建会话 |
| 模型凭据缺失 | `MISSING_CREDENTIAL`，退出码 1；`final.reason.kind='error'` → run 失败 |
| MCP 工具参数错误 | MCP `-32602 Input validation error`，不伪造成功结果 |

## 5. 实现要点

- `packages/core/src/agent/dsh-cli.ts`：唯一事实来源（参数构造/解析、原生 MCP patch、平台事实、暂不支持清单）。
- `packages/adapters/src/dsh.ts`：真实 JSONL 事件、stdin prompt、`--session-id` 续接、进程 cwd、
  10 分钟默认超时 + `DAEX_DSH_TIMEOUT_MS`、MCP 启动失败诊断。
- `apps/server/src/modules/agents/dsh-profile.ts` + `/api/agents/:id/dsh-profile`：只读真实档案。
- `apps/server/src/modules/mcp-connect/config.ts`：`deepseek-harness` 生成 `dsh-patch-yaml`，不再给无效 JSON。
- `apps/server/src/modules/runs/executor.ts`：历史 `--headless/--prompt` 转换后丢弃；Windows 允许 `dsh.cmd`；
  patch/权限模式/工作目录真实下发。
- 添加 Agent 表单：可选权限模式、审批策略、MCP patch、额外可写目录、超时；团队绑定（可选）用于调度与团队记忆。

## 6. 暂不支持 / 未验证（照实展示）

- `dsh --headless --json --prompt`、`--cwd`、`--resume`、`dsh models --json`、`--output-schema` 均不存在。
- DSH 支持 Daxe 的原生记忆钩子和 MCP 记忆工具。
- 周期同步、目标分析、事项 CRUD、跨平台派单、结果回写由 Daxe 后端/MCP 提供，不是 DSH 命令。
- 本机无 `DASHSCOPE_API_KEY` / `DEEPSEEK_API_KEY`：
  模型真实调用、模型发起的 `tools/call`、目标分析文本、Daxe Memory 实连读写未验证。
- 外部 Worker 回报成功写入了 agent 评论；本次实测事项状态仍为 `in_progress`，未观察到自动流转到“待审核”，故不声称该状态流转已验证。

## 7. 返修：rebase 到 dev `77b47c4` 与联合回归（2026-12-04）

- 基线从 `f93bf1e` 更新到 `origin/dev` = `77b47c4`（含 TAN-11031 Codex、TAN-11032 WorkBuddy、
  TAN-11033 扣子、TAN-11026 团队记忆绑定、TAN-11029 跨平台派单与 MCP 兼容验证）。
- 冲突解决：AgentForm/types/agents/service/routes/mcp-connect/config/executor/core 导出与测试入口
  逐项双向合并，**同时保留** Codex TOML、WorkBuddy `mcp.json`、Coze OpenAPI/档案与 DSH patch；
  mcp-connect 把 DSH 原生 patch 合入统一的 `clientConfig()/installStepsFor()`，避免两套格式互相覆盖。
- `0042_*` 迁移清单（8 个文件，含 `0042_project_checklist_resources.sql`）未改动；
  `node apps/server/src/db/db.test.ts`：6 pass / 0 fail。
- 联合回归（原 dev 功能 + DSH）：`pnpm typecheck` PASS（7 个 tsconfig）；
  core 28、adapters DSH 8 + Codex 23 + Coze 17 + detect 8 + custom-cli 15；
  agents 16、codex-profile 3、coze-profile 8、dsh-profile 1、status 5、wizard 2；
  mcp-connect config 10、routes 8；web agents-logic 11、codex 表单 1、状态面板 2、wizard 1、项目成员 1；
  db 6 —— 全部 0 fail。
- dev 基线 `packages/adapters/test/codex.test.ts` 有两处 `ProcessSpec.args` 可选类型报错；
  返修仅用 `plain.args ?? []` 兜底（不改变断言语义），使 rebase 后 typecheck 门禁可通过。
