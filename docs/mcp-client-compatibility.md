# 官方 MCP 客户端兼容验证（TAN-11002）

> 基线：`origin/dev = 2008012`（2026-12-03）。验证时间：2026-12-03。
> 代码入口：`/api/mcp`（用户凭据）与 `/api/agent-worker/mcp`（Agent Worker 密钥）；
> 连接配置生成见 `apps/server/src/modules/mcp-connect/config.ts`。
>
> 本文只记录**实测**与**明确未验证**，不把配置文件写入、参数被 CLI 接受或历史文档结论冒充端到端接入成功。

## 1. 运行环境与实测口径

| 项 | 值 |
| --- | --- |
| Node / pnpm | `v22.22.2` / `10.34.9` |
| Daxe 服务端 | 基线 `2008012`，临时 SQLite 测试库（每次运行新建并删除） |
| MCP SDK | `@modelcontextprotocol/sdk 1.32.2`（服务端与冒烟客户端同版本） |
| Codex CLI | `codex-cli 0.173.0`（临时装在 `.data/codex-client`，未改全局） |
| WorkBuddy 桌面端 | 可执行文件 `5.11.3.0` / 界面 `5.11.3`；提示有 `5.12.3` 可更新但未升级 |
| DeepSeek Harness | `dsh 0.2.2-rc.5`（本机存在，官方 MCP 插件未安装） |
| 其它客户端 | ChatGPT、Claude、OpenClaw、Coze、反重力：本机未安装或无可用账号，按未验证处理 |

实测分层：

- **协议层实测**：用官方 SDK 客户端连真实 Daxe 服务，完成 `initialize`、`tools/list`、`tools/call`（只读、写入、认领）。
- **客户端配置实测**：用目标客户端自己的命令/界面写出并回读配置，证明它接受该传输与授权字段；**不等于**工具发现成功。
- **未验证**：缺少客户端、账号、登录态、UI 信任或网络出口；明确写原因，不推测结果。

可复现命令与结果见 [发布与回滚记录](release/mcp-compat-verification.md)。

## 2. 兼容矩阵

| 客户端 | 官方支持的传输 | 官方授权方式 | Daxe 应填配置 | 本轮状态 | 证据 / 原因 |
| --- | --- | --- | --- | --- | --- |
| **Codex CLI 0.173.0** | stdio；Streamable HTTP | `bearer_token_env_var`；OAuth 服务器用 `codex mcp login` | `$CODEX_HOME/config.toml` 的 `[mcp_servers.daxe]`：`url` + `bearer_token_env_var = "DAEX_MCP_TOKEN"` | **配置层已实测；工具发现未验证** | `codex mcp add/list/get`、`config.toml`、`codex doctor` 显示 `mcp servers: 1` 且 `transport: streamable_http`；`codex exec` 因无 Codex 凭据 + 代理 `HTTP CONNECT 502` 未进入模型 turn |
| **ChatGPT（网页 / Responses API）** | 自定义连接器：SSE、Streamable HTTP、Secure MCP Tunnel；Responses API：`server_url` / `tunnel_id` | 网页：OAuth、无认证、混合；API：`authorization` 传 OAuth access token | 需要公网 HTTPS 的 Daxe 入口；Daxe 当前是静态 `Bearer daxe_mcp_...`，不是 OAuth | **未验证 / 不支持直连** | 官方文档未给出“静态 Bearer token 自定义连接器”入口；Daxe 也没有 OAuth 授权服务器/发现元数据。需先做 OAuth 桥或受信任隧道，不能宣称已接入 |
| **WorkBuddy 5.11.3** | `~/.workbuddy/mcp.json` 的 `mcpServers`；HTTP 条目（`type: "http"` / `url` / `headers`） | 自定义连接器；写文件后必须在 UI 信任/重载；无公开 CLI/HTTP API | `daxe` 用户作用域 + `daxe-worker` Worker 作用域两条 HTTP 条目 | **配置已写入；工具发现未验证** | 已确认 UI 路径为 `C:\Users\Administrator\.workbuddy\mcp.json` 并写入 `daxe` 条目；客户端列表未出现 daxe，Daxe 侧 `mcp_call_audit` 为 0，说明未重载/未信任。不能重启宿主客户端，故未做 UI 信任验收 |
| **Claude（Desktop / 网页）** | Desktop：本地 stdio（`claude_desktop_config.json`）；网页/桌面 Custom Connector：HTTPS 远程 MCP | OAuth / API Key / 表单；MCP 规范推荐 OAuth 2.1 + PKCE | 本机可用 stdio 指向 `@daex/mcp-server`；远程需要 HTTPS + 可配置 Authorization 的 UI | **未验证** | 本机未安装 Claude Desktop，无 Claude 账号；Daxe 的静态 Bearer 令牌是否能在 Custom Connector 中作为自定义 header 提交，没有证据 |
| **OpenClaw** | stdio、SSE、`streamable-http` | 静态 `headers.Authorization: Bearer ...`，或 `auth: "oauth"` + `openclaw mcp login` | `mcp.servers.daxe`：`url: https://.../api/mcp`、`transport: "streamable-http"`、`headers.Authorization: Bearer ${DAEX_MCP_TOKEN}` | **未验证（协议配置兼容）** | 官方文档明确支持静态 Bearer 头，和 Daxe 凭据模型一致；本机 `openclaw` 未安装，未跑 `mcp status --verbose` / `doctor --probe`。注意仓库平台 id 是 `openclaud`，与官方名称 OpenClaw 不一致，不能据此当作已验证 |
| **DeepSeek Harness（DSH）** | stdio；Streamable HTTP（`@deepseek-ai/dsh-mcp-client`） | profile patch 中的 `headers` / `bearerTokenEnv` / `bearerTokenEnvVar`；OAuth 由插件流程处理 | `cordis.patch.yml` 增加一条 `dsh-mcp-client`，`transport: streamable-http`，`headers.Authorization` 从环境变量取 | **未验证（插件未安装）** | 本机 `dsh 0.2.2-rc.5` 存在，但 headless profile 无 `@deepseek-ai/dsh-mcp-client`；未跑 `listTools()` 与 `mcp__daxe__*` 工具 |
| **Coze（扣子）** | Streamable HTTP、SSE；**不支持 STDIO** | 第三方授权或连接凭证；自定义 MCP JSON 粘贴到网页/桌面端 | HTTPS URL + 可配置 header（若 UI 允许）才可能承载 Daxe Bearer 令牌 | **未验证** | 官方文档确认传输限制与网页/桌面入口，但本机无 Coze 账号/token；Daxe 静态 Bearer 头能否写入未获证据。不要用 `mcpServers` stdio 配置糊弄过去 |
| **反重力（Google Antigravity）** | stdio；Streamable HTTP（`mcp_config.json` 的 `serverUrl`/`url`）；旧 HTTP+SSE 不支持 | `headers.Authorization: Bearer ...`；stdio 用 `env` | `~/.gemini/config/mcp_config.json`：`{"mcpServers":{"daxe":{"serverUrl":"https://.../api/mcp","headers":{"Authorization":"Bearer ${DAEX_MCP_TOKEN}"}}}}` | **未验证** | 官方文档格式与 Daxe 一致，但本机未安装 Antigravity，未做工具发现；仓库平台 id 为 `anti-gravity` |

### 已实测的协议层结果（真实测试库）

由 `node scripts/mcp-compat-smoke.mjs` 产出，JSON 摘要见 [发布记录](release/mcp-compat-verification.md)：

| 场景 | 入口 | 结果 |
| --- | --- | --- |
| 本机用户作用域只读凭据 | `/api/mcp`，Streamable HTTP | `initialize` + `tools/list` 成功，发现 36 个工具；`get_workspace_info` 成功；`create_issue` 返回 `FORBIDDEN` |
| 本机用户作用域读写凭据 | `/api/mcp` | `create_issue` 写入真实临时库（DCL-9），`search_issues` 回读命中 |
| 远程绑定凭据 | `/api/mcp`，经本地 HTTPS 反代 | `initialize` + `tools/list` 成功；同一令牌从明文 HTTP 访问返回 **403** |
| Agent Worker 桥接 | `/api/agent-worker/mcp` | 发现 5 个 Worker 工具；`claim_issue` 真实认领 DCL-9 并生成 runId |

> 这里的“远程客户端”是官方 MCP SDK 的 `StreamableHTTPClientTransport`，不是某个 SaaS 客户端的网页界面；用于证明 Daxe 的远程 HTTPS 入口与静态 Bearer 凭据可被标准 MCP 客户端使用。SaaS 客户端本身仍按上表标记未验证。

## 3. 桌面与远程接入步骤（可复现）

### 3.1 桌面客户端：WorkBuddy 5.11.3（配置已落盘，UI 工具发现未验证）

1. 启动 Daxe 开发服务，开启本机 MCP：`DAEX_ENABLE_LOCAL_MCP=1`，`AUTH_TOKEN` 非空，DB 指向独立测试库。
2. 登录后签发**只读**用户凭据：`POST /api/mcp/credentials`，`{"name":"wb","scopes":["read"],"teamIds":["team-daex"],"binding":"local","ttlSeconds":600}`。令牌只在响应中出现一次。
3. 在 WorkBuddy 打开「专家/技能/连接器 → 自定义连接器 → MCP 服务管理 → 添加 MCP」，界面显示配置文件路径 `%USERPROFILE%\.workbuddy\mcp.json`。
4. 写入（令牌用环境变量或签发返回值，不进仓库）：

```json
{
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
```

5. 需要客户端**重载并在连接器里点信任**，再确认能发现 `get_workspace_info` / `claim_issue`。本轮已写文件但客户端列表未出现 daxe、Daxe 审计为 0，且不能安全重启宿主客户端，因此**第 5 步未验证**。

### 3.2 远程客户端：标准 MCP SDK over HTTPS（已实测）

1. 服务端设置 `DAEX_MCP_REMOTE_ENABLED=1`、`DAEX_MCP_TRUST_PROXY=1`、`DAEX_MCP_PUBLIC_ORIGIN=https://<公网域名>`；Nginx 终止 TLS 后透传 `x-forwarded-proto: https`。
2. 签发 `binding: "remote"` 的只读凭据；远程凭据从明文 HTTP 访问必须被 403 拒绝。
3. 客户端用 `StreamableHTTPClientTransport` 连接 `https://<公网域名>/api/mcp`，请求头 `Authorization: Bearer <token>`。
4. 本轮用本地自签 HTTPS 反代复现上述路径：`initialize` / `tools/list` 成功，明文 HTTP 为 403。真实公网域名、真实 SaaS 客户端未验证。

### 3.3 Codex CLI 0.173.0（配置已实测，工具发现未验证）

```bash
export CODEX_HOME=/path/to/codex-home
export DAEX_MCP_TOKEN='<只读凭据>'
codex mcp add daxe --url https://<公网域名>/api/mcp --bearer-token-env-var DAEX_MCP_TOKEN
codex mcp list
codex mcp get daxe
```

`config.toml` 必须写成 TOML，不是通用 `mcpServers` JSON：

```toml
[mcp_servers.daxe]
url = "https://<公网域名>/api/mcp"
bearer_token_env_var = "DAEX_MCP_TOKEN"
```

本轮本地实测：`codex mcp list` 显示 `Bearer token`、`codex mcp get daxe` 显示 `transport: streamable_http`、`codex doctor --json` 显示 `mcp servers: 1`。`codex exec` 因无 Codex 凭据且出网代理 502 未进入 turn，故工具发现和工具调用**未验证**。

## 4. 最小权限示例

1. **只读起步**：`scopes: ["read"]`，`teamIds` 只列当前任务团队，`binding: "local"` 或 `"remote"`，`ttlSeconds` 取 600–3600。
2. **写权限按需升级**：只有需要建单/改单时才签发 `scopes: ["read","write"]`；用后立即 `/api/mcp/credentials/:id/rotate` 或 `DELETE` 撤销。
3. **认领必须用 Worker 通道**：`claim_issue` / `renew_issue_lease` / `release_issue_lease` / `report_issue_result` 只能由绑定团队的 Agent Worker 密钥调用；用户作用域凭据返回 `FORBIDDEN`。
4. **配置里只留引用**：Codex 用 `bearer_token_env_var`；WorkBuddy / Antigravity / OpenClaw 用 `${DAEX_MCP_TOKEN}` 占位；明文只由签发接口一次性返回。
5. **远程必须 HTTPS**：`binding=remote` 的凭据从明文 HTTP 调用直接 403；不要把远程令牌复制到本机 HTTP 配置里。

## 5. 升级与故障处理

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `unknown field` / `mcpServers JSON 被忽略`（Codex） | 0.173.0 只读 `$CODEX_HOME/config.toml` 的 `[mcp_servers.*]` | 用 `codex mcp add`，不要塞通用 JSON；升级后重新 `codex mcp list` 回读 |
| `unexpected argument '--ask-for-approval'` | CLI 参数漂移（TAN-11031） | 用 `-c approval_policy=never`；失败分类为 `ARGS`，不可重试 |
| 客户端显示已连接但无工具 | 未重载/未信任；或旧 SSE 端点不被支持（Antigravity/Coze） | 重载客户端、点信任；确认端点为 Streamable HTTP `/api/mcp` 而非 `/sse` |
| `401` | 令牌过期、被轮换/撤销 | 重新签发；Codex 更新环境变量后重启会话 |
| `403` 远程凭据走 HTTP / Host、Origin 不匹配 | 传输边界校验 | 远程改 HTTPS；经可信反代时设 `DAEX_MCP_TRUST_PROXY=1` 并透传 `x-forwarded-proto` |
| `FORBIDDEN 只读凭据不能执行写入工具` | 最小权限按设计生效 | 需要写时单独签发 write 凭据，用完撤销 |
| `claim_issue` 对普通用户凭据失败 | 认领是 Worker 专属 | 改用 `/api/agent-worker/mcp` 的 Agent 绑定密钥 |
| `305/405` 或 GET/DELETE 不通 | 本机入口只支持 POST Streamable HTTP | 不要配置旧 HTTP+SSE；用 `/api/mcp` 单一入口 |
| ChatGPT / Claude / Coze 无法填静态 Bearer | 授权模型不匹配 | 不要伪称已接入；先做 OAuth 桥或 Secure Tunnel，再按新证据更新矩阵 |

升级步骤：先在临时 `CODEX_HOME` / 临时 DB 上回读配置与跑 `node scripts/mcp-compat-smoke.mjs`；通过后更新客户端配置，重载并做一次只读工具调用；最后才放开写权限。回滚见 [发布与回滚记录](release/mcp-compat-verification.md)。

## 6. 未验证项（不得写成已验证）

1. ChatGPT 网页/Responses API、Claude Desktop/Web、OpenClaw、Coze、反重力的**客户端工具发现与调用**。
2. WorkBuddy 5.11.3 的 UI 信任、工具发现、`${ENV}` 插值；本机未重启宿主客户端。
3. Codex 0.173.0 的真实模型 turn（无 Codex 凭据，出网代理 502）。
4. DSH 官方 MCP 插件的 `listTools()` 与 `mcp__daxe__*` 调用（插件未安装）。
5. 真实公网 HTTPS 域名上的 SaaS 客户端接入（线上入口本轮探测不可达）。
6. 跨客户端共享记忆的端到端验证应在同一团队中写入、检索，并确认其他团队无法读取。
