# 6 · 自定义 CLI 接入

把你自己的命令行工具接进 daxe：模板参数 + 输出映射，无需改适配器代码。

## 最小配置

```ts
import { CustomCliAdapter } from '@daex/adapters';

const adapter = new CustomCliAdapter({
  id: 'my-agent',
  name: 'My Agent',
  command: 'my-agent', // 或绝对路径；win32 裸命令按 PATHEXT 解析
  args: ['run', '--json'], // 不含 {{prompt}} → prompt 自动走 stdin
  timeoutMs: 300_000,
});
```

带占位符时：

```ts
new CustomCliAdapter({
  id: 'my-agent',
  name: 'My Agent',
  command: 'my-agent',
  args: ['run', '--prompt', '{{prompt}}', '--json'], // 会内联 prompt
  promptViaStdin: false,
});
```

> 安全：prompt 含 `"`、`%`、`^` 时，内联模式会拒绝（Windows `cmd.exe` 无法安全转义）；优先用 stdin。

## 输出解析

默认按 JSONL 启发式解析；字段不同就显式映射：

```ts
new CustomCliAdapter({
  id: 'my-agent',
  name: 'My Agent',
  command: 'my-agent',
  args: ['--stream-json'],
  output: 'jsonl',
  mapping: {
    text: ['message', 'delta', 'content'],
    usage: { input: ['usage', 'prompt_tokens'], output: ['usage', 'completion_tokens'] },
    error: ['error', 'message'],
  },
});
```

`OutputMode`：`text`（整段 stdout 作为 text）/ `json`（整段 JSON）/ `jsonl`（逐行）。

## 探测

默认执行 `<command> --version`；不支持的 CLI 用 `detectArgs` 换成 `['--help']` 等，或实现自定义 `detect`。

## 选项

| 选项             | 默认                                               | 说明                      |
| ---------------- | -------------------------------------------------- | ------------------------- |
| `id` / `name`    | 必填                                               | 在 supervisor 里唯一      |
| `command`        | 必填                                               | 可执行文件                |
| `args`           | `[]`                                               | 支持 `{{prompt}}`         |
| `promptViaStdin` | 有占位符则 false                                   | 建议 true                 |
| `output`         | `jsonl`                                            | `text` / `json` / `jsonl` |
| `mapping`        | 启发式                                             | 字段路径映射              |
| `timeoutMs`      | 5 分钟                                             | —                         |
| `capabilities`   | `{streaming:true,toolCalls:false,resumable:false}` | 按实际声明                |

## 示例：把 shell 脚本接进来

```bash
#!/usr/bin/env bash
# my-agent.sh：读 stdin，逐行输出 {"type":"text","text":"..."}
while IFS= read -r line; do
  printf '{"type":"text","text":"echo: %s"}\n' "$line"
done
```

```ts
new CustomCliAdapter({ id: 'echo', name: 'Echo', command: '/usr/local/bin/my-agent.sh', args: [] });
```

## 排错

| 现象            | 处理                                                  |
| --------------- | ----------------------------------------------------- |
| `not installed` | 命令不在 PATH；用绝对路径                             |
| 无任何事件      | 检查 `output` 与 `mapping`，先手动跑一次命令看 stdout |
| 超时            | 调大 `timeoutMs`，并确保长任务有输出（心跳）          |
| Windows 批处理  | `.cmd/.bat` 自动走 `cmd.exe`；prompt 请走 stdin       |
