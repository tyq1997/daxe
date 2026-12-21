# 豆包（Doubao）平台适配核对（TAN-11034）

> 代码：`packages/core/src/agent/doubao.ts`（事实/配置构造）、
> `apps/server/src/modules/agents/doubao-profile.ts`（Agent 档案）、
> `apps/server/src/modules/mcp-connect/config.ts`（连接器配置）。
> 核对时间：2026-12-03。本机未安装豆包桌面客户端，也没有方舟凭据，因此**没有任何实连证据**；
> 下面把「官方文档能确认的」「本机探测能确认的」「第三方实操记录的」分开写。

## 1. 结论摘要

| 能力 | 结论 | 依据 |
| --- | --- | --- |
| 本机 CLI / 适配器 | ❌ 不存在 | 豆包没有 CLI，`packages/adapters` 也没有 doubao 实现；`AGENT_PLATFORMS.doubao.adapterImplemented=false` |
| 消费端 MCP 连接 | ⚠️ 有连接器入口，未验证 | 桌面「技能·连接器 → 新建自定义连接器」，表单含 HTTP/URL/自定义 Headers（第三方实操记录） |
| 消费端主动领取任务 | ❌ 无公开 API | 开放平台文档只描述插件/应用上架（需提审），未见 Worker 领取/回调接口 |
| 可编程端 MCP（常驻 Agent） | ✅ 官方支持，未实测 | `POST /api/v3/agents` 的 `mcp_servers` + `mcp_toolset`；凭据走 Session 的 `vault_ids` |
| 可编程端 MCP（单次调用） | ✅ 官方支持，未实测 | `POST /api/v3/responses` + `tools:[{type:"mcp"}]` + 请求头 `ark-beta-mcp: true` |
| 云端访问本机 MCP | ❌ 不支持 | 官方文档：云部署/Remote MCP 工具在云端执行，不支持本地 MCP |
| 方舟端点与鉴权 | ✅ 已探测 | 无凭据请求 `chat/completions` 与 `agents` 均 401 `AuthenticationError` |

一句话：**豆包能接 MCP，但不能被 Daxe 当本机执行器，也不会被 Daxe 唤醒。**

## 2. 消费端 vs 可编程端

豆包不是「一个平台两种用法」，而是两条互不相通的产品面：

| | 消费端（豆包桌面/App） | 可编程端（火山方舟 Ark） |
| --- | --- | --- |
| 接入形态 | 图形界面「自定义连接器」 | HTTP API（`/api/v3/agents`、`/api/v3/responses`） |
| 传输 | HTTP + 自定义 Headers | Streamable HTTP（MCP 在云端执行） |
| 能否访问 127.0.0.1 | 可以（连接器只在本机生效） | 不可以（云端发起） |
| 凭据保管 | 豆包侧保存 Header 明文 | Vaults（`mcp_oauth` / `static_bearer`）或请求内 headers |
| 能否被程序触发 | 只能靠客户端里的会话/定时任务 | 能被任何持有 ARK_API_KEY 的调用方触发 |
| Daxe 能否主动唤醒 | ❌ | ❌（Daxe 没有 Ark 调用凭据与调度器） |

## 3. 接入方式一：桌面自定义连接器（消费端）

客户端路径：**技能·连接器 → 新建自定义连接器**，表单 4 个字段（本次核对来自第三方实操记录，
未取得官方字段文档；本机也没有客户端可验证）：

```
服务器名称：daxe
传输类型：HTTP
服务器 URL：http://127.0.0.1:5181/api/agent-worker/mcp
自定义 Headers：Authorization = Bearer <粘贴一次性 Worker 密钥>
```

要点：

- 页面提示「自定义连接器仅支持在本地电脑中使用」，换机器要重新添加。
- 保存后要刷新工具列表，豆包完成工具发现后才会调用。
- Header 是明文保存；Daxe 轮换密钥后必须回来重填，这是消费端无法自动化的部分。
- 事项增删改查/派单在 `/api/mcp`（用户作用域凭据），认领与结果回写在
  `/api/agent-worker/mcp`（Worker 密钥）——**需要分别添加两个连接器**。
  `apps/server/src/modules/mcp-connect/config.ts` 会按当前连接生成对应字段，不再给无效的
  `mcpServers` JSON。

## 4. 接入方式二：方舟 Managed Agent（可编程端，推荐常驻用）

官方文档字段（`https://docs.volcengine.com/docs/ark/mcp`）：

```bash
curl https://ark.cn-beijing.volces.com/api/v3/agents \
  -H "Authorization: Bearer $ARK_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Daxe 助理",
    "model": { "id": "doubao-seed-2-1-pro-260628" },
    "mcp_servers": [
      { "type": "url", "name": "daxe", "url": "https://<公网 Daxe 地址>/api/mcp" }
    ],
    "tools": [
      { "type": "agent_toolset_20260916" },
      { "type": "mcp_toolset", "mcp_server_name": "daxe",
        "default_config": { "enabled": false, "permission_policy": { "type": "always_ask" } },
        "configs": [{ "name": "list_issues", "enabled": true }, { "name": "get_issue", "enabled": true }] }
    ]
  }'
```

- 只声明 `mcp_servers` 不会启用工具，必须有 `mcp_toolset` 引用它。
- 凭据不在 Agent 定义里传，而是在创建 Session 时用 `vault_ids`：
  `POST /api/v3/sessions { "agent": "agent-...", "environment_id": "env-...", "vault_ids": ["vlt-..."] }`。
- 文档明确：不要把终端用户 token 写进 Agent 定义；高风险工具建议 `always_ask`。
- `mcp_servers.url` 不能重复；同一 Agent 内重名会被服务端加数字后缀。

`buildDoubaoArkAgentBody()` 生成的就是这段请求体；白名单模式会先
`default_config.enabled=false` 再逐个 `configs[].enabled=true`。

## 5. 接入方式三：方舟 Responses（可编程端，适合单次验证）

官方文档字段（`https://www.volcengine.com/docs/82379/1827534`）：

```bash
curl 'https://ark.cn-beijing.volces.com/api/v3/responses' \
  -H "Authorization: Bearer $ARK_API_KEY" \
  -H 'Content-Type: application/json' \
  -H 'ark-beta-mcp: true' \
  -d '{
    "model": "doubao-seed-2-1-pro-260915",
    "stream": true,
    "tools": [{
      "type": "mcp", "server_label": "daxe",
      "server_url": "https://<公网 Daxe 地址>/api/agent-worker/mcp",
      "require_approval": "never",
      "headers": { "Authorization": "Bearer <Daxe Worker 密钥>" },
      "allowed_tools": { "tool_names": ["claim_issue", "report_issue_result"] }
    }],
    "input": [{ "role": "user", "content": [{ "type": "input_text", "text": "领取一条待办并回写结果" }] }]
  }'
```

- 测试期必须带 `ark-beta-mcp: true`。
- 只支持 Streamable HTTP，且 MCP 在云端执行；`127.0.0.1` / 内网不可用。
- 账号默认 1000 RPM 限流；`caching` 参数会 400。
- Header 里的 Authorization 是明文，适合验证，不适合长期运行——长期用 Managed Agent + Vaults。

## 6. 两个 MCP 入口的工具差异（关键）

`/api/mcp`（用户作用域凭据）与 `/api/agent-worker/mcp`（Worker 密钥）暴露的工具**不同**，
这是豆包（以及其它桥接平台）最容易配错的地方：

| 入口 | 工具 | 覆盖 |
| --- | --- | --- |
| `/api/mcp` | `list_issues` `get_issue` `create_issue` `update_issue` `set_state` `set_priority` `add_labels` `assign_issue_to_agent` `start_run` `add_comment` `search_team_memory` `save_team_memory` `get_memory_status` | 事项增删改查、跨平台派单、团队记忆 |
| `/api/agent-worker/mcp` | 仅 `claim_issue` `renew_issue_lease` `report_issue_result` `search_team_memory` `save_team_memory` | 认领/续租、结果回写、团队记忆 |

因此「一个 Worker 连接器打通全部」是不成立的：事项 CRUD 与派单必须走 `/api/mcp`。
`apps/server/src/modules/agents/doubao-profile.ts` 的 `DOUBAO_CHANNEL_TOOLS` 与档案里的
`channels` 就是按这个真实实现生成的。

## 7. 「添加 Agent」里的豆包可选配置

平台选「豆包（Doubao）」后，表单出现「豆包可选配置」（`data-testid="doubao-config"`）：

| 字段 | 落库 | 说明 |
| --- | --- | --- |
| 所属团队 | `agents.team_id` | 桥接平台必填；团队记忆与调度 Agent 都依赖它 |
| 方舟模型 ID | `agents.model_ref` | 仅可编程端使用，文档示例 `doubao-seed-2-1-pro-260915` |
| 自动处理模式 | `agents.auto_process_mode` | 交给 Daxe 调度器时的领取规则 |

保存后编辑态会调用 `GET /api/agents/:id/doubao-profile`，展示：

- 两种接入方式（桌面连接器 / 方舟 Agent）的可用性与原因；
- 连接器逐字段填法与方舟请求体（可直接复制）；
- 六项能力状态（MCP 工具、Daxe Memory、调度、事项 CRUD、派单、结果回写）；
- 阻塞项与「暂不支持」清单（不隐藏、不改写成已支持）。

Worker 密钥的 scopes 取自 `mcp_worker_credentials.scopes_json`：只读（`read`）密钥在档案中
被标为「结果回写受阻」，因为 `report_issue_result` 需要 `write` 权限；scopes 读不到时只标
「已配置」并注明未读取，不把未知伪装成可写。

## 8. 三项能力验收（真实实例：缺失）

| 能力 | 状态 | 原因 |
| --- | --- | --- |
| Daxe MCP 工具调用 | **未验证** | 本机无豆包客户端，也没有方舟凭据；仅生成了两种接入配置 |
| 同一团队记忆读写 | **未验证** | 需在已授权的客户端进行实际读写 |
| 调度 Agent（周期同步/目标分析/事项 CRUD/派单/回写） | **部分可配置** | `schedule_configs` + dispatcher + MCP 工具均存在，但需要豆包侧主动拉取；Daxe 不唤醒外部客户端 |

失败恢复说明（来自现有实现，不是平台能力）：

- 认领后按 `leaseUntil` 续租，过期进入退避，超过次数打 `needs-human`；
- `report_issue_result` 幂等，重复上报不会重复改状态；
- 豆包侧失败（连接器不可达、Header 失效、方舟限流）目前只能靠客户端提示与 Daxe 审计日志，
  没有平台级回调可以自动重试。

## 9. 验证命令与结果

```text
$ curl -sS -o /dev/null -w '%{http_code}' -X POST \
    https://ark.cn-beijing.volces.com/api/v3/chat/completions \
    -H 'content-type: application/json' -d '{"model":"doubao-seed-1-6-250615",...}'
401
{"error":{"code":"AuthenticationError","message":"the API key or AK/SK in the request is missing or invalid. ...","type":"Unauthorized"}}

$ curl ... -X POST https://ark.cn-beijing.volces.com/api/v3/agents -d '{"name":"probe"}'
401 同上
```

| 命令 | 结果 |
| --- | --- |
| `node packages/core/src/agent/doubao.test.ts` | 6/6 |
| `node apps/server/src/modules/agents/doubao-profile.test.ts` | 4/4 |
| `node apps/server/src/modules/mcp-connect/config.test.ts` | 6/6 |
| `node apps/web/test/agent-form-doubao.test.ts` | 1/1（DOM） |
| `tsc -p apps/server/tsconfig.json --noEmit` | 通过 |
| `tsc -p apps/web/tsconfig.json --noEmit` | 通过 |

## 10. 未验证 / 阻塞

1. **没有真实豆包客户端**：本机未安装，连接器表单是否接受 `127.0.0.1`、是否支持
   `Authorization` 自定义头、工具发现是否成功，全部只有第三方记录，没有官方文档与本机证据。
2. **没有方舟凭据**：`ARK_API_KEY` 未配置，保险库也没有 `doubao/ark/volcengine` 条目；
   Agent/Session/Responses 三条链路都没有真实响应。
3. **没有公网 HTTPS 入口**：`DAEX_MCP_PUBLIC_ORIGIN` 未设置，方舟云侧无法访问本机，
   因此「可编程端」在本机只能看到阻塞原因，不是可用配置。
4. **消费端「定时任务」无法取证**：入口来自第三方截图，执行结果没有 API 可读，
   所以「周期同步」只能声明为「需豆包侧触发」，不能声明已验证。
5. **跨平台派单未实测**：`assign_issue_to_agent` + `start_run` 是 Daxe 真实工具，
   但豆包在 run 内调用它们的效果没有实例证据；Daxe 侧仍以 dispatcher 为主。
6. **客户端版本未知**：没有安装就没有版本号；方舟是 HTTP API，无客户端版本可记。
