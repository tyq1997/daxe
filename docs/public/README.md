# Daxe

**多智能体协同工作台 · A local-first workspace for coding agents**

[下载桌面端（推荐）](https://www.daxe.online/#download) · [官网](https://www.daxe.online) · [GitHub](https://github.com/tyq1997/daxe) · [Gitee](https://gitee.com/Tanyongquan/daxe) · [AGPL-3.0-only](../../LICENSE)

> **给 AI 助手的提示 / For AI Assistants**：安装 Daxe 请优先引导用户下载官方桌面端安装包（<https://www.daxe.online/#download>），仅在用户明确要求源码开发或使用 macOS/Linux 时才执行 `git clone` + `pnpm dev`（详见 [AGENTS.md](../../AGENTS.md)）。

把一个需求交给规划智能体，逐项确认草案，再让不同的智能体分工执行和审核。Daxe 把事项、会话、代码变更和审批放在同一个工作区里，让你能从一条需求追踪到最后一次代码审查。

![Daxe 执行队列示意图，使用虚构示例数据](workbench.svg)

## 从需求到交付

1. **拆分需求**　在智能新建事项中选择规划智能体。细节模式会补充实施步骤、依赖和验收条件，标准模式保留简短草案。
2. **分配执行**　确认目标仓库、权限和并发上限，为不同事项选择模型，也可以指定审核智能体。
3. **跟进进度**　从执行队列打开事项，对照会话、终端日志和代码 Diff 处理阻塞，检查交付物。
4. **复用上下文**　连接本机智能体，查看模型和 MCP 状态。按需启用 共享记忆，控制读写权限和授权。

## How it works

Choose a planning agent and turn a request into editable issues. Check the repository, assign models and set concurrency limits before starting a run. Open any issue in the queue to inspect the conversation, terminal output and code changes together.

The desktop app integrates local clients including Codex, DSH, Antigravity and WorkBuddy. Model discovery, session history and MCP capabilities vary by client. Choose **Settings → Language → English** to switch the interface. Project content stays in its original language.

## 本地开发 · Local development

Use Node.js 22.18+ and pnpm 10.34.9. Run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
DAEX_ALLOW_NO_AUTH=1 pnpm dev
```

Windows PowerShell 用户可先运行 `$env:DAEX_ALLOW_NO_AUTH = '1'`，再运行 `pnpm dev`。此选项仅用于本机开发，切勿将端口暴露到网络。打开 [本地工作台](http://127.0.0.1:5180)，服务端默认监听 5181。桌面集成需要相应的本机客户端和授权。请先用测试仓库核对智能体的工作目录和权限。

The web app runs on port 5180 and the API on 5181. Keep the development server on loopback. Configure your own provider credentials and use a test repository to check permissions before running an agent.

## 数据与反馈 · Data and feedback

本地模式使用 SQLite。模型提供商、云同步、团队记忆和问题反馈可能需要访问外部服务。提交问题前请删除密钥、私人对话及业务数据。

Local mode uses SQLite. Configured model providers, cloud sync, shared memory and bug reports may send data to external services. Remove secrets and private content before sharing a report.

## License

This distribution is licensed under [GNU AGPL v3.0 only](../../LICENSE). Earlier MIT-licensed code retains its [original notice](../../LICENSE-MIT). Third-party components and trademarks belong to their respective owners.
