# 自托管模型端点：OpenAI 兼容、Ollama 与 LM Studio

> TAN-11053。本文记录**端点、模型命名与能力差异**，以及 Daxe 侧对应的接入方式。
> 事实来源为上游官方文档（检索于 2026-12-05，见文末链接）；本机未安装真实 Ollama/LM Studio 进程，
> 实测证据口径见 [验收报告](../acceptance/TAN-11053-selfhosted.md)。

## 1. 端点对照

| 平台 | Daxe `protocol` | OpenAI 兼容 base URL（默认） | 模型列表 | 对话 | 原生 API（不做适配） |
|---|---|---|---|---|---|
| 通用 OpenAI 兼容网关 | `openai-compatible` | 用户填写，例如 `http://127.0.0.1:8080/v1` | `GET /v1/models` | `POST /v1/chat/completions` | 由上游决定 |
| Ollama | `ollama` | `http://127.0.0.1:11434/v1` | `GET /v1/models`（`created` 为模型最后修改时间，`owned_by` 默认为 `library`） | `POST /v1/chat/completions`、`/v1/completions`；`/v1/responses` 自 v0.13.3 | `/api/tags`、`/api/show`、`/api/chat` |
| LM Studio | `lmstudio` | `http://127.0.0.1:1234/v1` | `GET /v1/models`（已加载模型） | `POST /v1/chat/completions`、`/v1/responses`、`/v1/completions` | `/api/v1/models`、`/api/v1/chat`、模型 load/unload/download |

- 两者都支持把 OpenAI SDK 的 `base_url` 指向本机地址；Daxe 的连接 base URL 会被规范化（去掉尾部多余 `/`）。
- 明文 `http` 仅允许回环地址（`localhost` / `127.0.0.1` / `::1`）；非回环需通过
  `DAEX_MODEL_CONNECTION_TRUSTED_HOSTS` 显式放行。
- 本机 Ollama / LM Studio 默认不需要 Key。Daxe 允许凭据留空，内部写入固定占位值，
  探测与对话都**不下发** `Authorization`；若用户填了 Key（例如 LM Studio 启用 API token 或 Ollama 云端 API），
  则按 OpenAI 兼容方式发送 `Bearer <key>`。

## 2. 模型命名差异

| 平台 | `/v1/models` 中的 id | 示例 | 需要别名的情况 |
|---|---|---|---|
| Ollama | Ollama 标签名，通常带 `:tag`；云端模型用 `:cloud` | `qwen2.5:7b`、`llama3.2:1b`、`gemma4:cloud` | 工具要求固定名（如 `gpt-3.5-turbo`）时用 `ollama cp` 复制标签；Daxe 侧可配 `modelAliases` |
| LM Studio | 模型标识符（含发布者/仓库路径），来自已加载模型 | `openai/gpt-oss-20b` | 原生 `/api/v1/models` 同时返回 `key` 与 `display_name`，OpenAI 兼容接口用 `id` |
| 通用兼容网关 | 由上游定义 | 任意 | 用发现接口返回的 id 原样调用，或用 `modelAliases` 映射短别名 |

Daxe 的 `modelAliases` 是 `{别名: 上游模型名}`：`POST /api/model-connections` 时写入，
`POST /v1/chat/completions` 带 `x-daex-connection: <连接ID或名称>` 时按别名映射到上游模型。

## 3. 能力差异（协议文档事实，不等于具体模型已探测）

| 能力 | Ollama | LM Studio |
|---|---|---|
| 流式 | `/v1/chat/completions`、`/v1/completions` 支持 SSE | `/v1/chat/completions`、`/v1/responses` 支持 SSE |
| 工具调用 | 取决于模型（如 `qwen3` 支持 function calling）；用 `/api/show` 核对 | `/v1/chat/completions` 支持自定义工具；原生 `/api/v1/chat` 不支持自定义工具与 MCP |
| 有状态/ MCP | `/v1/responses` 仅无状态形式，不支持 `previous_response_id` | OpenAI 兼容 chat 无状态；原生 `/api/v1/chat` 支持有状态与 MCP |
| 视觉 | 取决于模型 | 原生 `/api/v1/models` 的 `capabilities.vision` 可核对 |
| JSON / 结构化输出 | 支持 JSON mode / JSON schema（模型相关） | 支持 JSON schema |
| 推理/思考 | `think` / reasoning effort；用 `/api/show` 核对支持的值 | `capabilities.reasoning` 可核对；`/v1/responses` 支持 Codex |
| 上下文长度 | OpenAI 兼容接口不提供；需通过 Modelfile 的 `num_ctx` 建模后换名 | OpenAI 兼容接口不提供；原生 `/api/v1/chat` 可指定 |

Daxe 在发现接口的 `capabilities` 字段返回上述说明并标注 `verification: "documented"`，
表示来自协议文档，**不是**对某个已加载模型做过真实能力探测；实际可用性由模型与版本决定。

## 4. Daxe 接入路径

1. 创建连接：`POST /api/model-connections`，`protocol` 选 `ollama` / `lmstudio` / `openai-compatible`，
   填 `baseUrl`（如 `http://127.0.0.1:11434/v1`）；本机端点 `credential` 可留空。
2. 发现模型：`POST /api/model-connections/:id/models`，返回
   `{ ok, models: [{ id, ownedBy?, created? }], endpoints: { models, chat }, modelNaming, capabilities, latencyMs, error? }`。
   它读取上游 `{baseUrl}/models` 全量列表并去重；失败时返回结构化 `error.code`，不写入 `modelAliases`。
3. 对话：`POST /v1/chat/completions`，带 `x-daex-connection: <连接ID或名称>`；
   `stream: true` 返回 SSE，以 `data: [DONE]` 结束。Ollama/LM Studio 与通用兼容端点复用同一个 OpenAI translator。
4. 失败解释：`error.code` 覆盖 `network` / `timeout` / `unauthorized` / `forbidden` / `not_found` /
   `rate_limited` / `server_error` / `bad_request` / `bad_response`；自托管协议额外附默认端口与模型名排障提示。
   响应、日志与报告均不含真实 Key 或占位凭据值。
5. 设备归属（返修）：连接可带 `deviceId`，表示 base URL 中的回环地址属于该设备。绑定后所有上游请求（发现、探测、对话、SSE、embeddings）都由该设备经反向隧道在本机发起；服务端不会把云 Worker 的 localhost 当成自己的 localhost。请求方需提供 `x-daex-device-token`、Worker 密钥或 JWT+`x-daex-device-id`，服务端校验设备归属；跨设备返回 403。
6. 能力回读（返修）：发现结果除文档说明 `capabilities` 外，还返回 `backendCapabilities`；Ollama 从 `/api/show`、LM Studio 从 `/api/v1/models` 回读具体模型能力，成功时 `verified: "backend"`，失败为 `null`（仍只有 documented 说明）。
7. 发现容错（返修）：上游非 JSON、`data` 非数组或全为无效项返回 `error.code="bad_response"`；个别无效项跳过并计入 `skipped`，不抛 500，也不报告成功。

## 5. 上游资料

- Ollama OpenAI 兼容性：<https://docs.ollama.com/api/openai-compatibility>
- Ollama 工具调用：<https://docs.ollama.com/capabilities/tool-calling>
- LM Studio OpenAI 兼容端点：<https://lmstudio.ai/docs/api/openai-api>
- LM Studio REST API 与能力对照：<https://lmstudio.ai/docs/developer/rest>
- LM Studio 模型列表字段：<https://lmstudio.ai/docs/developer/rest/list>
