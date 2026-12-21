# 项目 × 模型效率与预算硬拦截（TAN-11200）

本页说明用量效率统计、团队/项目/智能体三级预算、80% 软告警、100% 硬拦截、
审批解锁与审计导出的口径。实现位于 `apps/server/src/modules/usage/`。

## 1. 执行归属回写

`POST /api/usage/records` 与网关 `onUsage` 写入时，`UsageService.record()` 会补全：

| 字段           | 来源顺序                                                                   |
| -------------- | -------------------------------------------------------------------------- |
| `issue_id`     | 调用方显式传入 → `runs.issue_id`                                           |
| `project_id`   | 调用方显式传入 → `issues.project_id`                                       |
| `agent_id`     | 调用方显式传入 → `runs.agent_id`                                           |
| `team_id`      | 可信网关上下文 → `issues.team_id`                                          |
| `duration_ms`  | 调用方显式传入 → `runs.finished_at - runs.started_at`                      |
| `rework_count` | 调用方显式传入 → `automation_patrol_tasks.data.repairs` → 失败/取消 run 数 |

## 2. 效率统计 API

`GET /api/usage/efficiency`

查询参数：

- `teamId` / `projectId` / `agentId`：作用域过滤；
- `from` / `to`：ISO 时间，按用量发生时间过滤；
- `currency=USD|CNY`，`exchangeRate`（默认 7.2，仅展示换算，账本仍是 micro-USD）；
- `groupBy=model|project|agent`（响应同时返回三类视图，`groupBy` 只用于调用方声明主视角）。

响应结构：

```json
{
  "currency": "CNY",
  "exchangeRate": 7.2,
  "totals": {
    "completedIssues": 3,
    "firstPassRate": 0.67,
    "avgDurationMs": 80000,
    "avgCost": 0.045,
    "totalCost": 0.135,
    "totalTokens": 4075
  },
  "models": [
    {
      "provider": "openai",
      "model": "gpt-4o",
      "completedIssues": 2,
      "firstPassRate": 0.5,
      "avgDurationMs": 60000,
      "avgCost": 0.002625,
      "totalCost": 0.00525,
      "totalTokens": 1575,
      "pricing": { "status": "priced", "hasPrice": true, "note": null },
      "trend": [{ "date": "2026-02-01", "completedIssues": 2 }]
    }
  ],
  "projects": [{ "projectId": "p1", "models": [] }],
  "agents": [],
  "trend": [],
  "unpricedModels": ["custom/mystery"]
}
```

口径：

- **completedIssues**：统计窗口内有用量、且事项状态属于团队 `workflow_states.category='completed'` 的去重事项数（无配置时回退 `done/completed`）；
- **firstPassRate**：完成事项中返修次数为 0 的占比；
- **avgDurationMs**：完成事项平均耗时；同一事项的多模型调用取最大耗时，避免重复计墙钟；
- **avgCost**：统计窗口总成本 / 完成事项数；
- **totalCost / totalTokens**：窗口内全部用量（含未完成事项）；
- 未配置单价的模型：`pricing.status='estimated'`、`hasPrice=false`，`note` 显式标注估算，并进入 `unpricedModels`。

价格表：`GET /api/usage/prices`、`PUT /api/usage/prices`
（`provider/model/inputMicroUsdPerToken/outputMicroUsdPerToken`）。

## 3. 预算策略

`GET /api/usage/budgets`、`PUT /api/usage/budgets`、`DELETE /api/usage/budgets/:scope/:scopeId`、
`GET /api/usage/budgets/status?scope=&scopeId=`。

```json
{
  "scope": "project",
  "scopeId": "proj-1",
  "limitMicroUsd": 10000000,
  "currency": "USD",
  "period": "monthly",
  "thresholdRatio": 0.8,
  "periodStart": "2026-02-01T00:00:00.000Z",
  "periodEnd": "2026-03-01T00:00:00.000Z"
}
```

- `scope=team|project|agent`；`period=monthly|custom`，自定义周期需同时给 `periodStart/periodEnd`；
- 0 表示不限；`thresholdRatio` 默认 0.8；
- 同一作用域重复 PUT 为更新，旧团队预算自动按月度/80% 规则参与判定。

派单前检查：`POST /api/usage/budgets/check`
（`teamId/projectId/agentId/source`），返回 `allowed/message/warnings/blockedBy/statuses`。
轮巡与 `dispatch_issue_to_agent` 在真正的投递前调用同一引擎。

## 4. 告警、硬拦截与审批

- **80%**：`spent >= limit * thresholdRatio` 且未达 100% → 写 `budget.warning` 审计，
  给团队 owner/admin 发站内通知；不阻断当前任务。同一预算同一周期只告警一次。
  用量写入后会立即复核预算，不需要等到下一次派单才触发告警。
- **100%**：`spent >= limit` → 新派单/轮巡派单被拒绝（`BUDGET_EXCEEDED`，HTTP 402），
  自动创建 `usage_budget_approvals` 审批单并写 `budget.blocked`、`budget.approval_requested`；
  已在执行的单轮不被打断，轮巡在下一轮扫描前暂停新派单。
- **审批**：`GET /api/approvals/budget`、`POST /api/approvals/budget/:id/decision`
  - `decision=approved` + `additionalLimitMicroUsd`：永久追加额度；
  - `decision=approved` + `releaseUntil`：临时放行到指定时间；
  - `decision=rejected`：保持拦截。
    审批通过写 `budget.approval_approved` / `budget.unlocked`，并唤醒轮巡立即重试。

## 5. 审计与导出

- `GET /api/usage/budget/audit`：事件列表（含哈希链校验结果）；
- `GET /api/usage/budget/audit/verify`：重算 `prev_hash/hash` 链，报告首个断点；
- `GET /api/usage/budget/audit/export.csv`：CSV 下载（支持 `teamId/event/from/to`）。

`usage_budget_audit` 是追加式账本：SQLite 触发器禁止 `UPDATE/DELETE`，
每行保存上一条 `hash`，可检测绕过触发器的直接改写。
旧版 `PUT /api/usage/budget`（global/team）也已接入同一账本，预算变更不存在审计盲区。
