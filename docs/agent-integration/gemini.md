# 4 · Gemini CLI 接入

Google Gemini CLI，`--output-format json`。

## 安装与登录

```bash
npm i -g @google/gemini-cli
gemini                 # 首次交互完成 OAuth
gemini --version
```

无浏览器环境可用 API Key：

```bash
export GEMINI_API_KEY=...
```

```ts
import { GeminiCliAdapter } from '@daex/adapters';
const adapter = new GeminiCliAdapter({ cwd: process.cwd() });
console.log(await adapter.probe());
// { available: true, version: '...', login: 'ok' | 'unknown' | 'not_logged_in' }
```

默认命令：`gemini --output-format json [--model M] [--approval-mode A]`，**prompt 走 stdin**。

## 运行一轮

```ts
const outcome = await supervisor.submit({
  runId,
  adapterId: 'gemini',
  prompt: '只读总结 docs/ 的结构',
});
```

## 选项

| 选项                 | 默认                         | 说明                                  |
| -------------------- | ---------------------------- | ------------------------------------- |
| `bin`                | `gemini` / `DAEX_GEMINI_BIN` | 可执行文件                            |
| `model`              | CLI 默认                     | `--model`                             |
| `approvalMode`       | CLI 默认                     | `default` / `auto_edit` / `yolo`      |
| `includeDirectories` | 空                           | `--include-directories a,b`           |
| `promptViaStdin`     | `true`                       | 关闭则内联 `-p`（含危险字符会被拒绝） |
| `timeoutMs`          | 10 分钟                      | 单轮超时                              |

## 事件映射

| JSON 字段                       | daxe                        |
| ------------------------------- | --------------------------- |
| `response`                      | `text`                      |
| `stats.toolCalls[]`             | `tool_call` + `tool_result` |
| `stats.tokens` / `stats.models` | `usage`                     |
| `error`（即使退出码 0）         | `error`，并标记本轮失败     |

## 登录态说明

- 有 `GEMINI_API_KEY` → `ok`
- 只有 `~/.gemini` 目录 → `unknown`（目录存在不代表已认证），`probe.message` 会提示登录
- 都没有 → `not_logged_in`，运行时报 `GEMINI_NOT_LOGGED_IN`

## 排错

| 现象                   | 处理                                                                  |
| ---------------------- | --------------------------------------------------------------------- |
| `GEMINI_NOT_INSTALLED` | `npm i -g @google/gemini-cli` 或设置 `DAEX_GEMINI_BIN`                |
| `未登录`               | 运行 `gemini` 完成 OAuth，或设置 `GEMINI_API_KEY`                     |
| Windows 起不来         | 适配器按 PATH+PATHEXT 解析 `.cmd` 并走 `cmd.exe /d /s /c`，无需手动改 |
| `--resume` 报错        | Gemini CLI 无稳定 resume；重新 submit 新 run                          |
