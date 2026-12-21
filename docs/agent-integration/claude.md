# 3 · Claude Code 接入

Anthropic Claude Code CLI，`stream-json` 流式输出。

## 安装与登录

```bash
npm i -g @anthropic-ai/claude-code
claude login
claude --version
```

```ts
import { ClaudeCodeAdapter } from '@daex/adapters';
const adapter = new ClaudeCodeAdapter({ cwd: process.cwd() });
console.log(await adapter.detect());
```

默认命令：`claude -p --output-format stream-json --verbose`（prompt 也走 stdin）。

## 运行一轮

```ts
const outcome = await supervisor.submit({
  runId,
  adapterId: 'claude',
  prompt: '只读列出会阻塞启动的三个风险点',
});
```

## 选项

| 选项             | 默认     | 说明                                                     |
| ---------------- | -------- | -------------------------------------------------------- |
| `command`        | `claude` | 可执行文件                                               |
| `model`          | CLI 默认 | `--model`                                                |
| `allowedTools`   | 空       | `--allowedTools a,b,c`，限制可用工具                     |
| `permissionMode` | CLI 默认 | `default` / `acceptEdits` / `bypassPermissions` / `plan` |
| `maxTurns`       | 空       | `--max-turns N`，防止无限循环                            |
| `cwd` / `env`    | 继承     | 工作目录与环境                                           |

## 事件映射

| stream-json      | daxe          |
| ---------------- | ------------- |
| `assistant` 文本 | `text`        |
| `tool_use`       | `tool_call`   |
| `tool_result`    | `tool_result` |
| `result` + usage | `usage`       |
| `error`          | `error`       |

## 会话续接

适配器记住 `session_id`，`adapter.resume()` 时加 `--resume <session_id>`。

注意：`AgentSupervisor` **尚未转发** `adapter.resume`。需要续接时直接调适配器：

```ts
const events: RunEventInput[] = [];
await adapter.resume(runId, lastSeq, {
  runId,
  prompt: '继续',
  signal: new AbortController().signal,
  emit: (event) => events.push(event),
  heartbeat: () => {},
});
```

`session_id` 只存在当前适配器实例内；进程重启需重新开新会话。

## 排错

| 现象                   | 处理                                                     |
| ---------------------- | -------------------------------------------------------- |
| `CLAUDE_NOT_LOGGED_IN` | `claude login`                                           |
| `CLAUDE_PARSE`         | 有无法解析的行（版本差异）；升级 CLI 或提 issue 附原始行 |
| 工具被拒               | 检查 `allowedTools` 与 `permissionMode`                  |
| Windows `.cmd`         | 适配器已识别 `.cmd/.bat` 并走 shell                      |
