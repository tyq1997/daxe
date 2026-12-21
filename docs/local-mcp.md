# Daxe 官方 MCP 本机连接

TAN-10997 提供面向 MCP 客户端的本机入口。桌面版复用内置服务的回环端口，启动后右键系统托盘的 Daxe 图标，选择「复制本机 MCP 地址」，将复制的地址填写到支持 Streamable HTTP 的客户端。剪贴板中只有连接地址。

开发环境可在启动服务前设置 `DAEX_ENABLE_LOCAL_MCP=1`，然后连接 `http://127.0.0.1:5181/api/mcp`，端口以实际配置为准。取桌面服务的地址或直接连接开发服务端口。Web 开发代理目前不会转发用户的 Authorization 请求头。

## 客户端身份

客户端每次 POST 都带 `Authorization: Bearer <accessToken>`。使用当前本机 Daxe 实例签发的用户访问令牌。通过正常登录取得该实例 `POST /api/auth/login` 返回的 `tokens.accessToken`，由客户端的安全凭据配置提供给请求。令牌到期或者会话被撤销后，客户端重新认证。首版复用现有登录流程，客户端授权管理和远程接入由 TAN-10998、TAN-11001 接续。

本机入口检查 TCP 对端、Host 及浏览器 Origin。服务仅接受回环连接和同源浏览器调用。桌面模式自动启用，其他服务部署需要显式开启。安装或升级后使用实际服务地址，避免通过反向代理转发该本机入口。

## 协议与首个只读工具

- 传输为 [MCP Streamable HTTP](https://ts.sdk.modelcontextprotocol.io/server)，POST 支持 JSON 响应。客户端依次协商 `initialize`、发现 `tools/list` 并通过 `tools/call` 调用工具。SDK 处理版本协商、通知和协议错误。
- `get_workspace_info` 返回当前本机 Daxe 用户 ID、显示名称和连接模式。传入 `{"includeTeamCount":true}` 时，额外返回该用户加入的团队数量。结果提供结构化对象和等价的 JSON 文本。
- 端点无常驻 MCP 会话，无需另外占用端口。GET 和 DELETE 返回 405。桌面启动复用现有的动态端口选择和就绪检查。如果启动期间端口被占用，查看启动错误和服务日志，再重新打开 Daxe 取新的地址。退出 Daxe 后连接关闭。重启 Daxe 后，从托盘获取当前地址并重新认证。
- 401 检查访问令牌和登录会话，403 检查 Host、Origin 和访问地址。调用报错时先看 MCP 客户端返回的错误和请求编号。开发服务可设 `LOG_LEVEL=debug`，查看方法类别与状态码。诊断日志不写入请求凭据、工具参数或完整工具返回。
- `/api/agent-worker/mcp` 仍使用独立 Worker 密钥并提供认领、续租、上报和共享记忆。入口及使用方式见 [Agent 调度与记忆](agent-memory-dispatch.md)。

## 核心业务工具（TAN-10999）

除 `get_workspace_info`、`revoke_current_credential` 外，本机 MCP 还注册以下工具，全部复用 Daxe 业务 service（不另建数据源）：

- 团队与成员：`list_teams`、`list_team_members`
- 事项：`search_issues`（分页游标）、`get_issue`、`create_issue`、`update_issue`、`set_issue_state`
- 项目与里程碑：`list_projects`、`get_project`、`create_project`、`update_project`、`list_milestones`、`create_milestone`、`update_milestone`
- 标签与评论：`list_labels`、`set_issue_labels`、`list_comments`、`add_comment`

约定：

- 外部标识统一用团队 key / id、事项 identifier / id、项目 slug / id；服务端解析为内部 ID 后再做资源级授权，跨团队引用返回 `FORBIDDEN` 或 `NOT_FOUND`，不泄漏存在性。
- 写工具接受 `version` 乐观锁，冲突返回 `CONFLICT` 并带期望版本（在 `details` 中）。
- 重试去重：同一凭据下，写工具按 JSON-RPC 请求 id 或 `params._meta.idempotencyKey` 在 10 分钟内回放首次结果，避免网络重试重复建单/重复评论；读工具始终走真实查询。
- 失败结果以 `isError: true` 透出，正文为 `{ code, message, details? }`，不伪装成成功的结构化结果。


## 知识库、Daxe Memory 与认领工具（TAN-11000）

本机 MCP 复用 `/api/agent-worker/mcp` 的业务规则，额外注册：

- 知识库：`list_kb_collections`、`search_kb`、`get_kb_document`。按 `teamId` 与 `kb_collection_acl` 双重过滤；`search_kb` 命中带 `citation`（来源路径、片段与字符偏移）。
- 团队记忆使用 `get_memory_status`、`search_team_memory` 和 `save_team_memory`，分别查询内置引擎状态、检索和写入授权范围内的记忆。
- Agent 认领：`claim_issue`、`renew_issue_lease`、`release_issue_lease`、`report_issue_result`。仅已授权 Agent 凭据可用，绑定唯一团队；复用 DispatcherService 的租约、并发与审计，`report_issue_result` 重复上报幂等（不重复写评论或状态）。`claim_issue` 参数为空对象，回放前会复核旧 run 是否仍由当前 Agent 持有；租约已释放或已结束时旧结果不回放，按新请求重新认领。

工具失败以 `isError: true` 透出，正文为 `{ code, message, details? }`。用户凭据调用认领类工具返回 `FORBIDDEN`，跨团队集合返回 `FORBIDDEN` 或 `NOT_FOUND`，不泄漏数据。

## 验证

`apps/server/src/modules/local-mcp/local-mcp.test.ts` 覆盖连接、能力发现、结构化只读调用、输入校验与会话撤销；`business-tools.test.ts` 覆盖两团队权限、建改关联、幂等去重与版本冲突；`knowledge-tools.test.ts` 覆盖知识库团队隔离与引用、内置记忆状态与 KB 可用、Agent 门禁。认领的并发/续租/幂等/释放回归见 `apps/server/src/modules/dispatcher/dispatcher.test.ts`，Worker 兼容回归见 `apps/server/src/modules/agent-memory/worker.test.ts`。
