# WorkBuddy 平台适配核对（TAN-11032）

> 代码：`packages/core/src/agent/platforms.ts`（平台契约）、`packages/adapters/src/workbuddy.ts`（手动桥接预置）、
> `apps/server/src/modules/agents/{schemas,service,routes}.ts`（添加 Agent 的可选配置）、
> `apps/server/src/modules/mcp-connect/config.ts`（客户端配置块）。
> 核对时间：2026-12-03；真实实例：WorkBuddy 桌面端 **5.11.3.0**（`C:\Program Files\WorkBuddy\WorkBuddy.exe`，进程在运行）。

## 1. 结论摘要

| 能力 | 结论 | 依据 |
| --- | --- | --- |
| 本机任务触发 | ❌ 官方无公开 CLI，`Get-Command workbuddy` → `NOT_FOUND` | 真实实例探测；旧预设里的 `workbuddy run --json` 是编造命令，已删除 |
| MCP 工具调用 | ⚠️ 平台支持 `~/.workbuddy/mcp.json` 自定义连接器；Daxe 已给出两条真实入口 | 本地产品配置目录 + 文档；本机无 mcp.json，客户端重载/工具发现未验证 |
| 同一团队记忆读写 | MCP 工具包括 `get_memory_status`、`search_team_memory` 和 `save_team_memory` |
| 周期同步 / 目标分析 | ✅ Daxe 侧 `ScheduleService.tick()` 真实实现；触发需 WorkBuddy 侧自动化定时调用 | 服务端实现；自动化在桌面端尚未配置 |
| 事项增删改查 / 派单 / 结果回写 | ✅ MCP 业务工具与 `DispatcherService` 真实实现 | 服务端实现；本轮无 Daxe 服务进程，端到端未跑 |
| 本机执行（可选） | ⚠️ 只能由用户自备 CLI shim；留空即只走 MCP | 表单与 payload 不再下发空命令 |

**直接后果（已修复）**：WorkBuddy 曾被登记为 `localCli: true`、`command: 'workbuddy'`、`detectArgs: ['--version']`，
服务端据此要求「本地 CLI 必须提供 command」，添加 Agent 时被迫填写不存在的命令。现在改为
`connection: 'bridge'` / `requiresTeam: true` / `command: null` / `localCli: false`，能力状态全部按未验证处理。

## 2. 真实实例证据

```
ProductVersion=5.11.3.0  FileVersion=5.11.3
CLI: NOT_FOUND                       # Get-Command workbuddy
mcp.json: NOT_FOUND                  # %USERPROFILE%\.workbuddy\mcp.json 尚不存在
PROCESS: C:\Program Files\WorkBuddy\WorkBuddy.exe
curl http://127.0.0.1:5181/health -> NO_LOCAL_SERVER   # 本机没有 Daxe 服务可连
```

所以「WorkBuddy 能调用 Daxe MCP」目前只有**配置层**证据，没有工具发现/调用层证据；
本任务不把配置文件写出来冒充验收通过，也不把不存在的 CLI 写进预设。

TAN-11059 补充：`Get-Command codebuddy` 同样为 `NOT_FOUND`。官方 CLI HTTP Beta 属于独立的
WorkBuddy Code CLI（`codebuddy --serve`），并非桌面端 5.11.3 的内置能力；本轮仅交付可注入的
CLI/HTTP adapter 契约、错误分类与 mock 测试，真实网关连通需先安装 CLI 并完成授权，见
`docs/acceptance/TAN-11059-workbuddy.md`。

## 3. Daxe MCP 工具调用与权限

`GET /api/mcp/connections` 的 `connection.client` 对 WorkBuddy 额外返回：

```json
{
  "format": "workbuddy-mcp-json",
  "configPath": "%USERPROFILE%\\.workbuddy\\mcp.json",
  "json": {
    "mcpServers": {
      "daxe": {
        "type": "http",
        "url": "http://127.0.0.1:5181/api/mcp",
        "headers": { "Authorization": "Bearer ${DAEX_MCP_TOKEN}" }
      },
      "daxe-worker": {
        "type": "http",
        "url": "http://127.0.0.1:5181/api/agent-worker/mcp",
        "headers": { "Authorization": "Bearer ${DAEX_AGENT_TOKEN}" }
      }
    }
  }
}
```

| 条目 | 凭据 | 作用域 |
| --- | --- | --- |
| `daxe` | 用户作用域 `DAEX_MCP_TOKEN` | 当前用户可见的事项/项目/知识库/团队记忆 |
| `daxe-worker` | Agent Worker 密钥 `DAEX_AGENT_TOKEN` | 绑定团队；`claim_issue` / `renew_issue_lease` / `release_issue_lease` / `report_issue_result` + 业务工具 |

权限要点：

- 写入 `mcp.json` 后必须在客户端「连接器」里**信任并重载**才生效；只写文件不算接入成功。
- 调度 Agent 必须用 Worker 通道，密钥按 Agent 绑定团队隔离；用户作用域 token 不能领取团队任务。
- 远程绑定必须 HTTPS；本机绑定只允许回环地址。
- 令牌只由签发接口一次性返回，配置里只留环境变量引用，不进仓库。

## 4. 添加 Agent 时的可选配置

平台选择 `WorkBuddy` 后表单出现 `data-testid="workbuddy-config"` 说明块：

| 项 | 落库方式 | 行为 |
| --- | --- | --- |
| 所属团队（必填） | `agents.team_id` | 绑定团队后才能用 Worker MCP / 团队记忆；`PATCH` 改绑必须过目标团队 `settings.update` 且团队存在 |
| 本机 shim 命令（可选） | `command` / `args` | 留空则 payload 完全不带 `command`，服务端不会启动本机 run；填了才走 `CustomCliAdapter` |
| 能力状态 | 服务端实测 | 未连 MCP 时为 `unverified`，不显示「已支持」 |

## 5. 切换为调度 Agent

绑定团队后，服务端已有的真实链路可直接复用：

| 环节 | 实现 | 触发 |
| --- | --- | --- |
| 周期同步 | `ScheduleService.tick()`（租约 + 窗口去重 + 内容指纹） | WorkBuddy 侧自动化定时调用 `POST /api/schedule/tick` |
| 目标分析 | `schedule_configs.goal` + `conditions` 进入 run prompt | 同上 |
| 事项增删改查 | MCP 业务工具 `search_issues` / `get_issue` / `create_issue` / `update_issue` / `set_issue_state` | WorkBuddy run 内调用 |
| 跨平台派单 | `DispatcherService.deliverToAgent`：本机 Agent 直接 run，桥接 Agent 只登记 queued 等 Worker 认领 | 调度 tick / 手动派单 |
| 执行结果回写 | 本机 run 走 run_events + dispatcher 审计；桥接走 `report_issue_result`（幂等） | run 结束 / Worker 上报 |

Daxe 不会主动唤醒桌面客户端：周期同步必须由 WorkBuddy 侧自动化定时触发。
跨平台派单由 Daxe 调度器执行，WorkBuddy 通过 MCP 做判断与产出，不直接改 `assignee` 越权写。

## 6. 失败恢复

- 客户端断线/未重载：配置块保留 `notes` 原样提示，不包装成「已支持」。
- 任务过期：租约超时后 `renew_issue_lease` 失败，需重新 `claim_issue`；`release_issue_lease` 主动释放。
- 结果重复上报：`report_issue_result` 幂等，重复调用不产生第二条结果。
- 服务未启动：连接自检失败并给出地址/凭据提示；本机 `curl /health` 当前即失败（见 §2）。

## 7. 验收命令与结果

| 命令 | 结果 |
| --- | --- |
| `(Get-Item 'C:\Program Files\WorkBuddy\WorkBuddy.exe').VersionInfo` | `ProductVersion=5.11.3.0`，`FileVersion=5.11.3` |
| `Get-Command workbuddy` | `NOT_FOUND`（无公开 CLI） |
| `Test-Path "$env:USERPROFILE\.workbuddy\mcp.json"` | `False`（客户端配置尚未写入） |
| `curl http://127.0.0.1:5181/health` | `NO_LOCAL_SERVER` |
| `node apps/server/src/modules/mcp-connect/config.test.ts` | 6/6 |
| `node apps/server/src/modules/agents/agents.test.ts` | 16/16 |
| `node apps/server/src/modules/agents/wizard.test.ts` | 2/2 |
| `node apps/web/test/agents-logic.test.ts` | 10/10 |
| `node apps/web/test/agent-wizard-dom.test.ts` | 1/1 |
| `node packages/adapters/test/custom-cli.test.ts` | 15/15 |
| `pnpm -r run build` | 全部 workspace 构建通过 |
| `node scripts/typecheck.mjs` | `typecheck PASS`（库 + 适配器测试 + server + web） |

## 8. 未验证 / 阻塞

1. **MCP 工具发现未验证**：本机 `mcp.json` 不存在且未点信任/重载；`${ENV}` 插值是否被 5.11.3 展开也未验证。
2. **端到端调用未跑**：本机 Daxe 服务未运行（`/health` 失败），无法真实执行 `get_workspace_info` / `claim_issue`。
3. 通过记忆授权后，使用同一团队的第二个会话确认内容可检索。
4. **自动化未配置**：WorkBuddy 侧定时任务尚未创建，周期同步只验证了服务端 tick 实现与配置说明。
5. **桌面 UI 未逐一点击**：连接器信任弹窗、Worker 条目绑定团队后的权限表现，留待有真实 Daxe 实例时复核。
6. **一键 verify 的 lint 阶段失败**：基线本身有 45 条 eslint 错误（未使用的变量、缺失的 `react-hooks` 规则等，分布在 cycles / issues / local-mcp / projects / LinearPages 等既有文件），与本次改动无关；类型检查、构建与上述定向测试均通过。全量测试循环在共享云电脑上受其它会话资源竞争影响，未完成全部 137 个文件，已用定向测试覆盖本次改动。
