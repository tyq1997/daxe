# ADR-0006：服务端权威源与离线冲突策略

- 状态：Proposed（待 M6-1 schema/迁移落地后转 Accepted）
- 日期：2026-11-28
- 决策人：daxe M6（TAN-9884 / TAN-10051）
- 关联：ADR-0002（本地 SQLite）、ADR-0004（密钥保险库）、ADR-0005（MCP 控制面）

## 0. 一句话结论

**服务端 PostgreSQL 是唯一权威源（authority）；本地 SQLite 退化为「离线缓存 + 待同步 outbox」。**
冲突处理采用 **「实体乐观锁 + 字段级合并」**：不同字段的并发修改自动合并；同一字段冲突返回 `409 CONFLICT` 并保留双方值供用户选择；删除用 tombstone 传播，禁止「删了又复活」。
任何时刻都保留一条可执行的**回滚路径**：`DAEX_AUTHORITY=sqlite` 即可退回本地权威（见 §4）。

---

## 1. 背景与约束

- M5 之前：单机、零运维，SQLite 为唯一库（ADR-0002），服务端只跑在用户本机；这满足「本地优先」，但无法团队协作、无法多设备。
- M6 起：同一 workspace 内多用户/多设备共享 issue、评论、运行记录；需要服务端权威与离线可用。
- 现网两套环境（运维已交付）：
  - **124.221.30.39**：跳板/运维机（Ubuntu，nginx 共用，`/opt` 下已有 dashboard、bridge、caiduoduo 等服务）；**不是** daxe 业务后端。
  - **43.142.98.233**：daxe 生产后端，域名 `www.daxe.online`，systemd `daxe`，HTTPS 已启用（TrustAsia DV，至 2027-02-25）。
- 已存在的能力：Issue 的 `version` 乐观锁（SQLite 当前实现）、`team_id` 外键、活动流 `activities`、运行日志 `run_events`。
- 约束：
  - 不把大文件（附件、日志包）写 PG，走对象存储；
  - 密钥仍走 ADR-0004 保险库，不进 PG 明文；
  - 纯本地模式必须继续可用（无网/无服务端时能离线读写，恢复后同步）。

## 2. 拓扑与职责

```
                       ┌─────────────────────────────┐
  用户浏览器/桌面端 ──▶ │ 反向代理（nginx/Caddy, TLS） │ 43.142.98.233:443  www.daxe.online
                       └──────────────┬──────────────┘
                                      │
                     ┌────────────────▼─────────────────┐
                     │ daxe Server（Node/Fastify）       │ 43.142.98.233（systemd daxe）
                     │ - REST / SSE /v1 网关             │
                     │ - 鉴权、workspace/team 解析       │
                     └───┬───────────┬───────────┬──────┘
                         │           │           │
             ┌───────────▼──┐  ┌─────▼─────┐  ┌──▼────────────────┐
             │ PostgreSQL   │  │ Redis     │  │ 对象存储（S3 兼容）│
             │ 唯一权威源    │  │ 会话/队列  │  │ 附件/日志/导出包   │
             └──────────────┘  └───────────┘  └───────────────────┘
```

| 组件 | 职责 | 部署位置 | 备注 |
| --- | --- | --- | --- |
| 反向代理 | TLS 终止、域名/证书、限流、SSE 不缓冲 | 43.142.98.233（与后端同机，nginx） | 124 上的 nginx 只服务运维面板/桥，不承载 daxe 业务流量 |
| daxe Server | REST/SSE、鉴权、租户解析、事务边界 | 43.142.98.233 systemd `daxe` | 单进程写库；水平扩容前先拆只读副本 |
| PostgreSQL | **唯一权威源**：teams/users/projects/issues/comments/activities/runs… | 同机或托管 PG（43 优先；灾备可放 124 独立实例） | 每日全量 + WAL 归档；迁移用 drizzle |
| Redis | 会话/SSE 多实例广播、派单队列、限流计数 | 43.142.98.233（同机，bind 127.0.0.1） | 允许丢失（队列可从 PG 重建），不存权威业务数据 |
| 对象存储 | 附件、运行日志包、导出、备份归档 | 腾讯云 COS（推荐）或 43 本地 MinIO | 只存对象，元数据（路径/大小/sha256）在 PG |
| 本地 SQLite | 离线缓存 + outbox；单机/无网模式 | 用户设备 | 不是权威源（除回滚模式），可随时从 PG 重建 |

### 2.1 两处环境的定位

| 环境 | 定位 | daxe 相关职责 |
| --- | --- | --- |
| **124.221.30.39** | 跳板/运维/调度机 | 运行 linear-bridge、agent-dashboard、发布脚本；**不部署 daxe 业务库**；可作为 PG 灾备/备份拉取点与 SSH 隧道入口 |
| **43.142.98.233** | daxe 生产 | `daxe` 服务、PostgreSQL、Redis、对象存储客户端、nginx TLS；域名 `www.daxe.online` |

> 任何「在 124 上起 daxe PG」的方案都只用于灾备演练，不作为生产权威；生产权威固定 43。

## 3. 租户模型（workspace / team / user / member）

层级与不变量（后续 schema 单直接引用）：

```
workspace 1 ── n team 1 ── n member n ── 1 user
     │                │
     └── 计费/SSO/配额 └── 业务数据隔离边界（team_id）
```

| 实体 | 主键 | 关键字段 | 说明 |
| --- | --- | --- | --- |
| `workspaces` | `id` | `name`, `slug`, `plan`, `created_at` | 计费/SSO/配额边界；一个部署可含多个 workspace |
| `teams` | `id` | `workspace_id` FK, `key`（DCL）, `name` | **数据隔离边界**；`key` 在 workspace 内唯一 |
| `users` | `id` | `email`（唯一）, `name`, `avatar_url` | 全局身份，跨 workspace 复用 |
| `members` | `(team_id,user_id)` | `role`（owner/admin/member/viewer）, `status` | 用户加入 team 的关系与角色 |
| 业务表 | `id` | **`team_id` NOT NULL FK** | issues/projects/labels/comments/activities/runs/… 全部带 `team_id` |

**`team_id` 贯穿规则（强制）**

1. 所有业务表必须有 `team_id`，且 `NOT NULL REFERENCES teams(id)`；禁止可空（历史数据迁移时先回填）。
2. 唯一约束按 team 作用域：如 `labels(team_id, name)`、`teams(workspace_id, key)`、`issues(team_id, identifier)`。
3. 所有查询/写入必须带 `team_id = :currentTeam`；服务端在鉴权中间件解析 `team_id`，**禁止**信任客户端传入的 team（防越权）。
4. 跨 team 访问统一返回 `404`（不泄露存在性）；审计写 `activities` 时也带 `team_id`。
5. 对象存储 key 前缀 `team/<team_id>/...`；Redis key 前缀 `t:<team_id>:`；日志脱敏后同样带 team 维度。
6. 删除 team 走软删 + 异步清理（PG 级联/对象存储生命周期），不物理删用户。

## 4. 权威源与写入路径

### 4.1 在线（authority = postgres）

```
客户端写 → 反向代理 → Server 鉴权/租户解析
        → 事务：校验 version → 写 PG → 写 activities/审计
        → 返回新 version + updated_at
        → 异步：发布 SSE / 入队（Redis）
```

- **唯一写入口**：Server。客户端不得直连 PG；桌面端/本地 CLI 只能走 REST。
- **事务边界**：一个聚合一次事务（issue + labels + activity 同事务）；跨聚合用 outbox/saga，不分布式事务。
- **乐观锁**：客户端提交 `version`；`UPDATE ... WHERE id=? AND team_id=? AND version=?`，0 行即 `409`。
- **幂等**：写请求带 `Idempotency-Key`（或客户端 mutation id），PG 侧 `idempotency_keys(team_id,key)` 去重，避免离线重放重复写入。

### 4.2 离线（本地 SQLite = 缓存 + outbox）

- 读：优先本地 SQLite（含上次同步快照）；标记 `stale` 的实体后台刷新。
- 写：先写本地（`pending` 状态）+ 追加 `outbox(op_id, method, path, body, base_version, created_at)`；UI 立即反馈，联网后按序回放。
- 同步：拉取 `since=cursor` 增量（服务端返回 `changes[] + nextCursor`）；回放 outbox；成功后清理本地 pending。
- 初始化/重建：`GET /api/sync/snapshot?team=` 分页导出全量（或按 project 拉取），SQLite 侧 `VACUUM INTO` 备份后再替换。

## 5. 离线冲突策略

### 5.1 候选方案

| 方案 | 行为 | 优点 | 缺点 |
| --- | --- | --- | --- |
| A. Last-write-wins（整行） | 服务端按 `updated_at` 覆盖 | 实现最简单 | 静默丢字段；对 issue 描述/状态不可接受 |
| B. 字段级合并 + 冲突拒绝 | 不同字段自动合并；同字段 409 并保留双方 | 不丢数据、可解释 | 需要客户端处理冲突 UI |
| C. 纯拒绝（离线禁写） | 离线只读 | 无冲突 | 违背「离线可用」目标 |

### 5.2 决策：B（字段级合并 + 同字段 409）

理由：

1. Issue/项目是**多人协作 + 长文本**场景，整行 LWW 会静默覆盖同事的描述/评论（不可接受）。
2. 已有 `version` 乐观锁与 `activities` 字段 diff，字段级合并的改造成本低。
3. 冲突是低频事件，值得用一次「选择保留哪边」的交互换取不丢数据。

**合并规则**

- 请求携带 `baseVersion` 与本次修改的字段集合 `changedFields`。
- 服务端比较 `baseVersion` 与当前 `version`：
  - 相同 → 直接写，`version+1`。
  - 不同 → 计算「服务端自 base 以来变更的字段」与 `changedFields`：
    - 交集为空 → 字段级合并（只写 `changedFields`），`version+1`，返回 `merged: true`；
    - 交集非空 → `409 CONFLICT`，返回 `{ current, yourChanges, conflictFields }`，客户端弹窗「保留我的 / 保留服务端 / 手动合并」。
- 删除：软删 `deleted_at` + tombstone；离线端若基于旧版本编辑已删除实体 → `409 GONE`，提示恢复或放弃。
- 评论：追加型数据不做合并，按服务端顺序追加；离线评论带 `client_created_at` 与 `op_id` 幂等。
- 冲突解决结果写 `activities`（`issue.conflict_resolved`），便于审计。

### 5.3 客户端冲突 UI（最小要求）

1. 顶部提示「N 条离线修改存在冲突」；
2. 列表逐条展示字段 diff（我的值 / 服务端值）；
3. 支持「全部保留我的 / 全部保留服务端 / 逐字段选择」；
4. 解决后重放 outbox，失败项保留在「待处理」不静默丢弃。

## 6. 回滚：从 PG 权威退回本地权威

触发条件：PG 故障且短时间无法恢复、或团队决定回到单机模式。目标 RTO ≤ 30 分钟，RPO ≤ 最近一次备份/增量。

**可执行步骤**

1. **冻结写入**：服务端置只读（`DAEX_AUTHORITY_READONLY=1` 或维护页），停止派单/运行；通知客户端进入离线模式（写本地 outbox）。
2. **导出权威数据**：`pg_dump --format=custom --no-owner` 全量 + WAL 归档位置记录；对象存储清单（`team/` 前缀）导出 sha256 列表。
3. **转换到 SQLite**：运行 `scripts/pg-to-sqlite.mjs`（M6-1 交付）按 `team_id` 逐 team 导出 `.db`；校验行数与关键聚合 checksum（issues/comments/activities）。
4. **切换权威开关**：43 上 `DAEX_AUTHORITY=sqlite`、`DAEX_DB_PATH=/data/daex.db`，重启 `daxe`；nginx 保持；客户端改为直连/本机模式（或桌面端内置 server）。
5. **验证**：
   - `GET /health` 200；`/api/issues?limit=1` 与导出前一致；
   - 随机抽 3 个 issue 对比评论数/更新时间；
   - 新建/编辑/评论各一次，确认 `activities` 写入。
6. **回滚后同步**：本地 outbox 中未同步写保留；PG 恢复后若决定回到 PG 权威，按 §4.1 反向导入（`sqlite-to-pg.mjs`）并做逐 team checksum，再切回 `DAEX_AUTHORITY=postgres`。
7. **保留证据**：pg_dump、SQLite 文件、sha256、切换时间线写入 `docs/release/incident-<date>.md`；PG 数据**不删除**，保留 ≥7 天。

**不可逆操作禁止**：回滚过程中不执行 `DROP DATABASE`、不清空对象存储、不删除 outbox。

## 7. 用远程 PG 替代本地 compose 执行迁移（human-228f3f13 方案①）

本机无 Docker 时，不阻塞 schema/迁移验收：

1. 在 43（或 124 的独立实例）创建**专用库与账号**：
   `CREATE DATABASE daex_migrate; CREATE USER daex_migrate WITH PASSWORD '***'; GRANT ALL ON DATABASE daex_migrate TO daex_migrate;`
   （每个环境独立库：`daex_dev` / `daex_staging` / `daex_prod`，禁止共用。）
2. 本机通过 SSH 隧道连远程（不暴露 5432 公网）：
   `ssh -N -L 55432:127.0.0.1:5432 ubuntu@43.142.98.233`
3. 设置 `DATABASE_URL=postgres://daex_migrate:***@127.0.0.1:55432/daex_migrate`，执行：
   - `pnpm --filter @daex/server drizzle-kit generate`（本地生成 SQL）
   - `pnpm --filter @daex/server drizzle-kit migrate`（对远程库执行）
4. 验收口径（供 TAN-9884 引用）：
   - 迁移在**空库**与**已有 v0 schema 库**各执行一次，均成功且 `drizzle.__drizzle_migrations` 记录一致；
   - `psql -c '\dt'` 关键表存在；`SELECT count(*) FROM information_schema.columns WHERE table_name='issues'` 与 schema 定义一致；
   - 迁移后跑一次 API 冒烟（`/health`、创建 issue、评论、运行记录写入）；
   - 迁移脚本必须幂等（重复执行不报错），失败可回滚到备份点（`pg_dump` 先备份）。
5. 安全：迁移账号仅 DDL/DML 于专用库；密码走环境变量/密钥库，不写仓库；隧道用完即关；操作前后记录 `\l`、`\dt` 与迁移 hash。

## 8. 后果与未决项

- 正面：权威源清晰、离线可用、冲突可解释、回滚可执行；租户边界在 schema 层强制。
- 负面：需要维护 outbox/增量同步/冲突 UI；PG/Redis/对象存储带来运维成本；单进程写库限制水平扩展。
- 未决（后续单）：
  - `workspaces` 与计费/SSO 的映射；
  - PG 分区/归档策略（activities、run_events 增长快）；
  - 多实例 SSE 广播（Redis pub/sub）与只读副本；
  - `pg-to-sqlite` / `sqlite-to-pg` 转换脚本的实现与逐 team checksum 规范。