# ADR-0003：AgentAdapter 契约

- 状态：Accepted
- 日期：2026-11-25
- 决策人：daxe M0-7

## 背景

daxe 要接入多种外部智能体/模型（不同厂商、不同传输、可能本地进程或远端 HTTP）。如果编排层直接依赖某家 SDK：

- 新增一家要改核心代码；
- 能力/生命周期/错误语义各写一套；
- 无法做统一的超时、重试、审计与替换。

当前仓库已在 `packages/adapters` 定义 `AgentAdapter` 与 `AdapterRegistry`，但还没有运行时实现。

## 选项

| 方案                                 | 优点                     | 代价                         |
| ------------------------------------ | ------------------------ | ---------------------------- |
| A. 每个厂商直接写在 server 路由里    | 起步快                   | 核心被厂商污染，无法统一治理 |
| B. 统一 `AgentAdapter` 契约 + 注册表 | 可插拔、可测试、能力路由 | 需要契约与 conformance 测试  |
| C. 独立 agent 进程 + 消息总线        | 隔离最好                 | M0/M1 过重，运维复杂         |

## 决策

采用 **B**，契约放在 `packages/adapters`，运行时装配放在 `apps/server`：

```ts
interface AgentAdapter {
  readonly descriptor: AgentDescriptor; // id/name/capabilities
  start(): Promise<void>;
  stop(): Promise<void>;
}
```

- `AdapterRegistry` 只负责注册/查询；生命周期由 server 的编排层统一调用 `start/stop`。
- 适配器实现可以是：进程内（本地模型/规则）、子进程（CLI agent）、HTTP/SSE（远端）。
- 统一错误语义：`timeout` / `unavailable` / `unauthorized` / `invalid_request` / `internal`；编排层据此重试或降级。
- 能力路由：按 `descriptor.capabilities` 选择适配器，不在调用方硬编码厂商名。
- 适配器不得直接读密钥或 SQLite；需要时通过注入的 `SecretVault`/`TaskRepository` 接口。
- 新适配器必须带 conformance 测试（启动/停止/成功/超时/错误映射），不要求真实外网。

## 后果

- 正面：新增厂商只加 adapter + 注册配置；核心编排稳定；可替换/灰度。
- 负面：多一层抽象；需要维护契约版本（`PROTOCOL_VERSION`）与适配器测试。
- 约束：`packages/adapters` 不依赖 `apps/server`；MCP 工具调用走 ADR-0005 控制面，不塞进 adapter 私有实现。
