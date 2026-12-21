# OpenClaud / OpenClaw 平台适配核对（TAN-11037）

## 1. 命名与发行版

- issue 指定的产品名是 **OpenClaud**；Daxe 平台 ID、表单展示名与 API 参数保留 `openclaud` / `OpenClaud`。
- 可核对到的官方发行版是 **OpenClaw**：官方入口 `https://openclaw.ai`，文档 `https://docs.openclaw.ai`，npm 包 `openclaw`。
- npm registry 元数据（2026-12-03 查询）：`openclaw@2026.12.1`，`engines.node = >=24.16.0 <25 || >=26.1.0`。
- 本机隔离验证目录 `C:\work\openclaw-verify` 用便携 Node 26.14.0 执行 `openclaw --version`，输出：`OpenClaw 2026.12.1 (6a27c35)`。
- 真实 CLI 帮助核对（`openclaw mcp --help`）：`add`、`configure`、`doctor`、`list`、`login`、`logout`、`probe`、`reload`、`serve`、`set`、`show`、`status`、`tools`、`unset` 均存在；`mcp set --help` 显示 `set <name> <value>` 接受 JSON 对象；`mcp doctor --help` 显示 `--probe`；`mcp status --help` 显示 `-v/--verbose`；`openclaw cron --help` 显示 add/list/get/edit/enable/disable/run/runs/rm/status。命令存在不等于已连通，工具发现仍需 `doctor --probe` 实证。
- 未发现名为“OpenClaud”的独立官方发行版；不得把 OpenClaw 的能力写成 OpenClaud 官方产品已验收。

## 2. 原生能力与 Daxe 的接法

OpenClaw 官方文档 `https://docs.openclaw.ai/zh-CN/cli/mcp` 明确区分两条路径：

| 路径 | OpenClaw 角色 | 与 Daxe 的关系 |
| --- | --- | --- |
| `openclaw mcp serve` | MCP 服务端（stdio） | 只暴露 Gateway 会话与消息类工具（`conversations_list`、`messages_read`、`messages_send` 等），**不是** Daxe 事项 CRUD / 调度 RPC |
| `openclaw mcp add/set/configure/status/doctor/probe/...` | MCP 客户端注册表 | 可保存 Daxe 的 Streamable HTTP MCP 端点，供 OpenClaw 运行时发现工具 |

Daxe 采用第二条路径，生成 `openclaw mcp set <name> '{...}'`，配置体为：

```json
{"url":"https://<daxe-host>/api/agent-worker/mcp","transport":"streamable-http","headers":{"Authorization":"Bearer ${DAEX_AGENT_TOKEN}"}}
```

- 原生 MCP（用户作用域）入口为 `/api/mcp`，凭据为签发接口一次性返回的 `daxe_mcp_` 密钥；团队隔离较弱。
- Worker 桥入口为 `/api/agent-worker/mcp`，Bearer 使用绑定 Agent 的 `daxe_agent_` Worker 密钥，权限按该 Agent 的 `teamId` 隔离。
- `openclaw mcp doctor <name> --probe` 才会连接服务器并列出工具；`openclaw mcp status --verbose` 只做静态检查。官方说明：`doctor` 对敏感标头中的字面值发出告警，建议把值移出已提交配置。
- 本机在**未配置**任何 MCP 服务器时执行 `openclaw mcp probe daxe --json`，返回 `ok: false`，错误为 `No MCP server named "daxe" in C:\Users\Administrator\.openclaw\openclaw.json`。这说明 CLI 的失败诊断可用，也说明当前机器上尚无 Daxe 注册项，不能据此宣称工具发现成功。
- **未验证**：OpenClaw 是否把 `headers.Authorization` 中的 `${ENV_VAR}` 展开为环境变量。Daxe 不写入明文密钥；若 `doctor --probe` 失败，保留该阻塞，不把 Bearer 值直接写进 `~/.openclaw/openclaw.json`。
- OpenClaw `cron` 是 Gateway 内置调度器（官方 `https://docs.openclaw.ai/zh-CN/cron`），依赖 Gateway 进程运行。Daxe 不自动唤醒该网关；Daxe 侧周期同步使用 `schedule_configs` + 调度循环/手动扫描。

## 3. 添加 Agent 时的可选配置

平台为 `openclaud` 时才显示并落库（数据库列 `platform_config`，默认 `{}`）：

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `mcpServerName` | `^[A-Za-z0-9._-]{1,64}$`，拒绝 `__proto__` | 写入 OpenClaw `mcp.servers.<name>`，默认 `daxe` |
| `mcpMode` | `bridge`（默认） / `native` | 选择 Worker 桥或用户作用域原生 MCP |

服务端对非 `openclaud` 平台传入 `platformConfig` 直接拒绝；配置只含非敏感偏好，不含令牌。编辑页提供 `/api/agents/:id/openclaw-profile` 与 `/api/agents/:id/openclaw-profile/verify`：前者读取真实能力状态和调度配置条数，后者用固定参数调用本机 `openclaw --version` 与 `openclaw mcp doctor <name> --probe`，不执行用户拼接的命令。Windows 上调用 `openclaw.cmd`；部署时可用服务端环境变量 `DAEX_OPENCLAW_BIN` 指定 CLI 可执行文件（该值不来自用户输入）。

## 4. 真实能力映射（Daxe 侧）

| 验收项 | Daxe 真实实现 | 状态 |
| --- | --- | --- |
| Daxe MCP 工具调用 | `claim_issue`、`renew_issue_lease`、`report_issue_result`、`search_team_memory`、`save_team_memory`（`/api/agent-worker/mcp`） | 已接入；实连工具发现未验证 |
| 同一团队 Daxe Memory 读写 | `search_team_memory` / `save_team_memory`，按 Agent `teamId` 映射到 Daxe Memory workspace | 已接入，需要团队授权 |
| 周期同步 / 目标分析 | `schedule_configs.goal/conditions` 进入调度 run 的 prompt；`DAEX_DISPATCH_LOOP=1` 或手动扫描触发 | 已接入；未绑定调度配置时为 `partial` |
| 事项增删改查 | Daxe 业务 MCP 工具 `search_issues`、`get_issue`、`create_issue`、`update_issue`、`set_issue_state`，在 run 内调用并按团队授权 | 已接入；OpenClaw 原生 `mcp serve` 无此 RPC |
| 跨平台派单 | `DispatcherService`：本机 Agent 直接起 run；外部 Agent 领取 `queued` 任务 | 已接入；需真实外部 Agent 在线验收 |
| 执行结果回写 | `report_issue_result` 幂等回写；本机 run 写 `run_events` + 审计 | 已接入；需真实 run 验收 |

### 暂不支持 / 未验证（平台档案会原样展示）

- 没有 OpenClaud/OpenClaw 本机执行适配器，不能作为本机 CLI Agent 直接起 run。
- OpenAI/Linear 风格的事项 CRUD 不是 OpenClaw MCP 桥的原生 RPC；只能经 Daxe 工具完成。
- Daxe 不会主动唤醒 OpenClaw Gateway；周期触发依赖 Daxe 调度循环或 OpenClaw cron 主动拉取。
- Bearer 环境变量展开、真实模型轮次、跨端派单闭环未取得实连证据。

## 5. 权限与失败恢复

1. 在 Daxe 添加平台为 OpenClaud 的外部 Agent，绑定真实团队，签发独立 Worker 密钥；密钥仅一次性展示，不在配置中保存明文。
2. 在 OpenClaw 所在机器安装官方 CLI（Node 版本见第 1 节），执行档案给出的 `openclaw mcp set` 命令。
3. 用 `openclaw mcp doctor <name> --probe` 验证工具发现；失败时先看 `openclaw mcp status --verbose`，确认传输、标头、启用状态与工具过滤。
4. 把自动处理模式从 `off` 切到 `assigned` / `labeled` / `all`，并创建绑定该 Agent 的调度配置；否则档案中的周期同步与目标分析保持 `partial`。
5. 外部 Agent 领取任务后按 `leaseUntil` 续租；失败或租约过期走 Daxe 现有退避，超限标记 `needs-human`。
6. 凭据泄露时轮换或撤销 Agent 密钥，并更新 OpenClaw 注册表里的 Bearer 环境变量；不要复用用户作用域 `daxe_mcp_` 密钥做团队 Worker 调用。

## 6. 验收证据边界

本分支完成的是“平台事实核对 + 真实后端能力映射 + 原生配置命令生成 + 固定参数 CLI 验证入口”。三项能力的**真实平台实例实连验收仍缺少**：Daxe 服务公网 HTTPS 地址、已签发 Worker 密钥、已登录并可运行模型轮次的 OpenClaw 实例。上述缺项在平台档案与 Linear 证据评论中保留为阻塞，不用模拟数据替代。

## 7. TAN-11065（C10）对命名与 Gateway 的补充

- 平台规范标识改为 `openclaw`（官方发行名）；历史 `openclaud` 仍作为兼容标识接受，并在授权 Gateway 会话时迁移 Agent/连接的 `platform_id` 与旧配置键（`mcp_server_name`、`mcp_mode` → `mcpServerName`、`mcpMode`）。迁移只复制非敏感偏好，令牌/URL/header 等字段一律丢弃。
- Gateway 会话由「vault 凭据引用 + 设备 ID + 会话名 + 用户 + 团队」哈希成 `scopeKey`（`openclaw_gateway_sessions.scope_key` 唯一索引）。同一把 key 换设备不会复用会话；事件只有携带匹配归属字段才会被消费，重复 `seq`/事件 ID 不重复回写。
- 会话握手/请求/事件按官方文档形状实现，默认 WebSocket transport 只读环境变量 `DAEX_OPENCLAW_GATEWAY_URL`（缺省 `ws://127.0.0.1:18789`）并从 vault 引用取令牌；**真实 Gateway 连通未验证**，必须由运行实例上的 `openclaw gateway status --require-rpc` 实证。
- 工具 scope 直接复用 E02 的 `read`/`write`/`issue:*` 能力模型，未知工具与未知 scope 一律拒绝；Daxe Memory 读写分别对应 `search_team_memory`/`save_team_memory`。
- 撤销只使本会话失效（本地 transport 关闭 + 连接置 `canceled`）；MCP 凭据的全局撤销/轮换仍走既有 `/api/mcp` 管理接口，不在此处越权代做。
