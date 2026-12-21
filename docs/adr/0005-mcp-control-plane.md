# ADR-0005：MCP 控制面

- 状态：Accepted
- 日期：2026-11-25
- 决策人：daxe M0-7

## 背景

daxe 的智能体需要调用外部工具（文件、搜索、数据库等），MCP（Model Context Protocol）是候选标准。若让每个适配器各自拉起 MCP server、各自持有凭据：

- 无法统一 allowlist/权限/审计；
- 工具描述与调用散落，前端无法展示；
- 一个恶意/失控的 MCP server 可绕过策略。

## 选项

| 方案                       | 优点                     | 代价                          |
| -------------------------- | ------------------------ | ----------------------------- |
| A. 每个 adapter 自己管 MCP | 实现自由                 | 策略/审计无法收敛，重复造轮子 |
| B. server 内置 MCP 控制面  | 统一策略、审计、生命周期 | 需要实现 MCP client/registry  |
| C. 暂不支持 MCP            | 最简单                   | 工具生态缺失，后续返工        |

## 决策

采用 **B：server 内置 MCP 控制面**，M0 只定契约，M1+ 实现。

- MCP server 注册表：`id / transport(stdio|sse) / command|url / capabilities / enabled`。
- 启动：server 按需拉起 stdio 子进程或连接 SSE；统一超时、重启退避、退出清理。
- 权限：每个 agent 只拿到 allowlist 内的 tool；工具调用必须带 `agentId + taskId + tool + args摘要` 审计。
- 凭据：MCP server 的环境变量/密钥从 `SecretVault` 注入（ADR-0004），不写进注册表。
- 前端：只经 server 的 `/api/mcp/*` 查看状态/工具列表；**不直连** MCP，不拿到原始凭据。
- 失败语义：`mcp_unavailable` / `tool_not_allowed` / `tool_timeout` / `tool_error`，由编排层决定降级。
- 版本：MCP 协议版本与 `PROTOCOL_VERSION` 分开记录；不兼容时拒绝启动并提示。

## 后果

- 正面：策略与审计一处收敛；工具可发现/可禁用；适配器不重复实现。
- 负面：控制面本身成为关键路径，需要进程管理与安全测试；MCP 生态仍在演进，需兼容层。
- 约束：不允许 adapter 绕过控制面直接拉 MCP；高危工具（写文件/执行命令）默认禁用，需显式开启。
- 回滚：控制面故障时可整体关闭 MCP，核心聊天/任务功能不受影响。
