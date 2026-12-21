# Trae（`traecli acp serve`）

TAN-11241：字节跳动官方 **TRAE CLI 2.0**（`traecli`）本机接入。它原生支持 ACP
（Agent Client Protocol），Daxe 通过 stdio JSON-RPC 驱动它，并支持原会话续接与动态模型发现。

> TRAE IDE 的登录与 TRAE CLI 的登录**不共享**；只在 IDE 里登录不能代表 `traecli` 已授权。

## 安装与登录

官方文档：<https://docs.trae.cn/cli>（快速开始 / ACP / 命令行参数 / 状态排查）。

```powershell
# Windows
irm https://trae.cn/trae-cli/install.ps1 | iex
traecli login
traecli login status   # 退出码 0 且输出不含登出措辞 = 已登录
traecli --version
```

```bash
# macOS / Linux
sh -c "$(curl -fsSL https://trae.cn/trae-cli/install.sh)"
traecli login             # 或：traecli login --with-trae-pat（PAT）
traecli login status
```

Daxe 的探测口径：

- `traecli --version` 证明已安装，版本号写入 `installedVersion`；
- `traecli login status` 单独判定登录态：
  - 已登录 → health `connected`，文案「Trae CLI 已安装并已登录」；
  - 已安装未登录 → health `unauthenticated`，文案提示运行 `traecli login`；
  - 找不到可执行文件 → health `missing`，附安装提示。

## 路径解析

`resolveTraeExecutable()`（`@daex/adapters`）按以下顺序定位：

1. `TRAECLI_BIN` / `TRAE_CLI_BIN` 显式覆盖；
2. `PATH`：Windows 兼容 `traecli.cmd` / `traecli.exe` / `traex.exe`，macOS / Linux 为 `traecli` / `traex`；
3. 官方安装器落点：
   - Windows `%LOCALAPPDATA%\Programs\TraeCLI\bin`（`traex.exe` / `traecli.cmd`）；
   - macOS / Linux `$TRAECLI_INSTALL_DIR` → `$XDG_BIN_HOME` → `~/.local/bin`。

Web 端本机扫描（`POST /api/agents/detect-installed`，可带 `presetKey: "trae"`）返回
`id: "trae"`、`name: "Trae"`、`status`、`version`、`command`（解析后的路径）和登录引导 `detail`。

## 平台与启动参数

`@daex/core` 平台注册：`id: 'trae'`、`adapterType: 'acp'`、`command: 'traecli'`、
`args: ['acp', 'serve']`、`detectArgs: ['--version']`、`localCli: true`、`adapterImplemented: true`、
`capabilities: { streaming: true, toolCalls: true, resumable: true }`。

- **统一会话**：`apps/server/src/modules/chat/trae-chat.ts` 通过 `initialize` →
  `session/new` / `session/load` → `session/prompt` 收发消息；消息与标题落在
  `native_agent_chat`，出现在 Daxe 统一会话列表。
- **自动化轮巡**：`PatrolExecution.models()` 读取 Trae 动态模型目录；轮次经同一个
  `TraeChat.send()` 执行，流式正文、`tool_call` / `tool_call_update` 进展和 `onAccepted` 都会上报。
- **原会话续接**：`initialize.agentCapabilities.loadSession === true` 时，续接一律用
  `session/load`（发送 `sessionId` + `cwd` + `mcpServers`），不回放历史为新增正文；没有 ID 或
  对方返回不同会话 ID 时直接报错，不伪造会话。
- **权限映射**：
  - `danger-full-access`：启动参数自动追加 `--yolo`（`traecli acp serve --yolo`），
    同时 `session/request_permission` 自动选择 `allow_once`，避免无头执行卡人工审批；
  - 其他权限：不追加 `--yolo`，审批请求返回 `cancelled` 并报错提示需要人工确认；
  - 配置里已显式带 `--yolo` / `--permission-mode` 时不重复注入；全局参数（如 `--profile`）保留在
    `acp serve` 之前。
  - 轮巡派单默认权限是 `danger-full-access`，因此无人值守无需弹审批。
- **动态模型**：
  - `session/new` 返回的 `models.availableModels`（`modelId` / `name` / `description`）与
    `configOptions` select 两种形态都能解析；
  - 切换模型优先用 `session/set_config_option`（存在 model select 时），否则用
    `session/set_model`；推理档位（`thought_level`）“存在才设置，不存在则报错”；
  - 发现到的模型写入 `agents.available_models`（保留旧条目、新的在前），空 `model_ref`
    用当前/默认模型填充；`AgentCapabilityChecks` 也会刷新该目录给状态接口。

## 手动对照测试

```ts
import { traeAcpSession, resolveTraeExecutable } from '@daex/adapters';
const command = resolveTraeExecutable() ?? 'traecli';
const { settings } = await traeAcpSession({ command, cwd: process.cwd(), permission: 'workspace-write' });
console.log(settings.models);
```

## 受管 MCP、路由规则与健康体检（TAN-11242）

Trae 采用**双通道**挂载 Daxe MCP：

1. **运行时 ACP `mcpServers`**：`traeAcpSession()` 在 `session/new` 与 `session/load`
   都注入本轮 `daxe_memory` 服务（优先 Streamable HTTP；客户端只宣告
   `mcpCapabilities.sse` 时按 ACP 旧形态回退 SSE）。带工具/团队记忆的会话因此在
   新会话和续接中都能直接看到 Daxe 工具；
2. **受管项目配置**：启用本机 Daxe MCP（`DAEX_ENABLE_LOCAL_MCP=1`）时，
   `ensureLocalAgentMcp()` 向智能体工作区的 `.trae/mcp.json` 合并写入
   `mcpServers.daxe`（`url` 指向本机 `/api/mcp`，`headers.Authorization` 为
   Bearer 令牌）。只改写 `daxe` 条目，保留文件中其它 MCP 服务、顶层字段和
   用户令牌；写入为原子替换并留存备份。Trae CLI 2.0 与 IDE 都会读取该文件。

同时向同一工作区的 `AGENTS.md` 写入带 `Daxe MCP (managed)` 标记块的优先路由规则
（由 `installClientMcpRouting('trae', workspace, true)` 同步，重复对账幂等，不
覆盖用户已有规则）。没有显式 `cwd` 的智能体与 `TraeChat` 使用同一默认工作区
`<db 目录>/trae-chat`。

健康与修复：

- 6 维矩阵沿用统一口径：已安装、已授权、会话可用、任务就绪、MCP 工具、
  共享记忆。Trae 的 MCP 维度由 MCP 巡检读取工作区 `.trae/mcp.json` 的受管条目、
  凭据有效期和客户端回报证据后计算；没有客户端回报时最多是“尚未验证”。
- 「一键修复」会重新探测 `traecli`（`--version` + `login status`）、补齐/修复
  `.trae/mcp.json` 与 `AGENTS.md` 路由块并重算矩阵。未登录时返回可复制的
  `repairPrompt`，包含 `traecli login` / `traecli login status`、
  `--with-trae-pat` 与 IDE 登录不共享的排查说明。

前端 `ChatAgentIcon` 与 `agentPlatformLabel()` 为 Trae（以及 Grok）提供品牌图标和
名称；智能体列表卡片、添加表单的平台品牌徽标、会话列表/窗格统一使用同一份映射。

回归用例：

- `apps/server/src/modules/agent-connections/trae-mcp.test.ts`：`.trae/mcp.json`
  非破坏性合并、幂等对账、地址漂移修复、`AGENTS.md` 规则保留、证据驱动的 6 维
  矩阵、未登录一键修复与提示词；
- `packages/adapters/test/trae-acp.test.ts`：`session/new` / `session/load`
  的 `mcpServers` 注入与 HTTP / SSE 形态；
- `apps/server/src/modules/chat/trae-chat.test.ts`：原生会话携带 memory 时的注入；
- `apps/web/test/trae-branding.test.ts`：Trae / Grok 图标与名称解析。

## 未覆盖 / 边界

- 远程 Trae（TAN-11244）走独立的 `trae-remote-bridge.mjs`（`adapterType: 'external'`，
  packet `bridge-trae`，Relay v4）；远程登录为远端终端 `traecli login` / 桥接 `--login`
  引导 + 心跳登录态重检，不由 Daxe 下发登录地址。本机 `nativeChatProvider` 仍拒绝
  `adapterType: 'acp'` 的 remote Trae 记录。
- Trae CLI 2.0 官方 ACP 文档称 SSE transport 会返回 invalid params；本实现按
  能力协商优先用 Streamable HTTP，只在客户端只宣告 SSE 时回退。
- 单元测试使用 mock `traecli` ACP 进程与临时 `.cmd` 包装脚本；本机未安装真实 `traecli`，
  真实账号登录与真实 ACP 往返未在本次环境实测。

## 远程 Relay v4 接入（TAN-11244）

- 服务端桥接注册表 `remote-bridges.ts` 将 `trae` 加入分发平台（`bridge-trae` →
  `trae-remote-bridge.mjs`）与统一远程登录平台；`remote-chat.ts` 的登录控制面为 Trae
  返回登录态、`traecli login` 引导与重检结果（不产生 auth/start、不接收任何 authUrl）。
- 前端注册表 `remote-platforms.ts` 的 `REMOTE_PLATFORM_OPTIONS` 提供「远程 Trae」卡片；
  `remote-bootstrap.ts` 生成 AI 提示词与 PowerShell / Bash 一键命令；远端上线后
  `RemoteLoginPanel` / `RemoteLoginCardNotice` 展示登录态、模型数与未登录引导。
- 回归：`remote-platforms-relay.test.ts` 校验 5 平台分发字节与 SHA-256、Trae 心跳
  authState/models 同步与登录引导；`trae-remote-bridge.test.mjs` 覆盖单文件桥接；
  `trae-remote-e2e.test.ts` 覆盖下载校验 → 上线 → 模型同步 → 轮巡派单 + `remoteGit`
  隔离交付 → `repairMerge` 兼容。
