# 贡献指南

## 分支模型

| 分支                  | 用途      | 规则                                 |
| --------------------- | --------- | ------------------------------------ |
| `main`                | 发布分支  | 只由发布流程从 `dev` 合并            |
| `dev`                 | 集成分支  | 所有功能 PR 合到这里                 |
| `daex/<issue>-<slug>` | 功能/修复 | 从最新 `dev` 切出，只含本 issue 改动 |

## 流程

```bash
git fetch origin
git switch -c daex/<issue>-<slug> origin/dev
# 改动…
pnpm verify
git add -A && git commit -m '[TAN-xxxx] 做了什么'
git push -u origin HEAD
```

- PR 目标分支必须是 `dev`，标题以 `[TAN-xxxx]` 开头。
- 按 `.gitee/PULL_REQUEST_TEMPLATE.md` 填「变更 / 验收自检 / 证据 / 风险」。
- 由审核 agent 审核后 Squash 合并；**执行者不得自合**。

## 提交前检查

```bash
pnpm verify        # typecheck → lint → test → build，必须 0 退出
pnpm format:check  # prettier
```

只改与本 issue 相关的文件；跨模块改动在 PR 说明理由。

## 代码约定

- TypeScript strict；禁止 `any`（确需时注释原因并加 `// eslint-disable-next-line`）。
- 新增依赖需在 PR 说明用途与体积影响；不在客户端直连模型厂商。
- 密钥/令牌**不得**入库、不得出现在日志与测试快照里。
- 适配器：用户文本一律走 stdin，避免 Windows `cmd.exe` 注入；`.cmd/.bat` 通过 `cmd.exe /d /s /c` 启动且不用 `shell:true`。
- 文档改动同步更新 `README` 的文档索引。

## 测试

- 单测用 `node:test`（`node file.ts` 直接跑）。
- 进程/流式行为用假 child（`EventEmitter` + `PassThrough`）覆盖，不依赖真实 CLI。
- 修 bug 先加失败用例，再改实现。

## 文档

- 新适配器：`docs/agent-integration/<name>.md` + 总览表一行。
- 新 ADR：`docs/adr/NNNN-<slug>.md`，写「决定 / 背景 / 备选 / 代价 / 回滚」。
- 用户可见变化写进 `CHANGELOG.md` 的 `Unreleased`。

## License

新贡献按 [AGPL-3.0-only](LICENSE) 授权。原有 MIT 代码保留[原许可声明](LICENSE-MIT)。
