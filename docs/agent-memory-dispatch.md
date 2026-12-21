# Daxe 共享记忆与事项派单

## 添加 Agent

在「智能体 → 新建智能体」选择适配器。本机选择 Codex、Claude Code、Gemini CLI、DSH 或自定义 CLI，保存后用「检查连接」查看命令探测结果。检查版本成功仅说明 CLI 可启动，登录和模型调用仍需实际运行确认。Windows 上本机 DSH 使用 dsh.exe；WorkBuddy 的本机适配器需要能接收标准输入的 CLI shim。自定义命令以标准输入接收任务正文，参数遵循现有 CLI 适配器契约。

Codex 额外提供「Codex 可选配置」：沙箱模式、审批策略（写成 `-c approval_policy=<值>`，`codex exec` 不接受 `--ask-for-approval`）、结构化输出 Schema 文件，以及可选的所属团队。Codex 的 MCP 配置是 TOML（`$CODEX_HOME/config.toml`），由「Codex MCP 与调度前置条件」按真实档案生成，可用 `codex mcp list` 确认。核对细节见 [agent-integration/codex-platform.md](agent-integration/codex-platform.md)。

WorkBuddy、OpenClaw（TAN-11037 中按 issue 原名「OpenClaud」保留）、ChatGPT、反重力、Coze 或其他远端工具可选「外部 Agent（MCP / HTTP）」并绑定一个团队。保存后在连接信息中生成独立密钥。保存时会按团队自动绑定统一 Daxe Memory 记忆连接（见下文），每个 Agent 保留独立来源身份。在支持自定义 Streamable HTTP 和 Bearer 凭据的客户端中添加 `https://你的-Daxe-地址/api/agent-worker/mcp`，Bearer 值使用该 Agent 的密钥。桌面生成的本机 URL 只对同一台机器可达。云端客户端需要能访问部署后的 HTTPS 地址，具体取决于产品版本和连接器的认证能力。只支持 HTTP 工具的客户端可使用下文的 REST 接口。密钥可以轮换和撤销。

### OpenClaud / OpenClaw 可选配置（TAN-11037）

平台 ID 与展示名继续保留 issue 指定的「OpenClaud」；核对到的官方发行版为 OpenClaw（官方入口 docs.openclaw.ai，npm 包 `openclaw`）。添加 Agent 时可选配置 MCP 服务器名（默认 `daxe`）与 Daxe MCP 通道：

- **Worker 桥（推荐）**：`/api/agent-worker/mcp`，Bearer 使用绑定 Agent 的 Worker 密钥，团队记忆/派单按该团队隔离；
- **原生用户作用域**：`/api/mcp`，使用用户 MCP 凭据，团队隔离较弱。

Daxe 只生成 `openclaw mcp set <name> '{...}'` 与 `openclaw mcp doctor <name> --probe` 命令，不自动改动 OpenClaw 网关。OpenClaw 对 `headers.Authorization` 中环境变量占位符的展开尚未取得实连证据，档案与表单均标注「未验证」；不要把一次性明文令牌写进 `~/.openclaw/openclaw.json`。周期同步、目标分析、事项 CRUD、跨平台派单、结果回写的真实实现与边界见 [agent-integration/openclaw-platform.md](agent-integration/openclaw-platform.md)。

豆包（Doubao）没有本机 CLI，只能按平台两种形态接：桌面「技能·连接器 → 新建自定义连接器」填 HTTP 地址与 `Authorization` 头（仅本机可用，Daxe 不会主动唤醒它）；或火山方舟 Ark 的 Managed Agent / Responses（MCP 在云端执行，必须公网 HTTPS，凭据走 Vaults 或请求头）。事项增删改查与派单在 `/api/mcp`，认领与结果回写在 `/api/agent-worker/mcp`，两条入口要分别配置。详见 [agent-integration/doubao.md](agent-integration/doubao.md)。

## 任务规则

- 「关闭」停止领取新任务。「仅指派」处理已指派给该 Agent 的事项。
- 「按标签领取」允许 Agent 接手未指派、命中至少一个所选标签的事项，也接受明确指派。选择标签时使用标签 ID，同名标签可以按所属团队区分。
- 处理顺序为明确负责人、已启用的项目默认 Agent、标签规则、全部可处理事项。项目和 Agent 的暂停开关继续生效。只领取未归档且阻塞依赖已结束的待办。
- 本机任务在「自动派单 → 立即扫描一次」触发。设置服务端 `DAEX_DISPATCH_LOOP=1` 并重启可定时扫描。本机运行和手动审批共用运行服务。
- 外部 Agent 调用 `claim_issue`；应用不会主动唤醒外部桌面客户端。领取后按返回的 `leaseUntil` 续租（默认 60 秒），执行后报告。可在外部平台用支持周期执行的工作流主动拉取。
- 一个事项同一时间只有一条有效运行。报告成功后写评论并进入「待审核」，待人工验收。失败或租约过期进入现有退避流程，超过次数后打 `needs-human`。

| MCP 工具 | REST POST（前缀 `/api/agent-worker`） | 参数 |
|---|---|---|
| `claim_issue` | `/claim` | 无；无合适事项时返回 `task: null` |
| `renew_issue_lease` | `/heartbeat` | `runId` |
| `report_issue_result` | `/report` | `runId`、`outcome`（`succeeded` / `failed`）、`summary` |
| `search_team_memory` | `/memory/search` | `query`、可选 `limit` |
| `save_team_memory` | `/memory/remember` | `content` |

## 按目标分析并增删改查事项

调度 Agent 除了认领单条事项，还可以按目标做一轮分析并直接增删改查。工具：`plan_issue_dispatch`（生成/回放计划）、`get_dispatch_plan`、`apply_dispatch_plan`、`archive_issue`、`restore_issue`、`delete_issue_permanently`。计划会记录筛选依据（阻塞、重复、已完成、归档、在途各自的原因）与逐项应用结果；同一份计划重复提交不会重复建单。移除默认是归档且可恢复，永久删除需要计划内声明、应用时确认，并要求角色的 `issue.delete` 权限。

输入字段、出局原因、去重与冲突重算的完整约定见 [调度计划](dispatch-plan.md)。

## Daxe Memory

记忆条目和检索索引保存在 Daxe 的 SQLite 数据库。默认通过 FTS5 检索。可在记忆库中单独配置向量和推演模型。启用外部模型前，请确认其数据处理范围。

使用 MCP 工具 `get_memory_status` 检查引擎，正常时返回 `engine: "sqlite-fts5"`。设置服务端环境变量 `DAEX_MEMORY_INJECT_CONTEXT=1` 可以开启事项执行前的上下文检索。原生客户端钩子依据绑定与授权独立工作。

客户端受管脚本为 `daxe-memory.mjs`，同目录的 `daxe-memory.json` 只保存本机访问端口和临时令牌，禁止分享或提交。

## Agent 团队记忆连接（TAN-11026）

添加智能体时，Daxe 在 `agent_memory_connections` 记录团队或个人绑定，按团队、项目与授权限制读写。

- **按团队授权**：管理接口用 `team.read`（查看）/`settings.update`（绑定、检测、停用、重连）鉴权；Worker 凭据只能带自己 Agent 的 `teamId`。绑定始终与 `agents.team_id` 核对，团队漂移后旧绑定立即失效，跨团队工作区互不可见。
- 每个智能体有独立来源身份，可以追溯记忆来源。
- 智能体使用 Daxe MCP 凭据或 Worker 密钥，按授权访问记忆。
- **查询 / 写入**：MCP `search_team_memory`、`save_team_memory`，REST `POST /api/agent-worker/memory/search`、`/api/agent-worker/memory/remember`，团队页 `POST /api/agent-memory/search`、`/api/agent-memory/remember`。

| 管理接口（前缀 `/api/agents/:id/memory`） | 作用 |
|---|---|
| `GET` | 查看绑定、工作区、状态、独立来源身份与最近检测结论 |
| `POST /bind` | 按当前团队绑定（幂等；不自动恢复停用状态） |
| `POST /check` | 真实探测该团队 Daxe Memory 工作区连通性，结果落库 |
| `POST /disconnect` | 停用：所有记忆读写入口立即被拒绝 |
| `POST /reconnect` | 重连：校验团队未漂移后恢复访问 |

停用绑定后，REST 与 MCP 拒绝该智能体的后续记忆访问。

检查结果记录在 `lastCheck.status`。权限错误需要重新检查授权，超时可以重试。

DSH（DeepSeek Harness）0.2.2-rc.5 走原生 `dsh-mcp-client`（cordis patch，`streamable-http` + Bearer 环境变量引用），
不读通用 `mcpServers` JSON；工作目录取进程 cwd，prompt 走 stdin，续接用 `--session-id`。
真实平台核对、权限、失败恢复与未验证项见 [DSH 平台适配核对](agent-integration/dsh-platform.md)。

### 记忆作用域、同意与删除反馈（TAN-11076）

在 TAN-11026 的团队工作区之上，长期记忆按 **团队 → workspace、用户 + 项目 → session** 分区；`连接` 只记录来源身份与回执，不参与分区，也不改写 [TAN-11056 的原会话标识](acceptance/TAN-11056-connections.md)。因此同一用户/团队/项目的不同设备可以互读，换项目或换团队则不可见。

| 管理接口（前缀 `/api/agents/:id/memory`） | 作用 |
|---|---|
| `POST /scope` | 设置 `userId` / `projectId` / `connectionId` / `writePolicy` / `retentionDays`；项目必须属于当前团队，连接必须属于该 Agent |
| `POST /consent` | `{"granted": false}` 撤回同意，读写立即拒绝；重新 `true` 恢复 |
| `POST /retention` | 设置保留天数（1–3650），返回带保留策略的回执 |
| `POST /disconnect` / `POST /reconnect` | 停用/重连，兼容原返回字段并附加 `receipt` |
| `POST /delete` | 删除该作用域的长期记忆 session，返回 `receipt`、被删 `session`，不动原会话连接 |
| `GET /feedback` | 查看同意、写入、保留、停用、重连、删除等反馈与回执 |

Worker 的 `/api/agent-worker/memory/search` 与 `/memory/remember`（以及 MCP 同名工具）沿用绑定中的作用域；请求里显式传 `projectId` / `connectionId` 时须与绑定一致，否则返回 `403` + `details.kind = project-mismatch / connection-mismatch`。写入成功后返回 `receipt` 和 `policy`。团队级 `/api/agent-memory/search` / `remember` 可选传 `projectId`，按当前登录用户分区。

撤回同意返回 `consent-required`，只读策略返回 `read-only`，停用返回 `disconnected`；三种情况都不会向 Daxe Memory 发出新请求。删除回执会记录 `upstreamSessionUntouched = true`，表示 C01 的 `agent_connections` 与上游会话 ID 未被替换。真实 Daxe Memory 托管服务的删除语义仍需在有凭据的环境复验，本地验收使用本机假 HTTP 服务。

### DeepSeek SuperAgent（TAN-11038）

SuperAgent 走 orchestrator 管理 API 异步投递（`POST /orchestrator/api/intake`）并轮询 ticket 回传；管理 API 只支持本机回环与同源头请求。添加 Agent 时可选填写管理 API 地址、chatId、actorId、DSH profile 与团队。MCP 使用 DSH 原生 `@deepseek-ai/dsh-mcp-client` 的 cordis patch（`streamable-http` + Bearer 环境变量），不伪装成平台原生设置界面；REST 桥接暂不支持。绑定团队后即可用同一团队 Daxe Memory 与 Daxe 调度能力（周期同步、目标分析、事项增删改查、跨平台派单、结果回写），但这些归属 Daxe 而非 SuperAgent 原生能力。本机实例 setup 未完成时 trigger 只入队、不产生 ticket 与结果回传，档案与文档保留该阻塞；详见 [agent-integration/superagent-platform.md](agent-integration/superagent-platform.md)。




### 内置 SQLite 记忆增强：向量混合检索与轻量 Deriver（TAN-11225）

`SqliteMemoryBackend`（TAN-11224）可叠加两个可选能力，均默认静默降级、不阻塞 HTTP 主流程：

- **Float32 向量混合检索**：写入新记忆后进入低优先级单并发队列，调用 OpenAI 兼容 `POST {baseUrl}/embeddings`，以 `Float32Array` 原始字节存入 `memory_embeddings.vector_blob`（1536 维 6144 字节）。`search()` 同步跑 FTS5 Top-K（按 BM25 × 时间衰减重排），有向量索引时再算进程内余弦 Top-K，并同时召回 `memory_derivations` 中 `confidence >= 0.6` 的结论，最后用 RRF（`1/(60+rank)`）融合去重。查询向量超时默认 1.5s，无配置/接口失败时仅返回 FTS5 结果，不抛错。
- **事件驱动 Deriver**：默认 `enabled = true`、`batchThreshold = 15`、`cooldownMs = 600000`（10 分钟）、单次 LLM 超时 30s、单次提示词默认上限 8000 字符；只在新写入达到阈值时调度，冷却期内是单个 unref 一次性定时器，闲置无轮询。调用 OpenAI 兼容 `POST {baseUrl}/chat/completions` 提炼 `fact | preference | convention | conclusion` JSON 数组，按主题/规范化摘要去重覆盖，并写入 `memory_derivation_fts`、`memory_derivation_embeddings` 参与检索。失败记录指数退避；`enabled: false` 时零外部调用；可调用 `backend.deriveNow(teamId, scope)` 手动立即触发。
- **配置**：显式环境变量为 `DAEX_MEMORY_EMBEDDING_BASE_URL` / `_API_KEY` / `_MODEL`（兼容别名 `DAEX_EMBEDDING_*`），以及 `DAEX_MEMORY_DERIVER_ENABLED` / `_BASE_URL` / `_API_KEY` / `_MODEL` / `_BATCH_THRESHOLD` / `_COOLDOWN_MS`；Deriver 未单独配置 baseUrl/API key 时可复用 Embedding 或 `DAEX_MEMORY_AI_*` 的配置（仍需指定快模型名）。启动层用 `sqliteMemoryOptionsFromEnv(env)` 传入 `new SqliteMemoryBackend(handle, options)`；测试/已有模型网关可直接注入 `embedding.embed` 与 `deriver.llm` 函数。
- **运维**：`backend.flush()` 等待后台向量写入与已入队推演，`backend.embeddingStats()` 可观测队列，`backend.close()` 清理一次性定时器；`forget()` 会同时清理该作用域的推演结论、FTS5、向量与推演台账。

使用 `GET /api/agent-memory/engine-config` 读取内置配置。保存配置需要团队设置权限，密钥由保险库管理。
