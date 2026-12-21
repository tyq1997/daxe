# 2 · Codex CLI 接入

OpenAI Codex CLI，`--json` 输出按行 JSON 事件。

## 安装与登录

```bash
npm i -g @openai/codex      # 或官方安装方式
codex login                 # 浏览器 OAuth
codex --version
```

```ts
import { CodexAdapter } from '@daex/adapters';
const adapter = new CodexAdapter({ cwd: process.cwd() });
console.log(await adapter.detect());
```

默认命令：`codex exec --json --skip-git-repo-check -C <cwd> --sandbox read-only -c approval_policy=never -`。
**prompt 走 stdin**（不进命令行）。

> `codex exec` 在 0.173.0 **不接受** `--ask-for-approval`（实测 `unexpected argument`），
> 审批策略只能通过配置覆盖 `-c approval_policy=<值>` 生效；适配器已自动转换。
> 平台核对细节见 [codex-platform.md](codex-platform.md)。

## 运行一轮

```ts
const outcome = await supervisor.submit({
  runId,
  adapterId: 'codex',
  prompt: '只读检查本仓库有没有明显类型错误',
});
```

## 选项

| 选项        | 默认            | 说明                                                   |
| ----------- | --------------- | ------------------------------------------------------ |
| `binary`    | `codex`         | 可执行文件（`codex.cmd` 自动经 `cmd.exe`）             |
| `cwd`       | `process.cwd()` | 工作目录                                               |
| `model`     | CLI 默认        | `--model`                                              |
| `sandbox`   | `read-only`     | `read-only` / `workspace-write` / `danger-full-access` |
| `approval`  | `never`         | `untrusted` / `on-failure` / `on-request` / `never`，落成 `-c approval_policy=` |
| `outputSchema` | 无           | `--output-schema <FILE>`：约束最终答复的 JSON Schema   |
| `lastMessageFile` | 无        | `-o/--output-last-message <FILE>`：最后一条消息落盘     |
| `extraArgs` | `[]`            | 追加参数                                               |

## 结构化输出

- `--json`（默认开启）：逐行 JSONL 事件流，映射见下表；
- `--output-schema <FILE>`：只约束**最终答复**的形状，不改变事件流；
- `-o/--output-last-message <FILE>`：把最后一条消息写入文件，便于后续解析。

## MCP 配置

Codex 只读 TOML（`$CODEX_HOME/config.toml`），不读 `mcpServers` JSON：

```toml
[mcp_servers.daxe]
url = "http://127.0.0.1:5181/api/mcp"
bearer_token_env_var = "DAEX_MCP_TOKEN"
```

等价命令：`codex mcp add daxe --url http://127.0.0.1:5181/api/mcp --bearer-token-env-var DAEX_MCP_TOKEN`。
Daxe 侧会自动生成这两份内容（`GET /api/agents/:id/codex-profile`）。

## 事件映射

| Codex JSONL                                    | daxe                                        |
| ---------------------------------------------- | ------------------------------------------- |
| `item.completed` + `agent_message`             | `text`                                      |
| `item.started/completed` + `command_execution` | `tool_call` / `tool_result`                 |
| `turn.completed` + `usage`                     | `usage`                                     |
| `turn.failed` / `error`                        | `error`（AUTH / QUOTA / NETWORK / SANDBOX） |

## 排错

| 现象               | 处理                                                |
| ------------------ | --------------------------------------------------- |
| `未登录或凭据失效` | `codex login` 后重试                                |
| `sandbox 拒绝写入` | 改 `sandbox: 'workspace-write'` 或换目录            |
| Windows `EINVAL`   | 使用 `codex.cmd`；适配器已自动 shell/PATHEXT 解析   |
| 最后一行事件丢失   | 已在 close 时 flush 无尾换行，仍丢请升级到 ≥ v0.1.0 |
