# 智能体接入指南

daxe 用 `AgentAdapter` 统一接入不同智能体；`AgentSupervisor` 负责队列、并发、超时、取消与事件持久化。

v0.1.0 提供 **6 类接入**：

| #   | 适配器                      | 类型                  | 需要什么                              | 文档                           |
| --- | --------------------------- | --------------------- | ------------------------------------- | ------------------------------ |
| 1   | **DSH**（DeepSeek Harness） | 本地 CLI，JSONL       | `dsh` 可执行文件                      | [dsh.md](dsh.md) · [平台核对与验收](dsh-platform.md) |
| 2   | **Codex CLI**               | 本地 CLI，JSONL       | `codex`（`codex login`）              | [codex.md](codex.md)           |
| 3   | **Claude Code**             | 本地 CLI，stream-json | `claude`（`claude login`）            | [claude.md](claude.md)         |
| 4   | **Gemini CLI**              | 本地 CLI，JSON        | `gemini`（OAuth 或 `GEMINI_API_KEY`） | [gemini.md](gemini.md)         |
| 5   | **Coze（扣子）Bot**         | 远程 HTTP + SSE       | `botId` + token                       | [coze.md](coze.md)             |
| 6   | **自定义 CLI**              | 任意命令，模板参数    | 你的可执行文件                        | [custom-cli.md](custom-cli.md) |
| 7   | **反重力（Antigravity）**   | 本地 CLI，stream-json | `agy`（Google 账号登录）              | [antigravity.md](antigravity.md) |
| 8   | **Trae（traecli）**         | 本地 CLI，原生 ACP    | `traecli`（`traecli login`）           | [trae.md](trae.md)             |

> 另有 WorkBuddy 适配器，见 [workbuddy.md](workbuddy.md)；平台接入（MCP / 自动化 / 调度）核对见 [workbuddy-platform.md](workbuddy-platform.md)。
> Codex 的平台核对（桌面/CLI 的 MCP 配置、任务触发、结构化输出、调度前提）见 [codex-platform.md](codex-platform.md)。
>
> 扣子平台事实、实测证据与未验证项单独记录在 [coze-platform.md](coze-platform.md)。
>
> 豆包（Doubao）**没有本机适配器**：消费端只能用桌面「自定义连接器」（仅本机生效），
> 可编程端走火山方舟 Ark（要求公网 HTTPS）。两种方式与阻塞见 [doubao.md](doubao.md)。
>
> 反重力的 MCP 是原生 Streamable HTTP，端到端验收受 Google OAuth 登录阻塞，详见 [antigravity.md](antigravity.md)。
>
> TAN-11037：OpenClaud（核对到的官方发行版 OpenClaw）是**外部 Agent / MCP 桥**平台，不是本机 CLI 适配器。
> 平台事实、原生 MCP 配置与未验证项见 [openclaw-platform.md](openclaw-platform.md)。
>
> DeepSeek SuperAgent 的平台核对（异步 intake / ticket 回传、DSH 原生 MCP patch、调度前置与阻塞证据）见 [superagent-platform.md](superagent-platform.md)。

## 通用前置

```bash
pnpm install --frozen-lockfile
pnpm --filter @daex/adapters build   # 生成 dist
```

事件类型（`@daex/protocol`）：`status / text / tool_call / tool_result / usage / artifact / error / done`。

## 最小可运行示例

```ts
import { AgentSupervisor, MemoryRunEventStore } from '@daex/adapters';
import { CodexAdapter } from '@daex/adapters';

const supervisor = new AgentSupervisor({
  adapters: [new CodexAdapter({ cwd: process.cwd() })],
  concurrency: 2,
  store: new MemoryRunEventStore(),
});

const runId = crypto.randomUUID();
const outcome = await supervisor.submit({
  runId,
  adapterId: 'codex',
  prompt: '只读统计本仓库有多少个 TypeScript 文件',
});

for (const event of supervisor.replay(runId, 0)) {
  console.log(event.seq, event.type, event.payload);
}
console.log('exit', outcome.exitCode, 'status', outcome.status);
```

生产建议把 `MemoryRunEventStore` 换成 `SqliteRunEventStore(path)`，事件即可跨请求重放。

## 鉴权与密钥

- 适配器**不读密钥库**：需要 token 的适配器（Coze）由调用方注入；本地 CLI 用它自己的登录态。
- 远程 API 的 Key 请放 daxe 保险库（`/api/keys`），由上层取出后注入适配器，**不要写进仓库或前端**。

## 超时 / 取消 / 并发

| 行为     | 说明                                                                                      |
| -------- | ----------------------------------------------------------------------------------------- |
| 并发     | 默认 2，超出排队并产生 `status:queued`                                                    |
| 超时     | 默认 5 分钟；写 `error{code:timeout}` + `done`                                            |
| 取消     | 运行中 abort → 适配器 `cancel()` → 进程树 kill（Windows `taskkill /T /F`，POSIX 进程组）  |
| 断线重连 | 同进程内 `supervisor.resume(runId, lastSeq)`；跨进程需宿主重建 `RunRequest` 后重新 submit |

## 故障分类速查

| code                       | 含义                  | 处理                         |
| -------------------------- | --------------------- | ---------------------------- |
| `AUTH` / `*_NOT_LOGGED_IN` | CLI 未登录或 Key 失效 | 重新 `login` 或换 Key        |
| `QUOTA` / `rate_limited`   | 配额/限流             | 充值或退避重试               |
| `NETWORK` / `unreachable`  | 出网失败              | 检查代理/DNS                 |
| `SANDBOX`                  | 目录不可写            | 换工作目录或放宽权限         |
| `*_NOT_INSTALLED`          | 可执行文件缺失        | 安装 CLI 或设置 `DAEX_*_BIN` |

## 编写自己的适配器

实现 `AgentAdapter`（见 [adapters-supervisor.md](../adapters-supervisor.md)）：

```ts
export interface AgentAdapter {
  readonly id: string;
  readonly name: string;
  detect(): Promise<boolean>;
  capabilities(): { streaming: boolean; toolCalls: boolean; resumable: boolean };
  start(input: AgentRunInput): Promise<{ exitCode: number | null; signal?: string | null }>;
  cancel(runId: string): Promise<void>;
  resume(runId: string, lastEventId: number, input: AgentRunInput): Promise<AgentRunResult>;
}
```

要点：

1. `emit` 只产业务事件；`id/seq/at` 由 supervisor 生成。
2. 长任务每 10–30s 调 `input.heartbeat()`，否则会被判超时。
3. 非 0 退出码要产出 `error`，supervisor 会补 `done`。
4. Windows 上 `.cmd/.bat` 需经 `cmd.exe /d /s /c`，且**用户 prompt 走 stdin**（避免命令注入）。

## 会话续接（当前实现边界）

`AgentAdapter.resume(runId, lastEventId, input)` 是适配器级能力（DSH 0.2.2-rc.5 拼 `--session-id <id>`，Claude 拼 `--resume <session-id>`），
但 **`AgentSupervisor` 目前不转发**：`supervisor.resume(runId, lastSeq)` 只在 run 仍在内存时返回原 `RunOutcome`，
不会第二次调用 `adapter.start/resume`。

因此：

- **断线重连（不重启进程）**：用 `supervisor.resume(runId, lastSeq)` + `supervisor.replay(runId, lastSeq)` 补齐事件。
- **要真正续接 CLI 会话**：直接调用适配器并自行收集事件：

```ts
const events: RunEventInput[] = [];
await adapter.resume(runId, lastSeq, {
  runId,
  prompt: '继续上一步',
  signal: new AbortController().signal,
  emit: (event) => events.push(event),
  heartbeat: () => {},
});
```

> supervisor 转发 adapter.resume 计划在后续里程碑实现；在此之前不要假设 `supervisor.resume` 会恢复 CLI 会话。
