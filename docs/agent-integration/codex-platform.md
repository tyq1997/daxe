# Codex 平台适配核对（TAN-11031）

> 代码：`packages/core/src/agent/codex-cli.ts`（契约）、`packages/adapters/src/codex.ts`（执行）、
> `apps/server/src/modules/agents/codex-profile.ts`（档案）、`apps/server/src/modules/mcp-connect/config.ts`（MCP 配置）。
> 核对时间：2026-12-03；真实实例：`codex-cli 0.173.0`（Windows，`npm i -g @openai/codex`）。

## 1. 结论摘要

| 能力 | 结论 | 依据 |
| --- | --- | --- |
| 任务触发 | ✅ `codex exec`，prompt 走 stdin（`-`） | `codex exec --help` + 实测事件流 |
| 结构化输出 | ✅ `--json`（JSONL）、`--output-schema <FILE>`、`-o/--output-last-message <FILE>` | `codex exec --help` + `--output-schema` 实测被接受 |
| MCP 配置（CLI） | ✅ TOML `[mcp_servers.<name>]`（`url` + `bearer_token_env_var`） | `codex mcp add` 实际写出的 `config.toml` |
| MCP 管理命令 | ✅ `codex mcp list / get / add / remove` | `codex mcp --help` + `list` 实测 |
| MCP 配置（桌面 App） | ⚠️ 与 CLI 共用 `$CODEX_HOME/config.toml`；图形界面入口**未验证** | `codex app` 未安装，无 UI 证据 |
| 审批策略（exec） | ⚠️ **没有** `--ask-for-approval`，只能 `-c approval_policy=<值>` | 实测报 `unexpected argument` |
| 真实模型调用 | ❌ 本机被代理/凭据阻塞 | `codex doctor --json` → `auth.credentials: fail`；请求 `HTTP CONNECT failed with status 502` |

**直接后果（已修复）**：`CodexAdapter` 之前固定下发 `--ask-for-approval never`，
在 0.173.0 上每条 run 都会零工作退出（`error: unexpected argument`），
却因为 CLI 退出码为 2 被归成 `UNKNOWN`，看起来像「模型失败」。现在改为
`-c approval_policy=never`，并新增 `ARGS` 失败分类，便于一眼定位版本漂移。

## 2. 官方 MCP 配置：桌面与 CLI

```
$ codex mcp add daxe --url http://127.0.0.1:5181/api/mcp --bearer-token-env-var DAEX_MCP_TOKEN
Added global MCP server 'daxe'.

$ cat $CODEX_HOME/config.toml
[mcp_servers.daxe]
url = "http://127.0.0.1:5181/api/mcp"
bearer_token_env_var = "DAEX_MCP_TOKEN"

$ codex mcp get daxe
daxe
  enabled: true
  transport: streamable_http
  url: http://127.0.0.1:5181/api/mcp
  bearer_token_env_var: DAEX_MCP_TOKEN
  http_headers: -
  env_http_headers: -
  http_headers_helper: -
```

要点：

- **Codex 不读 `mcpServers` JSON**。TAN-11025 生成的通用 JSON 片段对 Codex 无效；
  现在 `GET /api/agents/:id/codex-profile` 与 `/api/mcp/connections` 的 `client` 字段
  直接给 TOML + `codex mcp add` 命令（`format: 'codex-toml'`）。
- 凭据只能是**环境变量引用**（`bearer_token_env_var`）；`codex mcp add` 没有 `--header`。
- stdio server 的写法也实测过（`command` / `args` / `[mcp_servers.x.env]`），
  本仓库 `packages/mcp-server` 可用这条路径接入。
- 桌面 App 由 `codex app` 启动，配置目录同为 `CODEX_HOME`；**图形界面的 MCP 开关没有证据**，
  文档与 UI 一律标注「未验证」，不写成已支持。

## 3. 任务触发与结构化输出

```
# 触发（prompt 经 stdin，不进命令行）
echo "<任务正文>" | codex exec --json --skip-git-repo-check -C <workdir> \
  --sandbox read-only -c approval_policy=never -
```

实测事件流（网络被代理阻断时的真实输出，可直接作为映射用例）：

```jsonl
{"type":"thread.started","thread_id":"01a23ba4-..."}
{"type":"turn.started"}
{"type":"error","message":"Reconnecting... 2/5 (stream disconnected before completion: URL error: Proxy connection failed: HTTP CONNECT failed with status 502)"}
{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Falling back from WebSockets to HTTPS transport. ..."}}
```

映射规则（`mapCodexEvent`）：

| JSONL | RunEvent |
| --- | --- |
| `thread.started` / `turn.started` | `status:running` |
| `item.completed` + `agent_message` / `reasoning` | `text` |
| `item.started/completed` + `command_execution` | `tool_call` / `tool_result` |
| `item.completed` + `file_change` | `artifact` |
| `item.completed` + `type=error` | `error`（以前会降级成 `status`，已修） |
| `turn.completed` + `usage` | `usage` |
| `turn.failed` / `error` | `error` |

失败分类新增：`ARGS`（`unexpected argument` / `unknown option`，不可重试）与
代理相关 `NETWORK` 文案（`Proxy connection failed`、`stream disconnected`、`URL error`）。
`AUTH` 增加 `no Codex credentials were found`。

结构化输出开关：`--output-schema <FILE>` 只约束**最终答复**，
事件流仍是 `--json`；`-o/--output-last-message` 可把最后一条消息落盘供后续解析。

## 4. 「添加 Agent」里的 Codex 可选配置

平台选择 `Codex` 后表单出现「Codex 可选配置」（`data-testid="codex-config"`）：

| 字段 | 落库方式 | 说明 |
| --- | --- | --- |
| 沙箱模式 | `args` → `--sandbox` | `read-only` / `workspace-write` / `danger-full-access` |
| 审批策略 | `args` → `-c approval_policy=` | 默认 `never`；**不生成** `--ask-for-approval` |
| 结构化输出 | `args` → `--output-schema` | 留空则不下发 |
| 所属团队（可选） | `agents.team_id` | 绑定后才能做团队记忆与调度 Agent |

编辑态额外显示 `/api/agents/:id/codex-profile` 返回的真实档案：
安装版本、生效参数、被忽略的历史参数、两套 MCP 选项（原生/Worker）、调度前置条件。

执行侧 `apps/server/src/modules/runs/executor.ts` 现在会**解析注册表 args**：
之前 Codex 的 args 对执行完全无效（适配器只用默认值），现在沙箱/审批/结构化输出/透传参数都会生效。

## 5. Daxe MCP 工具调用与团队 Daxe Memory

Codex 通过 MCP 使用 Daxe 能力，两条通道（`codex-profile.mcp.options`）：

| 通道 | 入口 | 凭据 | 作用域 |
| --- | --- | --- | --- |
| 原生 | `/api/mcp` | `DAEX_MCP_TOKEN`（用户作用域） | 当前用户可见的团队/事项/项目/知识库/团队记忆 |
| Worker | `/api/agent-worker/mcp` | `DAEX_AGENT_TOKEN`（Agent Worker 密钥） | 绑定团队；`claim_issue` / `renew_issue_lease` / `release_issue_lease` / `report_issue_result` + 业务工具 |

同一团队 Daxe Memory 读写的真实路径：`search_team_memory` / `save_team_memory` / `get_memory_status`，
团队由凭据确定。档案里的 `team.memoryConfigured` 表示内置引擎可用，实际访问还取决于智能体授权。

## 6. 切换为调度 Agent

`schedule_configs` 要求 `agent.team_id` 与目标团队/项目一致（`apps/server/src/modules/schedule/service.ts`）。
本机 Codex 之前没有团队字段入口，等于不能做调度 Agent。本次：

1. 表单允许 Codex 绑定团队；
2. `PATCH /api/agents/:id` 改 `teamId` 必须过目标团队 `settings.update` 授权（新增校验），团队必须存在；
3. `codex-profile.team.canBeDispatcher` 只在「有 command + 已绑定团队」时为真，并给出原因。

绑定后即可用现有（TAN-11022 / TAN-11027）能力，均为真实实现：

| 环节 | 实现 | 触发 |
| --- | --- | --- |
| 周期同步 | `ScheduleService.tick()`（租约 + 窗口去重 + 内容指纹） | `POST /api/schedule/tick` 或 `DAEX_DISPATCH_LOOP=1` |
| 目标分析 | `schedule_configs.goal` + `conditions` 传给调度 Agent 作为 run prompt 的一部分 | 同上 |
| 事项增删改查 | MCP 业务工具（`search_issues` / `get_issue` / `create_issue` / `update_issue` / `set_issue_state`） | Codex 在 run 内调用 |
| 跨平台派单 | `DispatcherService.deliverToAgent`：本机 Agent 直接起 run，桥接 Agent 只登记 queued 等 Worker 认领 | 调度 tick / 手动派单 |
| 执行结果回写 | 本机 run 走 run_events + `dispatcher` 审计；桥接走 `report_issue_result`（幂等） | run 结束 / Worker 上报 |

「Codex 自己当调度 Agent 去给别的平台派单」这条链路依赖 Codex 在 run 内调用 MCP 派单工具；
本机没有可用的 MCP 工具能直接改 `assignee`/建 run（MCP 只暴露 issue 写、评论、认领与上报），
所以跨平台派单仍由 Daxe 调度器执行，Codex 负责**判断与产出**，不做越权写。这一点按现状记录，不假装支持。

## 7. 验收命令与结果

| 命令 | 结果 |
| --- | --- |
| `codex --version` | `codex-cli 0.173.0` |
| `codex exec --help \| grep -E 'json\|output-schema\|output-last-message\|sandbox'` | 全部存在；**无** `--ask-for-approval` |
| `echo hi \| codex exec ... --ask-for-approval never -` | `error: unexpected argument '--ask-for-approval' found` |
| `echo hi \| codex exec ... -c approval_policy=never -` | 被接受，输出 `thread.started` / `turn.started` |
| `echo hi \| codex exec ... --output-schema ./schema.json -` | 被接受（网络阶段才失败） |
| `codex mcp add daxe --url ... --bearer-token-env-var ...` + `cat config.toml` | 见 §2 的 TOML |
| `codex mcp add daxelocal --env ... -- node ...` | `command`/`args`/`[mcp_servers.daxelocal.env]` |
| `codex doctor --json` | `overallStatus=fail`；`auth.credentials=fail`（`no Codex credentials were found`）；`config.load` 显示 `mcp servers: 2` |
| `node packages/core/src/agent/codex-cli.test.ts` | 9/9 |
| `node packages/adapters/test/codex.test.ts` | 23/23 |
| `node apps/server/src/modules/mcp-connect/config.test.ts` | 7/7 |
| `node apps/server/src/modules/agents/codex-profile.test.ts` | 3/3 |

## 8. 未验证 / 阻塞

1. **真实模型调用未跑通**：本机出网被代理拦截（`HTTP CONNECT failed with status 502`），
   且 `codex doctor` 报无凭据。因此「一次完整 turn 的文本产出、`--output-schema` 的最终答复形状」
   只有参数层面的证据，没有内容层面的证据。
2. **桌面 App 的 MCP 图形入口未验证**：本机未安装 `codex app`，只有 CLI 侧 TOML 证据。
3. **Codex 作为调度 Agent 的端到端未跑**：需要已登录的 Codex 才能产出判断，
   当前只能验证配置、授权、档案与投递入口。
4. **`-c approval_policy` 的实际行为**：参数被 CLI 接受，但「是否真的不再弹审批」需要一次成功 turn 才能确认。
5. **resume**：`codex exec resume <SESSION_ID>` 存在，但 Daxe 的 supervisor 不转发 `adapter.resume`，
   所以仍按 `resumable:false` 处理，不做假的续跑。

---

## 9. TAN-11057：App Server 原生线程

> 本轮仅新增独立模块，**不替换 `codex exec` 兼容入口**。默认登录 profile 指本机
> `codex` CLI 自身的登录态；Daxe 不调用 `codex login`、不写入 `CODEX_HOME` 配置。

### 9.1 版本与 schema 证据（真实）

| 命令 | 结果 |
| --- | --- |
| `node C:/tmp/tan-11057-codex-cli/node_modules/@openai/codex/bin/codex.js --version` | `codex-cli 0.174.0` |
| `CODEX_HOME=<专用目录> codex app-server generate-json-schema --out <专用目录>` | 成功生成 JSON Schema（含聚合包），路径在 `C:/tmp/tan-11057-schema` |
| `codex app-server`（默认 stdio） | JSON-RPC 2.0 语义，线上每行一条 JSON，省略 `jsonrpc` 字段 |

隔离 CLI 装在 `C:/tmp/tan-11057-codex-cli`，`CODEX_HOME` 指向 `C:/tmp/tan-11057-codex-home`，
没有触碰默认登录配置；本机 PATH 原本没有 `codex`，因此这不是「默认 profile 已登录」的证据。

### 9.2 0.174.0 schema 与文档示例的差异（重要）

| 项 | 0.174.0 生成 schema 的实际值 | 备注 |
| --- | --- | --- |
| `thread/start.sandbox` | `read-only` / `workspace-write` / `danger-full-access` | 官方文档示例的 `workspaceWrite` 不适用于本版本；已按 schema 下发 kebab-case |
| `thread/start.approvalPolicy` | `untrusted` / `on-request` / `never` | 没有 `on-failure`；exec 的历史值降级为 `on-request` |
| `thread/resume` | 必填 `threadId`，可选 `excludeTurns` | 跨进程重开持久会话 |
| `turn/start` | 必填 `threadId`、`input`；`input[]` 用 `{type:'text', text}` | prompt 仍在 JSON-RPC 参数里，不经 shell |
| `turn/interrupt` | 必填 `threadId`、`turnId` | 成功返回 `{}`，终态 `turn.status='interrupted'` |
| `turn.status` | `completed` / `interrupted` / `failed` / `inProgress` | `turn/completed` 通知必带 `threadId`、`turn` |
| `item` 通知 | `item/started`、`item/completed`（`item`、`threadId`、`turnId`）；增量如 `item/agentMessage/delta`（`delta`、`itemId`） | 工具输出字段 `commandExecution.command/aggregatedOutput/exitCode` |
| 命令/文件审批回复 | `decision`: `accept` / `acceptForSession` / `decline` / `cancel` | 缺省 fail-closed 用 `decline`；不是 `reject` |
| 权限审批回复 | `{scope:'turn', permissions:{...}}`，`permissions` 必填 | 拒绝＝不授予权限 |

### 9.3 Daxe 接线

- `packages/adapters/src/codex-app-server.ts`：独立 `CodexAppServerAdapter` 与 JSON-RPC 通道；
  请求按 `id` 关联，通知按 item/turn/thread id 去重。审批授权以 JSON-RPC wire `requestId`
  为主体，可再绑定 `runId/threadId/approvalId/method/commandIncludes`；消费一次即失效。
  `itemId` 只表示工具条目，不当作 `approvalId`；同一条目上新的 wire 请求默认拒绝，
  同一请求重复送达按协议幂等返回首次决定。
- `apps/server/src/modules/runs/executor.ts`：`adapterConfig.codex.transport === 'app-server'` 时启用；
  默认登录 profile 允许 `command` 为空（二进制缺省 `codex`），未开启时 exec 行为完全不变。
- `CodexAppServerSessionStore`：在 Daxe 数据目录保存 `threadId ↔ deviceId/teamId/accountRef/cwd/sessionKey/runId`；
  续接前逐项复核，跨团队、跨目录或 runId 复用直接 `SESSION_MISMATCH`（API 语义 `rebind-required`）。
- 事件经现有 `RunService.emit()` 写回 C01 连接记录；thread id 作为 `upstreamSessionId` 落库。
- 运行器与适配器均按 `threadId + turnId` 收集整轮 `item/agentMessage/delta|completed` 并去重，
  reasoning/工具输出不参与回读；无 turnId 的迟到终态不能结束当前轮。
- `CodexAppServerSessionStore` 的 `runs.json` 对损坏/不可读显式抛错；绑定写入在锁内重读后原子替换，
  并发进程不丢绑定，同轮同 runId 续接幂等。
- `scripts/acceptance-tan-11057-codex-app-server.mjs`：可在已登录本机回放的独立运行器，
  只写专用测试目录；审批路径要求模型逐字执行 `<DAEX_TEST_DIR>/approval-action.mjs`
  （read-only 沙箱 + `on-request` 使其可触发，默认拒绝时不落盘）。放行条件为命令字符串精确相等、
  实际 `cwd` 精确等于测试目录、threadId/turnId 绑定本轮；其他动作默认拒绝。
  逐项记录实际决定并核对 accept 次数与落盘结果；非审批请求以 JSON-RPC error 拒绝。
  `--gate-selftest` 可在无 CLI 环境回放门控正负用例。缺登录时如实记录 fail/skip，不伪造通过。

### 9.4 仍未验证

主审先在 Windows 默认登录 `codex-cli 0.172.0` 跑出 4 pass / 2 fail / 1 skip，
修复回读与审批策略后再次回放得到 **6 pass / 1 skip / 0 fail**：创建线程、标记回读、
跨进程续接、真实审批触发、拒绝后不落盘、`turn/interrupt=interrupted` 均通过。
R0123/R0259 仅收紧审批授权绑定（以 wire requestId 为主体）与运行器精确动作门控，
续接/取消路径未改；仍需主审在同一环境回放新版运行器，确认审批决策记录并附 `evidence.json`。
隔离 CLI 的协议/schema 核对不等于真实模型运行。网关 profile 与 Responses 组合验收归 TAN-11080。

### 9.5 TAN-11102：Daxe Responses 网关专用 profile

`GET /api/agents/:id/codex-profile` 的 `appServer.gatewayProfile` 提供独立的 TOML、
环境变量名及可用工具类型。将 `toml` 保存到专用 `CODEX_HOME/config.toml`，在启动进程中设置
`DAEX_GATEWAY_TOKEN`（Daxe `x-daex-token`）与 `DAEX_GATEWAY_BEARER`（专用 provider 的环境变量引用）。
如 Agent 已配置 `modelRef`，模板会带上该模型。App Server 仍可用 `codex app-server` 启动，沙箱和审批由既有启动与线程配置决定。

该 profile 使用 HTTP Responses 转译，保留独立 `function`，通过 `web_search = "disabled"` 关闭内置搜索，
通过 `features.multi_agent = false` 和 `features.multi_agent_v2 = false` 关闭内置多智能体工具。
显式的 `namespace`、`web_search`、`tool_search`、`custom` 等工具返回 HTTP 400。默认 CLI 登录继续使用原来的 `CODEX_HOME`。
实测工具清单和重放命令见 [TAN-11102 验收](../acceptance/TAN-11102-codex-gateway-tools.md)。
