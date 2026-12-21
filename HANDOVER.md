# Daxe 项目交接

核对时间：2026-12-10 15:31（北京时间）。本文件记录当时的代码、部署与本机运行状态。接手后先重读轮巡日志和远端分支，运行状态会继续变化。

## 版本与入口

| 对象                   | 交接时状态                                                                                                                                           |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gitee 开发分支         | [dev](https://gitee.com/Tanyongquan/daex/tree/dev) 指向 `79425c79b2512e10c96b0ee6f8a5cfbc1599b803`。已核对远端与本机集成分支一致。                   |
| Gitee 主分支           | `main` 指向 `8aedb709c75cc362535e6f1972989b3eec5f22a7`。本轮开发改动仅推送到 `dev`。                                                                 |
| 官网和安装包           | [官网](https://www.daxe.online/) 与[下载页](https://www.daxe.online/download/) 均返回 HTTP 200，页面标示 `0.2.3` 并列出 `daxe-0.2.3-x64-setup.exe`。 |
| 服务和后台             | 线上 `/health`、`/ready` 均返回 200。[管理后台](https://admin.daxe.online/) 登录入口可访问，交接时只核对了公开入口。                                 |
| Windows 本地热更新预览 | 当前集成工作树分支为 `codex/daxe-dev-rollup-dec09`。本机预览 `/health`、`/ready` 均正常，端口随应用启动分配。                                        |

发布仍须用户确认。合并到 `dev`、构建安装包、上线官网和启用更新是不同操作。目前网站仍提供 `0.2.3`。版本核对以仓库的 `package.json`、[CHANGELOG](CHANGELOG.md) 和官网下载页为准，根 README 的版本标记已落后。

### 这轮已进入 dev

- `b48e84fc` 修复 DSH 旧会话续接、占用提示和设置读取争用。已打开的 DSH 原会话可以通过本机插件双向收发。使用消息来源字段隐藏运行上下文、时间及其他已识别的内部记录。
- `16fc5085` 自动化默认打开「轮巡任务」。可按轮巡任务展开项目范围、智能体、事项及日志。
- `79425c79` 同步登录页城市背景动画的 DOM 测试。
- `cdc2ed16` 汇总 WorkBuddy、Antigravity 与 Honcho 连接、事项和智能体界面、调度日志与运行状态等前一轮改动。近期相关工作分支中的主要代码已进入 `dev`。

## 当前优先事项

### 1. 恢复技术论坛轮巡

`TAN` 团队的 `daxe` 项目已启用轮巡，范围为技术论坛 9 个事项 `TAN-11118` 至 `TAN-11126`，每 30 分钟扫描一次。交接快照的下次扫描为 **15:42:44**。当前配置的 Linear 回写处于关闭状态。

| 角色 | 当前配置                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------- |
| 调度 | DSH，DeepSeek V4.1 Flash（DeepSeek 账号线路），low，只读                                                |
| 执行 | WorkBuddy Hy4 flash，medium，工作区可写。另一个执行智能体为 DSH DeepSeek V4.1 Flash，high，工作区可写。 |
| 审核 | DSH，DeepSeek V4.1 Flash，high，只读                                                                    |

WorkBuddy 免费优先、额度不足才用付费是用户要求。本次快照只确认了执行模型配置，实际额度与计费回执尚未核对。

| 事项                                       | 交接时进度                                                                        |
| ------------------------------------------ | --------------------------------------------------------------------------------- |
| `TAN-11118` · F01 数据模型、板块种子与权限 | 事项为进行中。轮巡于 15:22:12 再次报 `Git 操作失败（merge-base）`，尚未进入审核。 |
| `TAN-11119` 至 `TAN-11126` · F02–F09       | Daxe 显示待办。实际派发按依赖和轮巡范围推进。                                     |

**复发原因。** F01 当前工作目录是独立 Git 仓库。第一次缺失的交付提交 `497524d5` 已取回项目仓库。此后 DSH 续跑并在最新 `dev` 上重交 `293d5801`、`0f8abedb`。新 HEAD `0f8abedba5e0eecfbd86418952602e4a74f47ef3` 在事项仓库中可读，并能追溯到任务记录的初始基线 `cdc2ed16`。配置的项目仓库 `D:\dshWorkSpace\daex-release` 缺少这个新对象。校验代码用项目仓库执行 `git merge-base`，因此再次阻塞。

**恢复步骤。**

1. 在任务目录核对当前 HEAD、工作区状态、事项范围和基线关系。任务目录为活跃预览数据目录下的 `patrol-worktrees/984f7ad6ee2cfd24db9912d4`。上面的 SHA 用于定位，重跑或返修后应读取实时 HEAD。
2. 从隔离仓库把已核对的交付 SHA 拉到项目仓库的本地恢复引用下。只传入对象和本地引用，保留原会话及两个仓库的工作区。
3. 确认项目仓库能读取该 SHA、基线关系正确后，在 Daxe 的阻塞详情提交简短处理说明，并核对「派单智能体已读取阻塞说明」「收到交付」「开始审核」。按当前实现，处理说明会先经调度复核，再沿事项记录的恢复阶段推进。若执行会话重交了新 SHA，继续核对该头是否已在项目仓库可见。
4. 长期修复入口是 `apps/server/src/modules/automation-patrol/repository.ts` 和 `service.ts`。交付落库前应核对任务仓库归属，并覆盖隔离目录拥有独立 Git 对象库的情况。Windows 下使用长路径配置。以已有轮巡回归测试覆盖导入、祖先校验和审核门禁。

人工核对示例。先给 `$previewData` 指向当前桌面预览的 `data` 目录。

```powershell
$repo = 'D:/dshWorkSpace/daex-release'
$task = Join-Path $previewData 'patrol-worktrees/984f7ad6ee2cfd24db9912d4'
$base = 'cdc2ed16b188ebeff564c81c6cf6b0b9d7bfed9f'
$head = git -c core.longpaths=true -C $task rev-parse --verify 'HEAD^{commit}'
if ($LASTEXITCODE -ne 0) { throw '无法读取 F01 交付提交' }
git -c core.longpaths=true -C $task status --short
git -c core.longpaths=true -C $task merge-base --is-ancestor $base $head
if ($LASTEXITCODE -ne 0) { throw '交付提交与原任务基线不一致' }
# 核对工作区、改动范围和测试结果后，再执行这一段。
$recoveryRef = "refs/daxe/patrol-recovery/TAN-11118-$($head.Substring(0,8))"
git -c core.longpaths=true -C $repo fetch --no-tags --no-write-fetch-head -- $task "${head}:${recoveryRef}"
if ($LASTEXITCODE -ne 0) { throw '无法取回 F01 提交' }
git -c core.longpaths=true -C $repo merge-base --is-ancestor $base $head
if ($LASTEXITCODE -ne 0) { throw '项目仓库无法验证原任务基线' }
git -c core.longpaths=true -C $repo diff --stat "origin/dev...${head}"
```

### 2. 区分轮巡会话与消息回执

Daxe 服务端负责定时扫描。调度智能体只在需要选择模型、档位或复核阻塞时接收任务，相关会话按事项建立并在适用时沿用。实施、审核各有自己的会话。

- F01 上一次阻塞说明于 15:12:44 入队，15:12:54 写入 DSH 复核会话 `3bc47997-02ff-486e-9dda-5c444e77e1a3`。15:19:01 的日志「派单智能体已读取阻塞说明」对应这次处理。复核会话已有回复。
- F01 的执行会话是 `d1fae4aa-5b89-4bf2-ba16-1435b862d3ba`。轮巡任务页的「打开会话」通常指向执行会话，审核中则指向审核会话。阻塞复核会话独立保存，当前页面缺少指向它的单独入口。
- 「处理说明已排队」只证明 Daxe 已保存请求。查送达应结合复核原会话、该次处理的时间以及日志回执。重新提交前先核对原记录。

### 3. 技术论坛交付

[F00 原型与权限设计](docs/forum-design/README.md) 和 [F01–F09 事项拆分](docs/forum-design/ISSUES.md) 已进入 `dev`，原型可打开 [index.html](docs/forum-design/index.html) 查看。F01 代码目前在事项隔离仓库。后续依次补公开浏览、发帖与草稿、讨论、后台审核、附件、桌面入口、官网入口和部署验收。论坛设计沿用官网、Daxe 桌面和管理后台共用的服务与账号，三端使用同一份论坛数据。当前公开后台访问的成功仅证明既有管理入口可打开，论坛功能还未上线。

## 智能体、会话与记忆

| 组件              | 已核对                                                                                                                        | 接手注意点                                                                                                                                                                                                          |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DSH               | 本机 `0.2.2-rc.5` 已在线。实际测试了 Daxe ↔ DSH 桌面两方向收发，同一原会话 ID、同一条历史。隐藏内部提示也用实际原会话验证过。 | 双向收发需要同一 `DSH_HOME` 和 [DSH 本机桥接插件](docs/agent-integration/dsh.md#桌面原会话双向同步)。当前插件已在本机热加载，由桌面原会话处理文字消息并沿用其模型、权限。切换机器需要配置插件，连接文件带本机凭据。 |
| Codex             | 本机 Codex 显示空闲，原会话与 Daxe MCP 已接入。Codex 的 Honcho 绑定返回 `configured: true`、`state: connected`。              | 连接表里还存在一个名为「Codex CLI」的旧登记，健康探测仍为未知。仅按平台名称或在线标签不能决定合并，先核对归属、事项负责人、计划和历史引用。                                                                         |
| WorkBuddy         | 本机登记为已连接。Daxe 提供「新建会话」和「新建双向会话」，后者打开 WorkBuddy 桌面，让用户在桌面任务里发送首条消息。          | 本机 CLI / 桌面会话与 WorkBuddy 开放平台应用审核分别管理。开放平台审核仍按用户最后告知等待确认，本次没有获取新状态。轮巡的 WorkBuddy 路径还依赖已授权网关，核对 `DAEX_WORKBUDDY_GATEWAY_URL` 和网关凭据的配置来源。 |
| Antigravity       | 本机显示已连接，Daxe 已有 CLI 和会话接入。                                                                                    | Antigravity 桌面原会话的双向互通尚无本轮实际验收。                                                                                                                                                                  |
| Claude Code、Grok | 当前登记显示未授权、离线。                                                                                                    | Claude Code 的登录验证待完成。Grok 的设备授权此前受阻，导入时标为「暂不可用」。                                                                                                                                     |

记忆库提供共有、团队和按项目分类的记忆，可用列表或索引查看。共有记忆内置 Daxe 官方 MCP 接入说明。交接时只读核对显示 **874 条本地导入记录已索引**，本次导入任务总计检查 895 项，失败数为 0。导入详情和 Honcho 状态从当前预览实时读取，避免用旧截图估计。

当前版本使用内置 SQLite / FTS5 记忆引擎，无需安装 WSL。通过 MCP 的 `get_memory_status` 确认引擎类型，通过 `search_team_memory` 检索授权范围内的共享记忆。

## 工程入口与验证

| 模块                               | 入口                                                                                                                      |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Windows 桌面、内置服务、记忆引擎 | `apps/desktop/src/main.ts`、`apps/server/src/modules/agent-memory/memory-engine.ts`、`apps/server/src/modules/agent-memory/sqlite-memory.ts` |
| Web 工作区、会话和轮巡             | `apps/web/src/features/`，重点看 `chat/NativeChatPage.tsx`、`automation/PatrolTasks.tsx` 和 `PatrolPanel.tsx`             |
| 本机 API、SQLite 和迁移            | `apps/server/src/app.ts`、`apps/server/src/modules/`、`apps/server/drizzle/`；PostgreSQL 迁移在 `apps/server/drizzle/pg/` |
| 原生智能体会话与适配器             | `apps/server/src/modules/chat/native-sessions.ts`、`packages/adapters/src/`、`packages/adapters/dsh-desktop-bridge.mjs`   |
| 按范围调度、Git 实际处理、后端日志 | `apps/server/src/modules/automation-patrol/`，主要看 `routes.ts`、`service.ts`、`execution.ts`、`repository.ts`           |
| 官网、后台部署与回滚               | [部署说明](deploy/README.md)、[后台子域](docs/deploy/admin-subdomain.md)、[Windows 打包](docs/desktop-packaging.md)       |

本地开发需要 Node ≥ 22.13 和 pnpm 10。普通开发入口为 `pnpm dev`，默认 Web 5180、后端 5181。桌面专用功能用 Windows 桌面预览验收，它使用桌面身份、本机智能体和对应的数据目录。源码构建顺序为适配器、服务端、网页，再按需构建桌面壳。网页热更可以刷新界面，内置服务变更需要在确认轮巡及会话空闲后重开桌面预览。数据库、迁移备份、MCP 和轮巡日志均保留在该预览的用户数据目录。

本机预览目录是 `%USERPROFILE%/Documents/Codex/2026-11-30/d-dshworkspace-daex-release-agents-md/work/dsh-dispatch-accept-1796785049534/preview`。数据库在 `data/daex.db`，任务目录在 `data/patrol-worktrees/`，轮巡日志在 `logs/automation-patrol-*.jsonl`。预览启动入口是同一 `work` 下的 `local-team-agent-preview/main.mjs`，它使用当前仓库构建产物及预览数据目录。

```powershell
pnpm install --frozen-lockfile
pnpm --filter @daex/adapters build
pnpm --filter @daex/server build
pnpm --filter @daex/web typecheck
pnpm --filter @daex/web build
node --test --test-concurrency=1 packages/adapters/test/dsh-projection.test.ts apps/server/src/modules/chat/dsh-native.test.ts apps/server/src/modules/automation-patrol/patrol.test.ts
pnpm exec tsx --tsconfig apps/web/tsconfig.json --test apps/web/test/automation-panel.test.ts
```

`79425c79` 推送前，适配器和服务端构建、网页类型检查和构建均通过。DSH、WorkBuddy、轮巡和登录页相关回归已通过。轮巡 UI 测试需要通过包含 JSX 配置的 `apps/web/tsconfig.json` 运行。开发命令可参照 [开发 Runbook](docs/dev-runbook.md)，其中标为 M0 的数据库说明是早期记录。

发版前先确认 `dev` 交付范围、数据库备份和恢复点，再按当前版本对应的安装包和网站发布流程操作。所有令牌、账号凭据、密钥文件、真实对话、数据库和原始审计日志通过已授权的本机或服务器访问。本交接只记录配置入口和可核对的状态。
