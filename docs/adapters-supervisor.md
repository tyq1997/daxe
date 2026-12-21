# AgentAdapter 与进程监管器

> 代码：`packages/adapters/src/types.ts`、`supervisor.ts`；协议事件：`packages/protocol/src/run-events.ts`。

## 1. 契约

`AgentAdapter`：

```ts
interface AgentAdapter {
  id: string;
  name: string;
  detect(): Promise<boolean>;
  capabilities(): { streaming: boolean; toolCalls: boolean; resumable: boolean };
  start(input: AgentRunInput): Promise<{ exitCode: number | null; signal?: string | null }>;
  cancel(runId: string): Promise<void>;
  resume(runId: string, lastEventId: number, input: AgentRunInput): Promise<AgentRunResult>;
}
```

适配器只负责 `start`/`emit`；`id`、`seq`、`at` 由 supervisor 统一生成，保证重放顺序。

## 2. 事件

`RunEvent` 八类：`status / text / tool_call / tool_result / usage / artifact / error / done`。
`run_events` 表存 `id/run_id/seq/type/payload/created_at`，`seq` 在同一 run 内从 1 严格递增。

## 3. 监管器行为

- 并发默认 2；超出排队，输出 `status:queued`。
- 超时：默认 5 分钟，写 `error{code:adapter_exit|timeout}` + `done`。
- 取消：排队中直接 `done`；运行中 abort + `adapter.cancel`（CLI 走进程树）。
- 心跳：适配器调用 `input.heartbeat()` 或产生事件会刷新 lastSeen；超过 3 个心跳周期无活动按 timeout 处理。
- 进程树：Windows `taskkill /pid <pid> /T /F`；POSIX `SIGKILL` 进程组。
- 优雅停机：`await supervisor.close()` 先 abort 全部 active/queued，等待每个 execute 写完 `done` 后再关闭 SQLite store；不可再 submit。
- SQLite 存储：`SqliteRunEventStore` 使用 Node 内置 `node:sqlite`；因此根 `engines.node` 收紧为 `>=22.13`（22.5–22.12 需要 `--experimental-sqlite` 且未作为支持基线）。

## 4. close 语义（重要）

`close()` 返回 Promise：

- 置 `stopped`，拒绝新 submit；
- queued job 立即写 `status:canceled` + `done` 并 resolve；
- active job abort + `adapter.cancel`，等待 execute 的 finally/done 落库后才关闭 store；
- 重复调用返回同一个 Promise，避免重复 close。

## 5. resume 语义（重要）

本实现只支持**同进程断线重连**：

- 若 `runId` 仍在 queued/running，`supervisor.resume(runId, lastEventId)` 返回**原 outcome**，不会创建新 job、不会第二次调用 `adapter.start`；客户端用 `replay(runId, afterSeq)` 补齐事件。
- 若 run 已结束、或 supervisor 进程重启（内存 `known/outcomes` 为空），`resume` 返回 `run 不在运行中，无法断线重连`。
- 跨进程恢复需要宿主从 `runs`/`run_events` 重建 `RunRequest` 后重新 `submit`；本包不隐式猜测/重复启动。

## 6. 快速使用

```ts
const supervisor = new AgentSupervisor({
  adapters: [new CliAgentAdapter('codex', 'Codex', { command: 'codex', args: ['exec'] })],
  concurrency: 2,
  store: new SqliteRunEventStore('/path/daex.db'),
});

const outcome = await supervisor.submit({ runId, adapterId: 'codex', prompt });
const events = supervisor.replay(runId, lastEventId);
```

## 7. 未实现/边界

- 未接 Fastify HTTP/SSE 路由；本包只提供 supervisor + store，M2 后续接入。
- 跨进程恢复未自动实现（见 §4）。
- Windows 进程树 kill 代码已实现，CI 在 Linux；Windows 实机需补跑。
