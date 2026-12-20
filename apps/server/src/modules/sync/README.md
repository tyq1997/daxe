# 同步模块（TAN-9886 / M6-3；AND-7、AND-8、TAN-11175 扩展）

## 接口

| 方法 | 路径                                    | 说明                                                                         |
| ---- | --------------------------------------- | ---------------------------------------------------------------------------- |
| POST | `/api/sync/push`                        | 按 `(client_id, mutation.id)` 幂等；每条 mutation 一个事务；成功才写幂等缓存 |
| GET  | `/api/sync/pull?cursor=&limit=&team=`   | 按 `seq` 增量返回事件；游标过期/跨团队越界返回 `410 CURSOR_EXPIRED`          |
| GET  | `/api/sync/snapshot?team=&page=&limit=` | 分页全量快照，含 issue/project/milestone/comment；删除实体走墓碑排除         |
| GET  | `/api/sync/export?team=&offset=&limit=&entityTypes=` | 桌面服务变更出口：分页导出 team/project/milestone/issue/comment；缺省只导 issue |
| POST | `/api/sync/import/preview`              | AND-8 首次导入预览；只读，逐条返回 create/link/update/skip/conflict/error     |
| POST | `/api/sync/import/apply`                | AND-8 确认导入；逐条事务 + ID 映射幂等，可带冲突选择 `resolutions`            |
| GET  | `/api/sync/id-map?team=&entityType=`    | AND-8 读取本地 ID ↔ 云端 ID 映射                                              |
| GET  | `/api/sync/status`                      | TAN-11178 桌面后台自动同步状态（不返回任何 token）                            |
| POST | `/api/sync/now`                         | 手动立即跑一轮（团队对齐 → 全量/增量 pull → push）                            |
| POST | `/api/sync/retry`                       | 清除退避并立即重试；未裁决冲突仍需逐条选择                                     |
| GET  | `/api/sync/conflicts`                   | 待裁决/已裁决冲突列表                                                          |
| POST | `/api/sync/conflicts/:id/resolve`       | `{ choice: "local" \| "cloud" }` 冲突裁决                                      |

## 授权范围（AND-7）

- 带 `Authorization: Bearer <JWT>` 时，服务端从 `memberships` 推导可访问团队；
  `team` 查询参数和 `x-daex-team` 只作筛选提示，跨团队统一 `403`，不返回其它团队数据。
- 无 JWT 时仅允许本地单租户模式：`AUTH_TOKEN` 关闭，或请求携带匹配的 `x-daex-token`；
  带 `x-daex-team` 却没有 JWT 一律 `401`。
- push 每条实体都重新校验所属团队与角色：`viewer` 可 pull/snapshot，不能写；
  删除事项要求 `issue.delete`。
- 成员被移出团队后，下一次请求即按最新 membership 收窄范围；幂等缓存命中也会重新授权。

## 幂等键

- `(client_id, mutation.id)` 是幂等键；同一键重发三次只应用一次、只写一条 `sync_changes`。
- 同一批内重复键也会在应用前再次查缓存，只落一次。
- 失败结果不缓存，客户端修复后可重试；成功结果原样返回首次结果。

## 游标与快照

- `sync_changes.seq` 是单调事件序号；`range` 只统计当前授权范围，避免跨团队泄露。
- 游标早于保留窗口（全局最早 `seq - 1` 之前）或大于当前范围最大 `seq` 时返回：

```json
{
  "error": {
    "code": "CURSOR_EXPIRED",
    "message": "游标早于服务端保留窗口，请重新获取快照",
    "details": {
      "requestedCursor": 41,
      "earliestCursor": 512,
      "latestCursor": 731,
      "snapshotUrl": "/api/sync/snapshot?team=team-a",
      "resource": "team:team-a"
    }
  }
}
```

- 客户端收到 410 必须重建快照，不能当作空增量。
- 快照按 `entity_type, entity_id` 稳定排序分页；`hasMore` 为 false 表示最后一页。
  `cursor` 是该页生成时当前范围的增量起点，客户端完成全部页后从首个小游标继续 pull，
  重复事件按 `seq` 幂等应用。
- 快照排除 `sync_tombstones` 中已删除的事项、项目、里程碑与已软删评论。

## 墓碑

- 事项删除（REST `DELETE /api/issues/:id` 或 push `op=delete`）在同一事务写入：
  `sync_tombstones` 墓碑 + `sync_changes` 的 `op=delete` 事件。
- 墓碑不受增量事件保留窗口清理影响；之后任何旧更新的重放都返回 `ok:false`，
  不会重建事项；快照也不会再返回该实体。
- 增量事件的删除载荷为 `{ "deleted": true }`，客户端必须删除本地实体而不是保留旧快照。

## 首次导入与 ID 映射（AND-8）

- `POST /api/sync/import/preview` 只读，返回 `previewToken` 与逐条动作：
  - `create`：云端不存在；
  - `link`：云端已有同 ID（同一份库副本）或同编号同事项，建立映射即可；
  - `update`：映射存在且本地版本推进；
  - `skip`：已导入且内容一致；
  - `conflict`：编号被占用，或本地版本未推进但内容不同（云端可能已被手机修改）；
  - `error`：字段不合法。
- `POST /api/sync/import/apply` 逐条事务；映射键是 `(team_id, entity_type, local_id)`，
  所以同一份本地库副本导入两次、换 clientId 再导入都不会重复创建。云端 ID 由服务端生成，
  通过 `results[].cloudId` 返回，客户端写入本地映射。
- 冲突默认不写；`resolutions[localId] = "cloud"` 关联到已有云端实体，
  `"local"` 用带后缀的唯一编号新建。
- `push op=create` 复用同一映射：`entityId` 传本地 ID，返回的 `entityId` 是云端 ID；
  不同 mutation id 重放同一本地 ID 也只建一次。之后的 update/delete 可继续用本地 ID，
  服务端按映射改写到云端实体。

## 客户端冲突选择（AND-8）

`apps/web/src/lib/sync/engine.ts` 的 `syncNow()` 固定先 pull 再 push。pull 到的变更若与
outbox 中同一实体同一字段冲突，会阻塞该 mutation 并产生 conflict；UI 必须选择：

- 保留本地：重基 `baseVersion` / `clientAt` 后推送；
- 采用云端：丢弃冲突字段（或整条删除 mutation），应用返回的远端值。

未选择前不会静默覆盖手机更新；`failed()` / `retry()` 提供失败重试。

## 完整导入与跨端引用（TAN-11175）

- `items[].entityType` 支持 `team / project / milestone / issue / comment`；
  apply 按 team → project → milestone → issue → comment 的依赖顺序执行。
- 本地 `projectId`、`milestoneId`、`parentId`、评论 `issueId` / `parentId`
  一律按 `(team_id, entity_type, local_id)` 映射改写为云端 ID；映射缺失但云端已有同 ID
  实体时允许直连，不再把缺失项目置空。
- `team` 条目只建立「本地团队 ID → 已存在云端团队」映射：优先 `cloudTeamId`，
  其次同 ID / 同 key；不会在同步链路上创建团队。
- 评论导入/推送会保留真实 `authorType` / `authorId`；`op=update` 编辑正文并递增版本，
  `op=delete` 软删除；重复 create/update/delete 都是 no-op，不重复写事件。
- `GET /api/sync/export` 的 `entityTypes` 逗号分隔，支持五类实体与 894+ 存量分批导出；
  缺省仍为 `issue`，兼容 AND-8 客户端。

## 项目 / 里程碑事件（TAN-11175）

- `recordChange` 对 `project` / `milestone` 的创建、更新、归档、删除在同一事务桥接
  `sync_changes`；事件 fields 带 `projectId`，项目带 `teamIds`，里程碑带父项目。
- 项目可归属多个团队：事件按 `project_teams` 逐团队 fan-out，每个团队只能 pull 到
  自己的那条事件；快照同步按团队范围过滤。
- `POST /api/sync/push` 接受 `entityType=project|milestone` 的 create/update/delete；
  项目归档可用 `fields.archived=true/false` 或 `archivedAt`。

## pull 回写防回环（TAN-11175）

- `GET /api/sync/pull` 每条 change 带 `clientId`、`deviceId`、`teamId` 与
  `origin: { clientId, deviceId }`，客户端应用远端事件时记录该 `seq`。
- 若应用后误把同一变更再次入 outbox，推送时带
  `origin: "pull"` + `echoOfSeq: <seq>`。服务端校验实体一致、重叠字段值一致后
  返回 `suppressed: true`，不写业务表、不写新 `sync_changes`。
- 字段不一致或 seq 不存在时返回 `ok:false`，客户端应去掉抑制标记按真实本地编辑重试，
  避免静默吞掉本地修改。

## 字段映射

客户端协议使用 camelCase（`assigneeType`/`projectId`/`dueAt`…），SQLite 列是 snake_case
（`assignee_type`/`project_id`/`due_at`…）。映射集中在 `fields.ts` 的
`ISSUE_FIELD_COLUMNS`，push 更新、首次导入、基线、活动 diff 全部走映射；新增可同步字段
必须同时加映射与测试。

在线编辑（REST）通过 AND-6 的 `recordChange` 账本桥接为同步事件
（issue/comment/project/milestone）；团队/成员/关系等仍只进账本。

## 桌面后台自动同步（TAN-11178）

- `apps/server/src/modules/sync/worker.ts` 在桌面内置服务 onReady 后自动启动；存在
  TAN-11176 云端会话 + `DAEX_AUTH_API_BASE_URL` 才启用，`DAEX_CLOUD_MODE=1` /
  `DAEX_SERVER_ROLE=cloud` 或 `DAEX_AUTO_SYNC=0` 时关闭。浏览器不打开也持续运行。
- `alignTeams()` 读取云端 `/api/teams`，按本地 team key/name 对齐；云端不存在时
  `POST /api/teams` 创建并写入本地 `sync_id_map(entity_type=team)`。
- 每个进程启动跑一次全量导入：`team → project → milestone → issue → comment`，
  默认每批 150 条，走 `/api/sync/import/apply`；云端映射 + 本地 `sync_id_map` 双重
  幂等，重启/断点重跑不会重复。可通过 `DAEX_SYNC_BATCH_SIZE` 调整。
- 增量：`recordChange` 提交后 `subscribeSyncActivity` 防抖唤醒（默认 1.2s），另有
  默认 5s 定时轮询。push 的 mutation id 由本地 `sync_changes.seq` 稳定生成
  （`pc-<clientId前缀>-<seq>`），网络重试不会重复应用。
- pull 按云端团队分别保存游标；应用远端事件用 `withSyncEventSuppression` 包裹，
  不写新的本地 `sync_changes`，并按 `clientId` 跳过自己刚推送的事件（TAN-11175
  防回环的服务端版本）。单条坏事件记冲突后继续推进游标，不会卡住整页。
- 本地待推送事件与远端变更同实体同字段值不同时，写 `sync_worker_conflicts`；
  未裁决前该字段不自动 push、也不覆盖本地。选择 `local` 会用当前时间重新入队，
  选择 `cloud` 会撤掉本地待推送字段并回写远端值。
- 网络/5xx 指数退避（`DAEX_SYNC_RETRY_BASE_MS` 可调）；401 `TOKEN_EXPIRED` 由
  TAN-11176 `CloudTokenManager.requestWithAuth` 自动刷新并只重放一次；状态接口只
  返回脱敏错误，不输出 token。

后端的 PG 租户 schema 见 `apps/server/src/db/pg/schema.ts` 与 ADR-0006。
