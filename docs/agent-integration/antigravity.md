# 反重力（Google Antigravity）接入说明 · TAN-11035

## 2026-12-09 本机复验

Windows 官方 CLI 1.5.27 已通过发布清单 SHA-512 核验。桌面登录后，在新建测试会话中以 stream-json 完成两轮，第二个进程通过 `--conversation` 复用同一 ID。新版 init 事件在顶层返回 conversation_id。目标进程取消和模型列表也已在本机验证。

原生 HTTP 注册时，将已签发的令牌传给 agy。PowerShell 在双引号中使用 `$env:DAEX_MCP_TOKEN`。把字面量 `${DAEX_MCP_TOKEN}` 写到 JSON 时，1.5.27 握手返回 401。客户端把实际认证头存放在本机用户配置中。服务端仍按签发权限决定可见工具。

## 1.5.23 历史验收

- **产品版本**：Antigravity CLI `1.5.23`，可执行文件 `agy`。二进制从官方发布清单下载并按官方 SHA-512 校验通过。
- **运行入口**：本机 `agy` 进程；headless 用 `--input-format stream-json --output-format stream-json`，任务正文经 stdin 的 `{"event":"user","message":{"content":...}}` 下发，不进 argv。
- **MCP 方案**：**原生 Streamable HTTP**，不是兼容桥。配置文件为 `~/.gemini/config/mcp_config.json`（或工作区 `.agents/mcp_config.json`），远程服务器用 `serverUrl` + `headers`（**不是**通用 `type: 'http'`）。
- **端到端验收状态**：⛔ **阻塞在本机 Google OAuth 未登录**。官方 headless 实测返回 `status: ERROR`、`error: authentication failed or timed out`。因此 MCP 工具实际调用、同团队 Daxe Memory 读写、作为调度 Agent 的完整闭环**未在本机跑通**，只交付了配置/契约/适配层与失败恢复的可验证部分。

## 1. 版本与二进制证据

```text
GET https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json
→ version  = 1.5.23
→ url      = https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.23-4790387785728000/windows-x64/cli_windows_x64.exe
→ sha512   = 8c87ca1fa199422588b0de45d246f959e37afc070093c3e31a0961b74ab687039d605f182ac1cbd8b1af14413f0546074b96319d58e8900246c324d060199cdd

Get-FileHash agy.exe -Algorithm SHA512 → 上面同一个值（match=True）
& agy.exe --version → 1.5.23（exit=0）
```

安装器落盘位置：`%LOCALAPPDATA%\agy\bin\agy.exe`。

## 2. 真实 CLI 能力（`agy --help`、`agy mcp add --help` 实测）

支持：`--print/-p`、`--input-format text|stream-json`、`--output-format text|json|stream-json`、`--mode accept-edits|auto|plan`、`--sandbox`、`--dangerously-skip-permissions`、`--print-timeout`、`--add-dir`、`--json-schema`、`--conversation/-c`、`--effort`、`--disable-slash-commands`；子命令 `acp / mcp / models / usage / conversations / ...`。

`agy mcp` 子命令：`add | remove | list | enable | disable`。`mcp add` 真实用法：

```text
agy mcp add [flags] <name> <commandOrUrl> [args...]
  --header "Key: Value"（可重复）  --env KEY=value（可重复）  --type stdio|http
```

`--mode default` 不在帮助的显式取值里：本适配器把「默认」实现为**不下发 `--mode`**，不编造一个 CLI 不接受的字面值。

## 3. Daxe MCP 工具调用（配置已实测，调用被登录阻塞）

在隔离的临时 `USERPROFILE` 下实测（未改用户现有配置）：

```text
agy mcp add --header 'Authorization: Bearer ${DAEX_MCP_TOKEN}' daxe http://127.0.0.1:19999/mcp
→ Added MCP server "daxe" (http)，exit=0

agy mcp list
→ NAME  TYPE  STATUS  COMMAND/URL
→ daxe  http  enabled http://127.0.0.1:19999/mcp，exit=0
```

落盘文件 `~/.gemini/config/mcp_config.json` 的真实内容：

```json
{
  "mcpServers": {
    "daxe": {
      "disabled": false,
      "headers": { "Authorization": "Bearer ${DAEX_MCP_TOKEN}" },
      "serverUrl": "http://127.0.0.1:19999/mcp"
    }
  }
}
```

项目生成的配置与之一致（`serverUrl` + `headers`，令牌只放 `${ENV}` 引用）：

- `GET /api/mcp/connect-config?platformId=anti-gravity`：返回 `client.format = antigravity-json`、`client.content`、`client.command`（实测过的 `agy mcp add ...`），以及 user/bridge 两套端点。
- `GET /api/agents/:id/antigravity-profile`：返回两种 MCP 入口、工具白名单、团队/Daxe Memory/Worker 密钥状态。
- 工具白名单只列 Daxe 真实存在的工具：`claim_issue`、`renew_issue_lease`、`report_issue_result`、`search_team_memory`、`save_team_memory`、`search_issues`、`get_issue`、`create_issue`、`update_issue`、`set_issue_state`。

⛔ 未验证：CLI 完成 Google 登录后，这些工具是否真的被 `init.tools` 发现并可调。原因是 headless 认证失败（见第 6 节）。

## 4. 同团队 Daxe Memory 读写 / 调度 Agent 能力

这些能力**不由 Antigravity 平台提供**，全部由 Daxe 侧实现；平台档案页明确标注归属，不声称平台原生支持：

| 能力 | 归属 | 状态 | 说明 |
| --- | --- | --- | --- |
| 同团队 Daxe Memory 读写 | Daxe（`search_team_memory`/`save_team_memory`） | 配置就绪、端到端未验证 | 需 Agent 绑定团队且 Daxe Memory 已配置；档案页返回真实 `memoryConfigured` |
| 周期同步 | Daxe（`DAEX_DISPATCH_LOOP` / 手动立即扫描） | `daxe-side` | Antigravity 没有计划任务，不保存计划 |
| 目标分析 | Daxe（事项正文 + 团队记忆拼 prompt） | `daxe-side` | 平台没有独立目标模型 |
| 事项增删改查 | Daxe MCP 工具 | `ready`（工具/配置层） | 运行时调用待登录验证 |
| 跨平台派单 | Daxe 路由与派单决策 | `daxe-side` | Antigravity 只是被派单的一端 |
| 执行结果回写 | Daxe MCP `report_issue_result` | `ready`（工具/配置层） | 平台不推送回调事件 |

反重力 Agent 可绑定团队（与普通 local-cli 不同），否则不能作为调度 Agent；档案页会给出 `dispatcherReason`。

## 5. 权限与失败恢复

- 权限模式：`accept-edits`（自动接受工作区编辑）、`auto`（沙箱内自动批准，企业账号不可用）、`plan`（只出计划）、默认（工具调用需人工批准，headless 下会被软拒绝）。
- 关键陷阱：**退出码 0 也可能失败**。权威状态是 `result.status`（`SUCCESS/ERROR/CANCELED/...`），适配器对非 SUCCESS 发 `error` 事件；只有整轮没有任何 text 事件时才用 `result.response` 补一条文本，避免重复。
- 会话续接：`--conversation <id>`；适配器按 runId 缓存 init 事件里的 `conversation_id`，`resume()` 新起进程。`AgentSupervisor` 目前不转发 resume（见 `README.md`）。
- 失败分类：`AUTH / QUOTA / NETWORK / SANDBOX / MODEL / ARGS / CANCELED / UNKNOWN`，分别给出是否可重试；本机实测的认证失败归为 `AUTH` 且不可重试。
- 超时：`--print-timeout <秒>s`（默认 0 = 不限）；MCP 工具默认 180s、连接 300s，可由 `timeoutSeconds` 覆盖。

## 6. 失败恢复证据（阻塞项）

```text
命令：
printf '%s\n' '{"event":"user","message":{"content":"Reply with OK only"}}' \
  | agy --input-format stream-json --output-format stream-json \
        --mode accept-edits --print-timeout 15s

stdout：
{"event":"result","result":{"conversation_id":"","status":"ERROR",
 "response":"","error":"authentication failed or timed out",
 "duration_seconds":0,"num_turns":0,"usage":{...},"finished_reason":"error"}}

stderr：
Authentication required. Please visit the URL to log in: https://accounts.google.com/o/oauth2/auth?...
Waiting for authentication (timeout 60s)...
Or, paste the authorization code here and press Enter:
Error: authentication timed out.
error: authentication failed or timed out

exit=1
```

结论：**未登录 Google 账号，无法完成三项端到端能力验收**。恢复方式：在有账号授权的环境执行 `agy` 登录（按屏幕提示完成 OAuth），再重跑上面命令确认 `status: SUCCESS` 与 `init.tools` 里的 Daxe 工具，然后在 Daxe 里给该 Agent 绑定团队、签发 Worker 密钥并执行一次完整派单。此处不以伪造的 MCP 响应代替真实验收。

## 7. 变更与验证入口

- 契约：`packages/core/src/agent/antigravity-cli.ts`
- 适配器：`packages/adapters/src/antigravity.ts`
- 执行器映射：`apps/server/src/modules/runs/executor.ts`（`adapterType: antigravity`）
- 平台表/预设：`packages/core/src/agent/platforms.ts`、`apps/server/src/modules/agents/schemas.ts`
- 表单可选配置：`apps/web/src/features/agents/{logic,AgentForm}.ts(x)`
- MCP 配置：`apps/server/src/modules/mcp-connect/config.ts`
- 平台档案：`apps/server/src/modules/agents/antigravity-profile.ts`
- 测试：`antigravity-cli.test.ts`、`packages/adapters/test/antigravity.test.ts`、`apps/web/test/agent-form-antigravity.test.ts`、`apps/server/src/modules/{mcp-connect/config,agents/antigravity-profile}.test.ts`

一键校验：`pnpm verify`。
