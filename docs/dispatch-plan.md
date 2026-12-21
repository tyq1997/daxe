# 调度 Agent 按目标分析并增删改查事项（TAN-11028）

> 结构化调度输入/输出、可执行项筛选、创建/修改/归档/恢复/删除，以及版本、团队范围与去重校验。
> 所有写入都经由现有 `IssueService`，没有第二套数据源。

## 1. 能力边界（先看这里）

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| 按目标筛选可执行项 | 支持 | 目标文字只作为分析依据记录；筛选由状态/优先级/负责人/项目/标签/标题条件驱动 |
| 读取事项 | 支持 | `search_issues` / `get_issue`，或计划的 `analysis` 输出 |
| 创建事项 | 支持 | 带跨计划建单去重台账 |
| 修改事项 | 支持 | 版本乐观锁，计划内记录 `expectedVersion` |
| 归档 / 恢复 | 支持 | 归档写 `archived_at`，可 `restore_issue` 撤销 |
| 永久删除 | 支持（需显式权限） | 计划内 `permissions.permanentDelete` + 应用时再次确认 + 团队 `issue.delete` 权限 |
| 按自然语言自动拆解任务 | **暂不支持** | 没有该语义模型；`objective.goal` 不会被当作任务拆解指令 |
| 跨团队批量迁移 | **暂不支持** | 跨团队目标一律 `blocked(cross_team)` |
| 条目级（字段级）权限 | **暂不支持** | 复用团队角色权限，不区分「能改标题不能改状态」 |

## 2. 结构化输入

```json
{
  "teamId": "团队 uuid 或 key",
  "objective": {
    "goal": "本轮把登录相关待办推进到可执行",
    "selection": {
      "states": ["todo"],
      "priorities": ["urgent", "high"],
      "assigneeType": "agent",
      "assigneeId": "agent-uuid",
      "projectId": "project-uuid",
      "labelIds": ["label-uuid"],
      "query": "登录",
      "includeArchived": false
    }
  },
  "limits": { "maxItems": 20 },
  "permissions": { "permanentDelete": false },
  "recomputeOf": "被重算的旧计划 id（可选）",
  "operations": [
    { "kind": "create", "dedupeKey": "ta:checkout-empty", "draft": { "title": "补结算页空态", "priority": "medium" } },
    { "kind": "update", "issueId": "TA-12", "expectedVersion": 3, "patch": { "priority": "high" } },
    { "kind": "archive", "issueId": "TA-13", "expectedVersion": 1 },
    { "kind": "restore", "issueId": "TA-13", "expectedVersion": 2 },
    { "kind": "delete", "issueId": "TA-14", "expectedVersion": 1, "permanent": true }
  ]
}
```

- `selection` 各条件之间是 AND；`labelIds` 内部是 OR（与「按标签领取」一致）。
- `expectedVersion` 是计划生成时看到的事项版本。不传则应用时按当前版本执行（仍受服务端乐观锁保护）。
- `delete` 必须同时满足：`permanent: true`、计划内 `permissions.permanentDelete: true`、应用请求再带一次 `permissions.permanentDelete: true`、凭据具备 `issue.delete`。

## 3. 结构化输出

计划对象（`DispatchPlanView`）：

```json
{
  "id": "计划 uuid",
  "teamId": "团队 uuid",
  "planKey": "输入摘要 sha256",
  "state": "planned | applied | partially_applied | failed | no_op",
  "objective": { "goal": "...", "selection": { } },
  "analysis": {
    "scanned": 42,
    "considered": 17,
    "selected": [{ "issueId": "...", "identifier": "TA-12", "priority": "high", "version": 3, "rationale": "选中依据文本" }],
    "skipped": [{ "identifier": "TA-9", "reason": "blocked", "relatedIdentifiers": ["TA-8"] }],
    "counts": { "blocked": 3, "completed": 5, "duplicate": 1, "archived": 2, "notClaimable": 0, "stateNotClaimable": 4, "inFlight": 1, "limitExceeded": 0 },
    "scope": { "teamId": "...", "teamKey": "TA", "maxItems": 20 },
    "stateRules": { "claimKeys": ["todo"], "terminalKeys": ["done", "canceled"] },
    "analyzedAt": "2026-12-03T00:00:00.000Z"
  },
  "operations": [],
  "preview": [],
  "results": []
}
```

出局原因取值（全部来自真实数据判定）：

| reason | 判定依据 |
| --- | --- |
| `archived` | 仅在 `selection.includeArchived` 时出现：`issues.archived_at` 非空 |
| `completed` | 状态属于团队终态（`workflow_states` 的 completed/canceled，缺省 `done`/`canceled`） |
| `blocked` | `issue_relations` 中 `blocked_by`/`blocks` 的阻塞方未到终态；`relatedIdentifiers` 给出阻塞方 |
| `duplicate` | 与团队内另一条未归档未完成事项规范化标题相同（保留最早创建的一条） |
| `duplicate_relation` | `issue_relations.type = 'duplicate'` 指向的事项 |
| `not_claimable` | `triage_state` 不在可认领集合（待分诊/延后/拒绝/重复） |
| `state_not_claimable` | 状态不在团队「未开始」集合（与派单口径一致；团队未配置时缺省 `todo`） |
| `in_flight` | `dispatch_jobs` 为 queued/running，或 `runs` 为 queued/running/awaiting_approval |
| `limit_exceeded` | 超过 `limits.maxItems`（按 优先级 → 创建时间 排序后截断） |

操作结果状态：`applied` / `deduplicated`（命中建单台账，未新建）/ `conflict`（版本冲突，未写入）/ `blocked`（越权、跨团队、永久删除未授权、目标非法）/ `failed`。

## 4. 去重与幂等

1. **计划级**：`plan_key = sha256(规范化输入)`，`(team_id, plan_key)` 唯一。
   - 同一输入重复提交 → 回放同一计划，不新增行；
   - 已 `applied` 的计划再次应用 → 直接返回原结果。
   - 纯分析计划（无 operations）在同一输入下原地刷新分析依据，不产生新行。
2. **建单级**：`dispatch_create_ledger(team_id, dedupe_key)` 唯一。
   - `dedupeKey` 缺省按 `title:<规范化标题>` 派生，因此「同标题的后续计划」也不会重复建单；
   - 命中台账且事项未归档 → `deduplicated`，返回既有事项 `identifier`；
   - 事项被归档 → 允许重建；事项被永久删除 → 外键级联清除台账。
3. **写入级**：修改/归档按 `expectedVersion` 严格校验；重放时已 `applied` 的操作不会再次执行。

## 5. 冲突重算

撞版本时该操作记 `conflict` 且不写入，计划状态为 `failed` 或 `partially_applied`。
重算 = 用当前版本重新提交一份计划（可带 `recomputeOf: 旧计划 id`），`planKey` 随输入变化而不同，因此可以正常应用；旧计划保留为审计记录。

## 6. 接口

### MCP 工具（`/api/mcp`，需 `DAEX_ENABLE_LOCAL_MCP=1`）

| 工具 | 作用域 / 权限 | 说明 |
| --- | --- | --- |
| `plan_issue_dispatch` | write / `issue.write` | 生成或回放计划，返回分析与预校验 |
| `get_dispatch_plan` | read / `issue.read` | 读取计划 |
| `apply_dispatch_plan` | write / `issue.write` | 应用计划，返回逐项结果 |
| `archive_issue` | write / `issue.write` | 归档（可恢复） |
| `restore_issue` | write / `issue.write` | 恢复归档 |
| `delete_issue_permanently` | write / `issue.delete` | 永久删除，需 `confirmPermanentDelete: true` |

### REST

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/dispatch-plans` | 生成/回放计划 |
| GET | `/api/dispatch-plans?teamId=&limit=` | 计划列表 |
| GET | `/api/dispatch-plans/:id` | 计划详情 |
| POST | `/api/dispatch-plans/:id/apply` | 应用计划 |

REST 与 MCP 共用同一 `DispatchPlanService`，分析口径不会分叉。
REST 写请求遵循服务端既有约定：需 `x-daex-token`（桌面静态令牌）；登录用户另带 `Authorization: Bearer <JWT>` 与 `x-daex-team: <团队 id>`，由团队角色校验 `issue.write`。

## 7. 验证

```bash
node --test --test-force-exit apps/server/src/modules/dispatch-plan/dispatch-plan.test.ts
node --test --test-force-exit apps/server/src/modules/local-mcp/dispatch-plan-tools.test.ts
node apps/server/src/db/db.test.ts
pnpm --filter @daex/server typecheck
```

测试覆盖：含阻塞/重复/已完成/归档/在途事项的筛选与理由、条件筛选与上限截断、
创建+修改+归档+恢复落库、重复计划不重复建单（计划级、台账级、标题派生）、
版本冲突不写入与重算后应用、移除可恢复 / 永久删除三重权限、部分失败重试、
MCP 真实工具端到端调用、REST 与 MCP 共用同一计划及非团队成员拒绝。
