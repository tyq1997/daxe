# 扣子平台事实与验证证据（TAN-11033）

本文件记录「接了什么真实能力、依据是什么、哪些没验证」。文档中没写、本机没测到的一律不写。
平台事实的代码化版本在 `packages/core/src/agent/coze.ts`（`COZE_PLATFORM_FACTS` / `COZE_UNSUPPORTED`），
服务端通过 `GET /api/agents/:id/coze-profile` 原样下发，不在前端重写一套话术。

核对时间：2026-12-03。文档来源：`www.coze.cn/open/docs` / `docs.coze.cn`。

## 已接的真实能力

| 能力            | 真实接口 / 行为                                                                                                         | 代码入口                          |
| --------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| 流式对话        | `POST /v3/chat`（`stream=true`）+ SSE 帧 `conversation.message.delta`、`conversation.chat.completed`                    | `packages/adapters/src/coze.ts`   |
| 非流式异步      | `POST /v3/chat`（`stream=false`, `auto_save_history=true`）→ `GET /v3/chat/retrieve` 轮询 → `GET /v3/chat/message/list` | 同上 `runAsync()`                 |
| 端插件工具回传  | `requires_action` → `POST /v3/chat/submit_tool_outputs`（`tool_call_id` + `output`）                                    | 同上 `submitToolOutputs()`        |
| Bot 配置探测    | `GET /v1/bot/get_online_info?bot_id=`，读版本、插件/工具数、工作流数                                                    | 同上 `verify()`                   |
| 业务错误码      | HTTP 200 也可能带 `code`；实测 `4101` → unauthenticated，`6003` → 需付费版                                              | 同上 `mapCozeBodyCode()`          |
| daxe 工具暴露   | Worker MCP `/api/agent-worker/mcp` + REST 兼容桥（claim/heartbeat/report/memory）                                       | `coze-profile.ts` 输出端点与 JSON |
| 团队记忆 / 调度 | 记忆引擎状态 + `schedule_configs` 真实配置；开关只表意图，缺前置即 blocked                                           | `coze-profile.ts`                 |

## 平台事实（可核对）

1. 非流式响应必须 `auto_save_history=true`，否则拿不到 status 与消息；轮询建议间隔 ≥1 秒。
   来源：<https://www.coze.cn/open/docs/developer_guides/chat_v3>、<https://www.coze.cn/open/docs/developer_guides/retrieve_chat>。
2. 对话状态枚举 `created / in_progress / completed / failed / requires_action / canceled`。
   来源：<https://www.coze.cn/open/docs/developer_guides/retrieve_chat>。
3. 端插件触发时停在 `requires_action`（流式事件 `conversation.chat.requires_action`），调用方执行后 POST `/v3/chat/submit_tool_outputs` 继续；接口要求 `auto_save_history=true`。
   来源：<https://www.coze.cn/open/docs/developer_guides/chat_submit_tool_outputs>。
4. `function_call` / `tool_output` / `tool_response` 消息可还原工具调用与结果；流式下以 `conversation.message.completed` 下发。
   来源：<https://www.coze.cn/open/docs/developer_guides/list_chat_messages>。
5. `GET /v1/bot/get_online_info` 返回已发布 Bot 配置（含 `plugin_info_list`、`workflow_info_list`）；官方标注该接口即将下线，替代为「查看智能体配置」。
   来源：<https://docs.coze.cn/developer_guides/get_metadata>。
6. 扣子内置 MCP 客户端：控制台「资源库 → 插件 → 类型=MCP」导入 URL/JSON 并发布后可用；**OpenAPI 没有创建/绑定 MCP 插件的接口**。
   来源：<https://www.coze.cn/open/docs/guides/create_a_plugin_based_on_mcp>。
7. 工作流 `POST /v1/workflow/run` 支持 `is_async=true` 返回 `execute_id`；异步仅限个人付费版/企业版，否则 6003。本任务只记录该事实，**未接工作流异步执行**。
   来源：<https://www.coze.cn/open/docs/developer_guides/workflow_run>。
8. 对话 OpenAPI 没有结果回调/订阅入口：异步结果只能轮询，或由扣子工作流主动调用外部 HTTP。
   来源：<https://www.coze.cn/open/docs/developer_guides/chat_v3>。

## 本机实测证据（live）

- `POST https://api.coze.cn/v3/chat`（空 JSON，未带令牌）：
  HTTP **200**，响应体 `{"code":4101,"msg":"The token you entered is incorrect."}`。
  证明「HTTP 200 ≠ 成功」，适配器与 `coze-verify` 必须读 body code。
- `api.coze.cn` 从本机可达（上述请求有响应），因此出网链路正常。

## 明确不支持 / 不做

- 本机文件系统与命令执行：Bot 运行在扣子侧，不读写 daxe 所在机器的文件。
- 通过 OpenAPI 创建或绑定 MCP 插件：只能人工在控制台导入；daxe 只产出端点、JSON 与校验。
- 对话结果 Webhook：没有该能力，只能轮询或让扣子侧主动调 HTTP。
- 由 daxe 自动执行端插件并回传：当前只上报工具调用，结果必须由调用方显式 `submitToolOutputs`。
- 工作流异步执行（`is_async=true`）：需付费版，本任务未接。

## 未验证项（没有凭据，不能造数据）

- **真实 Bot 探测**：本机保险库没有 `provider=coze` 令牌，也没有 botId，未对 `GET /v1/bot/get_online_info` 做过带凭据请求；插件数/工作流数只通过注入 fetch 的单元测试覆盖，不代表真实账号状态。
- **真实对话（stream / async）**：未发过带令牌的 `/v3/chat`、`/v3/chat/retrieve`、`/v3/chat/message/list`、`/v3/chat/submit_tool_outputs` 请求；SSE 与轮询链路仅由 mock fetch 单测覆盖。
- **扣子控制台 MCP 导入**：未实际在控制台创建插件、发布、挂到 Bot；档案给出的 JSON 与步骤来自官方文档，可用性需用户在自己的 Bot 上确认。
- **Daxe Memory / 调度端到端**：只核对了服务端真实配置状态（环境变量、`agent_worker_keys`、`schedule_configs`），未与真实扣子 Bot 联调派单与记忆读写。
- `/v1/bot/get_online_info` 官方提示即将下线，后续平台若下线该接口，`coze-verify` 的 Bot 证据部分需要改为「查看智能体配置」，当前实现如实标注来源。

## 验证方式（可复现）

```bash
# 单元测试：适配器两种模式、工具回传、错误码、Bot 探测
node --test --test-force-exit packages/adapters/test/coze.test.ts
# 单元测试：平台配置校验与事实表
cd packages/core && pnpm run test
# 单元测试：能力档案的 ready/configured/blocked/unsupported 判定
node --test --test-force-exit apps/server/src/modules/agents/coze-profile.test.ts
# 真实验证（需用户提供凭据，本机未执行）
curl -X POST -H "x-daex-token: $AUTH_TOKEN" -H 'content-type: application/json' \
  -d '{}' http://127.0.0.1:5181/api/agents/<agentId>/coze-verify
```
