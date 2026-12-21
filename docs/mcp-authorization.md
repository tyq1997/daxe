# 官方 MCP 授权、权限与审计（TAN-10998 / TAN-11075）

公共入口为 `POST /api/mcp`，与已有 Worker 的 `/api/agent-worker/mcp` 并存，后者接口不变。

## 身份与连接

| 身份 | 凭据 | 连接要求 | 能力 |
| --- | --- | --- | --- |
| 本机用户 | 用户登录产生的 access token（`Bearer <jwt>`） | 必须回环地址 + 同源 Host/Origin | 继承用户全部团队与读写角色 |
| 外部 Agent | Worker 密钥（`Bearer daxe_agent_...`） | 回环地址或 HTTPS | 仅限该 Agent 所属团队，复用 Worker 认领语义 |
| 作用域凭据 | `Bearer daxe_mcp_...` | `binding=local` 仅回环；`binding=remote` 必须 HTTPS | 按签发时的能力 scope + teamIds/projectIds/agentIds 或个人模式限制 |

远程部署可设 `DAEX_MCP_TRUST_PROXY=1`，此时接受 `x-forwarded-proto: https`（仅在反向代理可信时使用）。否则只认真实 TLS。默认服务不注册 `/api/mcp`，需显式 `DAEX_ENABLE_LOCAL_MCP=1`。

## 凭据管理（需用户登录态）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/mcp/credentials` | `{name, scopes, teamIds?, projectIds?, agentIds?, personal?, binding:"local"\|"remote", ttlSeconds}`，明文令牌只返回一次 |
| GET | `/api/mcp/credentials` | 当前用户的凭据列表，不含 token |
| POST | `/api/mcp/credentials/:id/rotate` | 轮换；旧令牌下次调用立即 401 |
| DELETE | `/api/mcp/credentials/:id` | 撤销；下次调用立即 401 |
| GET | `/api/mcp/audit` | 当前用户的 MCP 调用审计，可按 `teamId` 过滤 |
| GET | `/api/mcp/audit?scope=team-workers&teamId=<团队ID>` | 该团队的 owner 或 admin 可查看本团队 Worker 在调用时产生的审计 |

团队 Worker 审计按调用时已认证的 Worker 归属团队筛选。返回行的 `teamId` 表示该调用指向的资源团队，因此拒绝跨团队访问的记录由发起方团队管理员查看。Worker 后续转队时，历史记录仍归原团队。旧版本缺少可验证归属的行只保留在原审计范围内。

`ttlSeconds` 允许 30 至 2592000 秒；未指定 `teamIds` 时取签发时用户所在全部团队。成员关系被移除后，原凭据的作用域快照不会继续授权。

### TAN-11075 scope 模型（无需新迁移）

选择器与能力都写入既有 `scopes_json`，不新增列；未知 scope 解析时丢弃。

| 类别 | 取值 | 含义 |
| --- | --- | --- |
| 粗粒度能力 | `read` / `write` | 兼容旧凭据；`read` 保持旧行为 |
| 细粒度事项能力 | `issue:read` / `issue:create` / `issue:update` / `issue:archive` / `issue:claim` / `issue:approve` | 只授予对应动作；未授予即拒绝，粗粒度 `write`/`read` 仍兼容既有签发 |
| 团队选择器 | `teamIds` 快照 | 沿用成员关系实时复核；跨团队目标 403/404 |
| 项目选择器 | `project:<projectId>` | 由 `projectIds` 生成；目标项目必须在授权团队内，事项工具收窄到该项目 |
| 执行器选择器 | `executor:<agentId>` | 由 `agentIds` 生成；桥接连接按 `agentId` 自动附带，Worker 只能代表该 Agent |
| 个人模式 | `personal` | 无团队用户可签发；仅允许 `get_workspace_info` / `revoke_current_credential`，团队资源一律拒绝 |

项目与执行器选择器只在签发时校验归属；调用时 `authorizeTool()` 在角色权限之前先校验能力 scope 与选择器。审批工具 `approve_issue` 需要 `issue:approve`（或粗粒度 `write`）与 `issue.triage` 角色权限，默认通过推进到团队终态、驳回返回可认领状态。

## 工具门禁与审计

每次工具调用先按顺序校验：作用域（写工具需要 `write`）→ 团队范围快照 → 成员关系与 `teams/roles.ts` 权限 → 目标与关联 ID（复用 `authz/policy.ts`）。失败返回 MCP 工具错误 `{code,message}`，HTTP 层失败返回统一 `{error:{code,message}}`。

新增业务工具必须先登记到 `MCP_TOOL_POLICIES`（`scope`、`permission`、可选 `actionScope`/`resource`/`idField`），再接到 MCP server，避免绕过门禁。TAN-11075 后已登记 37 个工具（含 `approve_issue`），其中事项读/建/改/归档/认领/审批均有 `actionScope`。

每次 HTTP 调用写入 `mcp_call_audit`：操作者类型/ID、凭据 ID、认证方式、团队、工具、方法、结果、状态码与错误码；白名单详情另含 `projectId`、`agentId`、资源 `id`/`identifier` 与个人模式标记。详情字段走白名单和二次脱敏；凭据与知识库原文不落库。迁移为 `0031_mcp_auth.sql`，令牌只存 sha256。

## 已验证情形

匿名、过期、撤销、轮换、只读调用写工具、跨团队账户、外部 Agent 越权、本机凭据非回环、远程凭据明文 HTTP 均被拒绝；合法调用可在审计中按操作者/团队/工具追溯。远程 HTTPS 经可信代理转发的路径已覆盖。

TAN-11075 新增实测：细粒度事项 scope 的允许与拒绝、项目/执行器选择器隔离、跨团队拒绝、`approve_issue` 状态流转、撤销与轮换即时生效、个人模式摘要允许而团队工具拒绝、真实 Agent Worker 凭 `issue:claim` 认领成功而只读 Worker 被拒。命令与结果见 [TAN-11075 验收报告](acceptance/TAN-11075-mcp-scope.md)。
