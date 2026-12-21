# WorkBuddy 与自定义 CLI 接入

> 代码：`packages/adapters/src/custom-cli.ts`（通用）、`packages/adapters/src/workbuddy.ts`（预置）。
> 本页结论同样用于 Linear TAN-9845 的验收「WorkBuddy 能力结论」。
>
> TAN-11059 补充：本页结论只针对 **WorkBuddy 桌面端 5.11.3**。官方另有独立的
> **WorkBuddy Code CLI HTTP Beta**（`codebuddy --serve`，REST `/api/v1/*` + ACP `/api/v1/acp` + Jobs，
> 详见 https://www.workbuddy.cn/docs/cli/http-api）；本机未安装 `codebuddy`，真实连通仍为阻塞。
> 可注入契约与 mock 测试见 `packages/adapters/src/workbuddy-http.ts` 与验收报告
> `docs/acceptance/TAN-11059-workbuddy.md`。

> TAN-11085 补充：本页的桌面端与 Code CLI Beta 结论不等于 **WorkBuddy 开放平台（云）**。
> 云侧是独立 OAuth 2.1 + Open API（`https://open.workbuddy.cn/docs/openapi`），
> 桌面扫码登录只是用户登录桌面端，**不等价于第三方应用授权**。
> 云任务与 PC 助理必须在界面上分开显示；PC localassistant 接口不能指定历史会话 ID。
> 实现、注入接口和隔离回归见 `apps/server/src/modules/workbuddy-cloud/` 与
> `docs/acceptance/TAN-11085-workbuddy-cloud-contract.md`。
>
> 返修补充：`POST /api/workbuddy-cloud/accounts` 在校验 `agentId` 可见性后，
> 通过公开的 `AgentConnectionService.bind()` 同步建立 `platformId=workbuddy-cloud` 的连接，
> `sessionKey=cloud:account:{accountRef}`，并把 `connectionId` 回写凭据引用；
> 绑定失败或绑定后凭据读写失败时，凭据与连接一并补偿回滚，可重试且不留孤儿账号。
> 用户标签（1..120 字）保存在凭据记录并在账号视图回显，保险库条目名只用内部 UUID 标识；
> 已有引用轮换失败会直接报错，不会静默新建第二个引用。后续 `/oauth/authorize`、
> `/oauth/callback`、`/tasks` 均以这条连接为可见性边界，无需也不允许手工写 `agent_connections`。
>
> 复审补充：ACP SSE 解析按标准处理 LF/CRLF/CR、跨网络分块、多行 `data` 与 UTF-8 分块；
> `session/prompt` 的 `stopReason` 只有 `end_turn` 算正常完成，`cancelled`/`canceled` 为取消，
> `refusal`、`max_tokens`、`max_turn_requests` 与未知原因分别映射明确错误，
> 错误详情保留原 `stopReason` 与已收到的部分输出，不再把失败显示成成功。
>
> 第四轮补充：官方「查询云端任务」的 `expire_at` 是非必填字段。`continueTask()` 在同一条
> `GET /openapi/v2/tasks/{task_id}` 已校验响应中成对取得 `link` 与 `token`，到期时间缺失时
> 照常建连；只有明确过期或 ACP 返回 401 时才按 `task_id` 重新取票据并重试一次。
> token 与 link 只在内部传递，不进入对外任务视图或续接结果。

## 1. WorkBuddy 结论：**桌面端不可用，需人工桥接**

| 项 | 结论 |
| --- | --- |
| 公开 CLI | ❌ 没有面向本机免交互调用的官方 CLI |
| 公开 HTTP API | ❌ 未提供可用的开放接口（需账号侧授权，非本机可完成） |
| 自动化接入 | ⚠️ **手动桥接**：由用户自备一个 CLI shim（或本地转发脚本），再用本页的 custom-cli 配置接入 |
| 已提供 | `WORKBUDDY_PRESET`（命令模板 + JSONL 映射）与 `probeWorkBuddy()`（返回 `available / unavailable / manual`） |

`probeWorkBuddy()` 在未安装 CLI 时返回：

```json
{ "verdict": "manual", "detail": "未检测到 workbuddy CLI（桌面端 5.11.3 无公开 CLI）：本机执行属手动桥接，需自备 shim；官方接入请用 MCP（~/.workbuddy/mcp.json）与自动化，见 docs/agent-integration/workbuddy-platform.md" }
```

## 2. 自定义 CLI 配置

```ts
import { CustomCliAdapter } from '@daex/adapters';

const adapter = new CustomCliAdapter({
  id: 'my-agent',
  name: '我的 CLI',
  command: 'node',                 // win32 裸命令会按 PATHEXT 解析 .cmd/.bat
  args: ['script.mjs'],            // 可含 {{prompt}}；不含则 prompt 走 stdin
  cwd: process.cwd(),
  env: { MY_FLAG: '1' },
  timeoutMs: 10 * 60_000,
  output: 'jsonl',                 // 'text' | 'jsonl'
  mapping: {
    'message.content': 'text',
    'tool.name': 'tool_call',
    'usage.input_tokens': 'usage',
    error: 'error',
  },
});
```

字段说明：

| 字段 | 说明 |
| --- | --- |
| `command` / `args` | 命令模板；`{{prompt}}` 占位符会被替换 |
| `promptViaStdin` | 默认 `true`（args 无占位符时）；prompt 写入 stdin，不进入命令行 |
| `output` | `text` 逐行输出 text 事件；`jsonl` 每行 JSON 按 `mapping` 映射 |
| `mapping` | 点路径 → RunEvent 类型；支持 `status/text/tool_call/tool_result/usage/artifact/error/done` |
| `timeoutMs` | 超时会杀进程树并产生 `TIMEOUT` 事件 |
| `detectArgs` | 探测命令参数，默认 `--version` |

## 3. 示例：用 `node -e` 当自定义 agent（验收 1）

```ts
const adapter = new CustomCliAdapter({
  id: 'node-e',
  name: 'node -e demo',
  command: process.execPath,
  args: ['-e', 'console.log(JSON.stringify({ message: { content: "hi" } }))'],
  output: 'jsonl',
  mapping: { 'message.content': 'text' },
});
```

实测（部署机 Linux，Node 22）：

```
EXIT=0
EVENTS=[{"type":"text","payload":{"text":"hi from node -e"}},
        {"type":"usage","payload":{"inputTokens":11,"outputTokens":0}}]
```

## 4. 映射配置错误（验收 2）

非法配置在构造期就抛 `CustomCliConfigError`，消息可直接给用户看：

| 配置 | 报错 |
| --- | --- |
| `{"message.content": "nope"}` | `映射配置错误：字段 "message.content" 的事件类型 "nope" 不受支持；可选：status / text / tool_call / tool_result / usage / artifact / error / done` |
| `{"  ": "text"}` | `映射配置错误：字段路径不能为空` |
| `id: ""` | `配置错误：id 不能为空` |

## 5. Windows 与安全

- `.cmd/.bat` 通过 `cmd.exe /d /s /c` + 逐参数引号转义启动，不使用 `shell: true`；
- 裸命令（`node`、`workbuddy`）在 win32 用 `where` 按 PATHEXT 解析真实路径；
- prompt 默认走 stdin，避免 `& | " >` 注入。

## 6. 未验证

- 真实 WorkBuddy 桌面端 5.11.3 已安装，但**没有公开 CLI**；`available` 分支只在用户提供 shim 时才可能命中，本轮仍只做代码路径覆盖（mock detect）。平台侧 MCP/自动化核对见 [workbuddy-platform.md](workbuddy-platform.md)；
- 真实子进程 kill 的残留检查在沙箱内不可执行，取消链路为单元级验证。

## Windows 桌面原生会话

在「智能体 → 添加智能体」选择 WorkBuddy 即可检查当前 Windows 用户的 CLI 授权。首次点击「安装并扫码登录」会将腾讯官方 CLI 安装到 Daxe 的用户目录并打开国内站授权。已安装的官方 CLI 会被复用。已登录后再次打开表单可以直接看到登录状态。

未完成自动授权时，点击「打开 WorkBuddy CLI」，在终端选 `Log in via Chinese Site` 并按 Enter，按网页提示扫码。已进入交互界面时可先输入 `/login`。

本机 Daxe 通过腾讯官方完整 CLI 的 ACP 标准输入输出接口发送消息。安装包为 `@tencent-ai/codebuddy-code`，本地安装前缀为 `%LOCALAPPDATA%/Daxe/bridges/workbuddy/official-cli`。交互登录和 Daxe 子进程使用同一 Windows 用户，`CODEBUDDY_CONFIG_DIR` 与 `WORKBUDDY_CONFIG_DIR` 均指向该用户的 `.workbuddy`。

在 Daxe 数据库所在目录的 `workbuddy-desktop.json` 中绑定 `agentId` 和 WorkBuddy 账号 `userId`。会话列表按账号、智能体及授权目录过滤。打开桌面已有任务时，Daxe 按原始目录和完整 ID 调用 `session/load`。模型和推理档位来自当前会话的 `configOptions`，每轮选择由 `session/set_config_option` 回读确认，再用 `session/prompt` 投递。CLI 返回错误时在会话页显示错误。

已绑定桌面账号时，在 Daxe 的 WorkBuddy 会话页点击「新建双向会话」，WorkBuddy 会打开新任务输入框。发送首条消息之后，回到 Daxe 选择刚出现的桌面任务。如果桌面端未能自动打开输入框，按 Daxe 提示点击「新建任务」。Daxe 使用该任务的原始 ID 续聊。若已有多条新任务，Daxe 会列出它们供选择。WorkBuddy 桌面页已打开该任务时，切换到另一个任务再切回，可以看到 Daxe 保存的新消息。

选择「新建会话」可直接在 Daxe 开始。它调用 ACP `session/new`，产生的原会话可在 Daxe 中继续。WorkBuddy 5.11.3 的桌面任务列表不会自动收录 CLI 会话。Daxe 会在列表上标明会话来源。
