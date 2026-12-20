# Issue 列表视图（TAN-9828 / TAN-9955 / TAN-9962）

前端列表直接消费 M1-1 的 `GET /api/issues`（`{ items, nextCursor }`），映射集中在 `data.ts`。

## 字段映射约定

| 服务端 (`IssueView`) | 列表行 (`IssueRow`) | 说明 |
| --- | --- | --- |
| `labelIds` | `labelIds` | 服务端已返回；映射为 `row.labelIds ?? []`，用于 label 分组与筛选 |
| `assigneeType` / `assigneeId` | `assignee: {type,id}` | **服务端暂无 `assigneeName`**：当前 UI 在需要展示名时回落到 `id`；M1-1 补 name 后在此加一个字段即可 |
| —（无 `sortOrder`） | `sortOrder` | 服务端未持久化手动顺序；`sortOrderFromIdentifier()` 从 `DCL-N` 后缀推导稳定序号 |
| `updatedAt` / `createdAt` | 同名 | 排序与展示 |

## manual 排序语义

- 服务端目前**没有** `sort_order` 列，因此 manual 顺序由 `identifier` 数字后缀推导（`DCL-9` → 9），
  对真实数据可复现、稳定，不会退化成按 state 排序。
- 服务端将来加 `sort_order` 后，只需在 `IssueView` 暴露该字段并优先使用它，前端排序逻辑不变。
- seed 数据自带 `sortOrder`（0..n），用于虚拟滚动压测。

## 覆盖测试

- `apps/web/test/issues-view.test.ts`：过滤/分组/排序/视图持久化/虚拟滚动。
- `apps/web/test/issues-api-mapping.test.ts`：
  - `mapApiIssue` 的 labelIds / sortOrder 推导
  - label 分组与筛选命中
  - **真实服务端联调**：临时库插 team+label → `POST /api/issues` → `ApiIssueSource.load()` → 断言 labelIds、分组、筛选均命中