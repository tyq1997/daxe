# 设备模块（TAN-9892 / M8-1 / AND-4）

## 凭证与连接（不把长期 token 放 URL）

- 设备端（Node）：WebSocket 子协议 `Sec-WebSocket-Protocol: daex.device.<deviceToken>`；
- 浏览器 ws：`POST /api/devices/tunnel-ticket`（`Authorization: Bearer <deviceToken>`）换
  **30 秒、一次性** ticket，再 `GET /api/devices/tunnel?ticket=...`；
- 服务端也接受 `Authorization: Bearer <deviceToken>`（非浏览器客户端）；
- `?token=<deviceToken>` 被明确拒绝（4001）：避免 Fastify/nginx 访问日志、代理缓存记录长期凭证。
  部署时访问日志只需记录路径，不要记录 query；本服务不依赖任何 query token。

## 管理接口鉴权与范围

- `POST /api/devices/pairing`、`POST /api/devices/register`、`GET /api/devices`、
  `GET /api/devices/:id`、`POST /api/devices/:id/revoke`、`GET /api/devices/:id/agents`、
  `POST /api/devices/:id/agents`
  需要 **dashboard 静态 token（x-daex-token）或 M7 用户 JWT（Authorization: Bearer）**，否则 401；
- `POST /api/devices/pair` 只需要一次性配对码（设备侧没有 dashboard 凭证）；
- `POST /api/devices/tunnel-ticket` 只需要设备 Bearer token。

## 登录后自动入云（TAN-11181 / M7-1）

- 桌面端登录后调用 `POST /api/devices/register`，提交稳定 `fingerprint`（或 `installId`）、
  `name/version`，可选 `teamId`；服务端按 `ownerId + fingerprint` 幂等复用设备行，
  返回 `{ device, token, deviceToken, created }`；
- 同一指纹重复注册不新增设备行，只轮换 device token：旧 token 立即失效，旧隧道以 4001
  `device re-registered` 断开；已吊销设备不会因自动注册复活（409）；
- `teamId` 必须是当前 JWT 用户真实加入的团队；个人设备不能把 Agent 写到未加入的团队。

## 归属与多租户

`devices` / `pairing_codes` 记录 `owner_id`（dashboard token → `dashboard`，用户 JWT → 用户 id）与
`team_id`。AND-4 起管理范围由身份推导：

1. dashboard 静态 token 仍是全局管理员；
2. 用户 JWT + `x-daex-team`：只返回该团队成员团队的设备（必须真的是成员，伪造 header 不扩大权限）；
3. 用户 JWT 未指定团队：从 `memberships` 推导全部成员团队，并额外包含本人的个人设备
   （`team_id IS NULL AND owner_id = 用户`）；
4. 团队设备不会因为 owner 相同而在移出团队后继续可见；跨团队 `GET`/`revoke`/Agent 探测统一 404。

## 在线租约与心跳（`device_leases`）

- 隧道建立时写 `connection_id`、`connected_at`、`expires_at`，之后每个心跳续租（默认 TTL 60s）；
- `devices.status` 仅做兼容镜像；读接口以租约推导：`revoked` > 有效租约 `online` > `offline`；
- `connectionState`、`heartbeatAt`、`leaseExpiresAt` 分开返回，便于客户端展示“连接正常但心跳陈旧”；
- 同一 `connection_id` 才能续租/结束租约：旧连接迟到的 heartbeat、close 不会覆盖新连接；
- 服务进程重启后首次取设备服务会执行 `recoverOrphanedLeases`，把残留 connected 租约置为 disconnected，
  避免重启后显示假在线；
- 超过 TTL 的租约读接口立即推导 `offline`，`expireLeases()` 可把结果落库。

## 重新配对、解绑与旧订阅

- 同一 fingerprint 重新配对复用设备记录，但轮换 token；`POST /api/devices/pair` 会立即以 4001
  关闭旧隧道，旧 token 无法再建立隧道；
- `POST /api/devices/:id/revoke` 立即写 `revoked`、结束租约、清空能力快照在线标记，并以 4001 断开
  当前隧道；之后设备 token、Worker 注册、Agent 探测全部拒绝；
- 配对码消费与设备写入在同一事务内完成，条件更新保证同一个码只能使用一次；过期返回 410
  `PAIR_EXPIRED`，已使用返回 409 `CONFLICT`。

## 智能体能力与可选模型（`device_agent_capabilities`）

- PC 的 `DeviceTunnel` 每 30s 刷新本机 Agent 快照，并随心跳发送
  `{"type":"heartbeat","agents":[{"kind","installed","version","login","models","concurrency","status"}]}`；
- 数组是权威快照：本次未出现的 Agent 立即置 `offline`，同时把绑定 `agents` 的 health/connection_state
  降级，因此“电脑在线但智能体掉线”不需要等 120s 心跳超时；
- 快照按 `owner_id` / `team_id` / `device_id` / `agent_id` 关联；绑定 Agent 的
  `available_models` 与 PC 上报模型合并，去重后作为可选模型返回；离线时快照保留在库中供重连后
  对账/审计，但读取接口按契约返回 409，不会把旧快照伪装成在线能力；
- `GET /api/devices/:id/agents` 在设备离线/解绑时返回 **409 `DEVICE_OFFLINE`**，即使有缓存也不
  回退服务端本机 Agent；在线探测成功后同时刷新能力快照；
- `GET /api/agents/status?deviceId=...&teamId=...` 支持按设备/团队过滤；绑定设备离线或解绑时，
  Agent 状态直接为 `offline`，权限与展示同时收紧。

## 桌面库已配置智能体同步（TAN-11181 / M7-1）

- CLI 探针继续走 `agents` 数组；桌面库实际配置的智能体清单走 `localAgents` 数组：
  `{ localAgentId, name, adapterType, teamId, enabled, status, models, defaultModel, chatBridgeReady }`；
- `adapterType` 支持 `dsh / workbuddy / codex / claude / gemini / coze / antigravity / external`；
- 云端按 `(owner_user_id, device_id, local_agent_id)` 幂等 upsert `agents`，并把同一快照写入
  `device_agent_capabilities`（`source=local`，主键含 `local_agent_id`，同类型可存在多个）；
- `external` 等远程类型只有 `chatBridgeReady=true` 才判为可用；`enabled=false` 立即 `paused`；
- 快照消失的本地 Agent、隧道断开/租约过期/吊销都会立即把能力与绑定 Agent 置为 `offline`，
  `/api/devices/:id/agents` 返回 **409 `DEVICE_OFFLINE`**，不会用缓存冒充在线；
- 跨团队/跨账号读取设备或设备 Agent 返回 `404`；同一账号查询不属于该设备的团队返回 `403`。

## 迁移与测试

- 迁移：`apps/server/drizzle/0079_device_lease_capabilities.sql`、
  `apps/server/drizzle/0090_device_agent_local_sync.sql`（回滚见 `drizzle/down/`）；
- 回归：`apps/server/src/modules/devices/device-lease.test.ts`（配对码、租约、旧连接、旧设备重配、
  电脑在线但智能体掉线、解绑、owner/team 权限）；
- Agent 探测与模型合并：`apps/server/src/modules/devices/agents.test.ts`；
- 自动入云与本机配置同步：`apps/server/src/modules/devices/auto-cloud-sync.test.ts`；
- PC 上报快照：`packages/device-agent/src/tunnel.test.ts`。

ADR-0006 / 后端 PG schema 见 `apps/server/src/db/pg/schema.ts`。
