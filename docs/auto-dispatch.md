# 自动派单（TAN-9850 / M2-13，TAN-11029 跨平台派单）

> 让智能体自动领 Todo issue 并跑 Run：受自动处理模式、指派解析、平台执行能力、并发、租约与重试约束，可全局/按 agent/按项目暂停。
>
> TAN-11029 在既有 Dispatcher 与 Worker 租约上补齐跨平台执行：本机 CLI 平台由服务端起 run，
> 桥接平台由 Worker 从 `/api/agent-worker/claim` 拉取；两条路径下发同一份「目标 + 上下文 + 验收条件声明」简报，
> 结果都经既有 run/report 入口回写。

## 0. 执行者与平台（TAN-11029）

选择顺序：

1. 人显式指派（`issue.assignee_type='agent'`）；
2. 项目默认 Agent（`default_agent_id` + `auto_assign_new_issues=1`）；
3. 标签规则（`auto_process_mode='labeled'` 且命中 `auto_process_labels`）；
4. `auto_process_mode='all'`。

同层内按真实可用性排序：连接健康度（`connected` 优先）→ 负载率 → 最近心跳 → 创建时间。
硬门槛包括：Agent 启用、团队一致、未被暂停、自动模式允许、执行通路可用、并发未满；
远端设备或桥接平台不会在服务端凭空起 run。

执行通路只依据真实注册信息判定：

| 通路 | 条件 | 执行方式 |
| --- | --- | --- |
| `local` | 本机 CLI 平台 / 有可执行命令 / 非桥接 | `RunService.start()` 起真实 run |
| `bridge` | `adapter_type='external'` 或平台 `connection='bridge'`，Worker 入口可认领 | Worker 认领、续租、回报 |
| `unrunnable` | 无命令、扣子 OpenAPI 无 CLI/Worker 入口等 | 不派单，给出原因码，**暂不支持自动执行** |

> `agents.capabilities` 没有写入 API，事项模型也没有「所需能力」字段；不做凭空的能力标签匹配。
> 这里的「能力」指平台在该 Agent 当前配置下能否真实执行，并以 `health`/命令探测/平台注册信息为证据。

任务简报（`brief.ts`）：目标来自真实编号和标题；上下文来自团队、项目、标签、父项、阻塞关系、
状态、优先级与指派来源。**验收条件结构化字段暂不支持**：`issues` 表没有独立字段，服务端返回
`acceptance.supported=false`、`criteria=[]` 和 `reason`，要求执行者以描述为准并在回报中说明覆盖情况，绝不编造条目。

失败重派：仅 `label/all/schedule` 这类调度器自动产生的指派，在失败退避后允许换到另一个可用执行者；
人显式指派和项目默认指派只重试原执行者。换人会更新 issue 指派、写 `issue.updated` 活动与 `failover` 审计。
人工接管 `POST /api/dispatch/issues/:id/takeover` 会终止活跃 run、将 job 置 failed、把事项转给人并写审计，之后自动派单不再抢回。

## 1. 自动处理模式（每个智能体）

| 模式 | 领取条件 |
| --- | --- |
| `off` | 不领取任何 issue |
| `assigned` | 只领取 `issue.assignee = 该 agent` 的 |
| `labeled` | 只领取带 `auto_process_labels` 中任一标签的 |
| `all` | 任何候选（未指派的按项目默认智能体继承） |

设置：`PUT /api/agents/:id/auto-mode`，body `{ mode, labelIds? }`。

## 2. 指派解析顺序

1. issue 显式 `assignee`（必须是 `agent` 类型）；
2. 否则看 issue 所属项目：`defaultAgentId` 存在且 `autoAssignNewIssues=1` → **继承**该智能体，
   并把 `assignee` 写回 issue + 记一条 `issue.updated` 活动（`changes=[{field:'assigneeId',from:null,to:...}]`）；
3. 都不满足 → 不领取。

## 3. 调度循环

- 外部 Agent 的团队记忆、标签规则和 MCP / HTTP 接入见 [共享记忆与事项派单](agent-memory-dispatch.md)。
- 周期：5s。**默认不自动派单**：`DispatcherService.startLoop()` 只在 `DAEX_DISPATCH_LOOP=1` 时由 `app.ts` 启动（避免测试/本地误写数据）；不开启时由 `POST /api/dispatch/tick`（cron 或事件触发）驱动。
- 每轮：
  1. 回收过期租约（`lease_until < now - 10min` → 重新入队，审计 `lease-expired`）；
  2. 与 run 状态对账（succeeded / failed / canceled）；
  3. 候选筛选：`state=todo`、未归档、无活跃 run、`blocked_by` 关联 issue 全部完成、退避未到期；
  4. 排序：priority（urgent>high>medium>low>none）→ `created_at` 升序；
  5. 抢占（`dispatch_jobs` 主键，同一 issue 唯一）→ 调 `RunService.start()`。
- 暂停只阻止「领新单」：租约回收与对账仍继续，运行中的 run 不受影响。

## 4. 并发、租约、重试

- 新智能体默认没有单智能体并发上限。已有数值配置仍按智能体的活跃运行数限制，可通过 Agent API 将 `maxConcurrentRuns` 设为 `null` 清除。
- 租约：认领时写 `lease_until = now + 60s`；**每轮 tick 对「run 仍活跃」的 job 调 `renewActiveLeases()` 续租**；
  超过 10min 未续租才视为进程崩溃回收，且回收前会再确认 run 已终态（仍在跑则续租而不是回收），
  否则长 run（>10min）会被误回收导致同一 issue 重复执行。
- 失败处理（每次失败都会在 issue 下写评论，含 error / attempts / runId）：
  - `attempts` 在认领时 +1；
  - `attempts < maxAttempts(2)`：指数退避（`backoffBaseMs * 2^(attempts-1)`，默认 30s 起）后重试；
  - `attempts >= maxAttempts(2)`：job 置 `failed`（即第 2 次失败就停），给 issue 打 `needs-human` 标签，停止自动处理，并写审计。

## 5. 触发时机

- 指派时 / 状态转 Todo / 标签变更：由调用方触发 `POST /api/dispatch/tick`（或等待 5s 周期）；
- 定时补偿：`startLoop()` 的周期 tick（服务端默认关闭，需环境变量开启）。

## 6. API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/dispatch/queue` | 队列（queued/running） |
| GET | `/api/dispatch/recent?limit=` | 最近派单，含 `assignmentSource` |
| GET | `/api/dispatch/audit?limit=` | 审计 |
| GET | `/api/dispatch/blockers?limit=` | 待派事项及领不到的原因（TAN-11029） |
| GET | `/api/dispatch/issues/:id/explain` | 单条事项的派单决策与原因码（TAN-11029） |
| POST | `/api/dispatch/issues/:id/takeover` | 人工接管：`{assigneeId?, note?}`（TAN-11029） |
| POST | `/api/dispatch/tick` | 手动跑一轮；返回 `claimed/paused/blocked/skipped` |
| POST | `/api/dispatch/control` | `{scope:'global'\|'agent'\|'project', refId?, paused}` |
| PUT/GET | `/api/agents/:id/auto-mode` | 读写自动处理模式 |

前端：`apps/web/src/features/automation/AutomationPanel.ts`（路由 `#/automation`）。

### 无可用执行者的原因码（TAN-11029）

`blockers` / `explain` / `tick.skipped` 返回可机读原因码与中文说明，而不是静默跳过：

- 事项：`issue-archived`、`issue-not-claimable`、`issue-triage-pending`、`issue-blocked`、`issue-already-running`；
- 匹配：`no-agent-matched`、`assigned-to-human`、`agent-mode-off`、`agent-team-mismatch`；
- 可用性：`agent-disabled`、`agent-paused`、`capacity-full`、`project-paused`、`dispatch-paused`；
- 执行能力：`agent-no-command`、`agent-runtime-missing`、`agent-platform-unsupported`、`agent-scope-unsupported`。

Worker 认领回执额外包含 `executor.platformId/connection` 与 `lease`（`leaseSeconds/renewPath/reportPath`），
`issue.goal/context/acceptance/promptText` 与本机 run 的 prompt 来自同一份简报。

## 7. 已知边界

- 「同一 issue 唯一活跃 run」由 `dispatch_jobs` 主键 + `runs` 的部分唯一索引（含 `awaiting_approval`）双保险；
  多进程部署时依赖 SQLite 单写者，水平扩展前需换成集中式队列（MySQL/PG + 行锁）。
- 失败重试只按次数与指数退避，不做按错误类型的差异化策略。
- `needs-human` 标签自动创建在第一个 team 下（没有 team 时为 null）。
