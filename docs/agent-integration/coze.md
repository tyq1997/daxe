# 5 · Coze（扣子）Bot 接入

扣子 Bot 运行在扣子侧，通过 OpenAPI 接入。支持两种**真实存在**的执行方式：

| 方式     | 请求                                                      | 取结果                                                       | 适用                         |
| -------- | --------------------------------------------------------- | ------------------------------------------------------------ | ---------------------------- |
| `stream` | `POST /v3/chat`，`stream=true`                            | SSE：`conversation.message.delta` / `conversation.chat.*`    | 低延迟、需要边生成边展示     |
| `async`  | `POST /v3/chat`，`stream=false`，`auto_save_history=true` | 轮询 `GET /v3/chat/retrieve`，再 `GET /v3/chat/message/list` | 长任务、部署环境会掐断长连接 |

两种模式都必须由调用方注入访问令牌；适配器不读密钥库、不执行本机文件操作。
平台事实、证据与不支持项见 [coze-platform.md](coze-platform.md)。

## 准备

1. 在扣子控制台创建并发布 Bot 到 API 渠道，拿到 **botId**（智能体开发页 URL 中 `bot` 后面的数字）。
2. 创建个人访问令牌（PAT），存进 daxe 密钥保险库，**不要写进前端或仓库**：

```bash
curl -X POST http://127.0.0.1:5181/api/keys \
  -H "x-daex-token: $AUTH_TOKEN" -H 'content-type: application/json' \
  -d '{"provider":"coze","label":"default","secret":"<your-coze-token>"}'
```

label 可用 `default`，或按 Agent 隔离为 `agent:<agentId>`；解析优先级是 `agent:<id>` → `default` → 最新一条。

3. 在「添加 Agent」选择平台 **Coze（扣子）**，填写 botId 与可选配置。显式选择扣子平台时，botId、团队为必填。

## 添加 Agent 的可选配置

| 字段               | 必填 | 默认                  | 说明                                                           |
| ------------------ | ---- | --------------------- | -------------------------------------------------------------- |
| `botId`            | ✅   | —                     | 扣子 Bot ID（≤128 字符）                                       |
| `apiBase`          | —    | `https://api.coze.cn` | 海外区/自建网关可覆盖，必须 `http(s)`                          |
| `mode`             | —    | `async`               | `stream`（SSE）或 `async`（非流式 + 轮询）                     |
| `pollIntervalMs`   | —    | `1000`                | 500–5000 的整数毫秒                                            |
| `enable.mcp`       | —    | `true`                | 意图开关：暴露 daxe MCP 工具；实际可用还要看 Worker 密钥与导入 |
| `enable.memory`    | —    | `true`                | 意图开关：同团队 Daxe Memory 读写（经 MCP 工具）                    |
| `enable.scheduler` | —    | `false`               | 意图开关：作为调度 Agent 接收周期派单                          |
| `token`            | ✅   | —                     | PAT，只存在保险库；服务端 `coze-verify` 时取出，绝不回显       |

开关只记录意图，**不会把未配置的能力误报为可用**。真实状态看编辑页的「扣子平台档案」。

## 运行（适配器层）

```ts
import { createCozeAdapter } from '@daex/adapters';

const adapter = createCozeAdapter({
  botId: process.env.COZE_BOT_ID!,
  token: tokenFromVault, // 调用方从保险库取出
  userId: 'daxe', // 同一 userId 复用对话上下文
  mode: 'async', // 或 'stream'
});

const result = await adapter.start({
  runId,
  prompt: '帮我总结今天的任务',
  signal: new AbortController().signal,
  emit: (event) => console.log(event.type, event.payload),
  heartbeat: () => undefined,
});
```

端插件触发时，`start()` 返回 `signal: 'requires_action'`，发出 `tool_call` 事件并**挂起**（不写 `done`）。
调用方执行工具后回传，对话才会继续：

```ts
await adapter.submitToolOutputs([{ toolCallId: 'call-1', output: JSON.stringify({ ok: true }) }]);
// 之后按 chatId()/conversationId() 取消息或再次轮询
```

daxe **不代执行任意工具**；这一层只负责上报与回传结果。

## 验证与平台档案（服务端）

```bash
# 显示三项能力的真实状态、阻塞动作、MCP 端点、未支持项与平台事实
curl -H "x-daex-token: $AUTH_TOKEN" \
  http://127.0.0.1:5181/api/agents/<agentId>/coze-profile

# 真实调用扣子：GET /v1/bot/get_online_info，读版本/插件/工作流数（不消耗对话额度）
curl -X POST -H "x-daex-token: $AUTH_TOKEN" -H 'content-type: application/json' \
  -d '{}' http://127.0.0.1:5181/api/agents/<agentId>/coze-verify

# 可选：发一条真实对话验证 stream/async 全链路（会计入扣子 token 用量）
curl -X POST -H "x-daex-token: $AUTH_TOKEN" -H 'content-type: application/json' \
  -d '{"smoke":true,"prompt":"这是一次连通性测试，请只回复：ok"}' \
  http://127.0.0.1:5181/api/agents/<agentId>/coze-verify
```

`coze-verify` 的 `evidence` 数组是可直接贴进工单的原始证据（HTTP 状态、logid、Bot 版本、插件/工具数、事件序列）。
验证结果会写回该 Agent 的 health / healthDetail / connectionState。远程部署可用 `?origin=https://...` 覆盖档案里生成的 MCP 地址。

## Daxe 工具与团队能力

扣子内置 MCP 客户端，但 OpenAPI **没有**创建/绑定 MCP 插件的接口，只能在控制台导入：

1. 给 Agent 签发 Worker 密钥：`POST /api/agents/:id/worker-key`。
2. 打开编辑页「扣子平台档案」，复制 MCP 端点与 JSON（只含环境变量占位，不含明文凭据）。
3. 扣子控制台 → 资源库 → +资源 → 插件 → 类型选 **MCP**，填入 URL 与 Bearer 令牌，发布后挂到 Bot/工作流。
4. 再跑一次 `coze-verify`，用 `plugin_info_list` 确认插件真的绑上了。

工作流 HTTP 节点也可直连 REST 兼容桥（与 Worker MCP 同一套语义）：

| 用途     | 路径                                     |
| -------- | ---------------------------------------- |
| 领取事项 | `POST /api/agent-worker/claim`           |
| 心跳     | `POST /api/agent-worker/heartbeat`       |
| 回写结果 | `POST /api/agent-worker/report`          |
| 记忆搜索 | `POST /api/agent-worker/memory/search`   |
| 记忆写入 | `POST /api/agent-worker/memory/remember` |

Daxe Memory 读写由同团队 MCP 工具提供；调度 Agent 依赖团队下的 `schedule_configs`，执行结果经 Worker `claim`/`report` 回写评论。
这些能力缺任何前置条件都会在档案里标为 `blocked` 并给出下一步，不会显示为「已支持」。

## 能力边界（重要）

- `capabilities.toolCalls = false`：Bot 侧插件在扣子运行，daxe 不能读写本机文件或替 Bot 执行任意工具。
- 编排层不要给它派「改代码/读文件」类任务；只做对话、总结、文案，以及经 Worker 暴露的团队工具。
- 对话 OpenAPI 没有回调/Webhook：异步结果只能轮询，或让扣子侧工作流主动调用外部 HTTP。
- 工作流异步执行（`is_async=true`）需要扣子付费版，免费版返回 6003。

## 事件映射

| 来源                                   | daxe                                         |
| -------------------------------------- | -------------------------------------------- |
| `conversation.message.delta`（answer） | `text`                                       |
| `function_call` / `tool_output` 消息   | `tool_call` / `tool_result`（按顺序配对 id） |
| `requires_action` 的 tool_calls        | `tool_call`（挂起，等 `submitToolOutputs`）  |
| `usage`                                | `usage`                                      |
| `error` / 非 2xx / body `code` 非 0    | `error`（含 code、bodyCode、logId）          |
| 对话终态                               | `done`（`requires_action` 时故意不写）       |

注意：扣子失败时 HTTP 状态可能仍是 200，必须读响应体 `code`（本机实测空请求返回 `HTTP 200 + code 4101`）。

## 排错

| 现象                     | 处理                                                              |
| ------------------------ | ----------------------------------------------------------------- |
| `unauthenticated` / 4101 | PAT 失效或未注入；检查保险库 `provider=coze` 的条目               |
| HTTP 200 + 非 0 `code`   | 看 `error.bodyCode` 与 evidence；不要只看 HTTP 状态               |
| `forbidden`              | Bot 未发布到 API 渠道或 token 无权限；6003 表示需要扣子付费版能力 |
| `rate_limited`           | 退避重试                                                          |
| `unreachable`            | 出网/DNS 问题；自建网关时检查 `apiBase`                           |
| `MCP` 能力 blocked       | 检查团队绑定、Worker 密钥、控制台是否已导入并发布插件             |
| `coze-verify` 插件数 0   | Bot 侧未挂插件，或当前读取的是已发布版本；先发布再复核            |
