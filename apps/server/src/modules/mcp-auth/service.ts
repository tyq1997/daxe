/**
 * TAN-10998 / TAN-11075：官方 MCP 的身份、作用域与撤销。
 *
 * - 用户 JWT：本机会话，继承用户全部团队与读写能力；
 * - 外部 Agent 密钥：复用 agent_worker_keys，仅限所属团队；
 * - 作用域凭据：只存哈希，绑定能力 scope + 团队/项目/执行器选择器，到期/撤销/轮换立即生效。
 *
 * scope 分两层：能力（read/write 与 issue:* 细粒度动作）和选择器
 * （project:<id>、executor:<agentId>、personal）。选择器与团队快照一起
 * 存放在既有列里，不需要为新维度再做迁移；未知 scope 一律丢弃（fail-closed）。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { appError, AppError } from '../../http/errors.ts';
import { AuthError } from '../auth/service.ts';
import { authorize, resolveRole, type ResourceType } from '../authz/policy.ts';
import { can, type Permission } from '../teams/roles.ts';
import { z } from 'zod';

/** 能力 scope：粗粒度旧作用域 + TAN-11075 细粒度事项动作。 */
export const MCP_SCOPES = [
  'read', 'write',
  'issue:read', 'issue:create', 'issue:update', 'issue:archive', 'issue:claim', 'issue:approve', 'issue:dispatch',
] as const;
export type McpScope = (typeof MCP_SCOPES)[number];
/** 选择器 scope：不单独授予能力，只收窄能力可触达的资源。 */
export const PERSONAL_SCOPE = 'personal';
export const PROJECT_SCOPE_PREFIX = 'project:';
export const EXECUTOR_SCOPE_PREFIX = 'executor:';
const SCOPE_VALUES = new Set<string>([...MCP_SCOPES, PERSONAL_SCOPE]);
const isSelector = (scope: string): boolean =>
  scope.startsWith(PROJECT_SCOPE_PREFIX) || scope.startsWith(EXECUTOR_SCOPE_PREFIX);

export const MCP_BINDINGS = ['local', 'remote'] as const;
export type McpBinding = (typeof MCP_BINDINGS)[number];
export type McpAuthMethod = 'jwt' | 'mcp_token' | 'worker_key';

export interface McpIdentity {
  readonly kind: 'user' | 'agent';
  readonly id: string;
  readonly displayName: string;
  readonly authMethod: McpAuthMethod;
  readonly credentialId: string | null;
  readonly scopes: readonly string[];
  readonly teamIds: readonly string[];
  readonly binding: McpBinding | null;
  /** TAN-11075：项目/执行器选择器与个人模式；旧身份构造点可缺省，按空处理。 */
  readonly projectIds?: readonly string[];
  readonly executorIds?: readonly string[];
  readonly personal?: boolean;
  /** 仅本机 Daxe 为授权用户启动的临时 Agent 凭据使用。 */
  readonly actingUserId?: string;
  readonly allowedTools?: readonly string[];
}

export interface McpToolPolicy {
  readonly scope: McpScope;
  readonly permission: Permission;
  /** TAN-11075：细粒度动作 scope；签发该 scope 即可调用，粗粒度 write/read 仍兼容。 */
  readonly actionScope?: McpScope;
  readonly resource?: ResourceType;
  readonly action?: 'read' | 'write' | 'delete';
  readonly idField?: string;
  /** 回放复核失败时是否拒绝；false 表示丢弃旧结果并按新请求执行。 */
  readonly replayOnStale?: boolean;
}

/** TAN-11075：个人（无团队）模式只开放工作区摘要与自撤销，团队资源一律拒绝。 */
export const PERSONAL_MODE_TOOLS = new Set(['get_workspace_info', 'get_daxe_mcp_guide', 'search_common_memory', 'revoke_current_credential']);

/**
 * 工具策略表：所有官方 MCP 工具必须在此登记。
 * TAN-10999 的业务工具只声明作用域与团队权限；资源级校验在工具内部用
 * 解析后的内部 ID 调用 authorize()，避免外部 ID 绕过资源门禁。
 */
export const MCP_TOOL_POLICIES: Readonly<Record<string, McpToolPolicy>> = {
  get_workspace_info: { scope: 'read', permission: 'team.read' },
  revoke_current_credential: { scope: 'write', permission: 'settings.update' },
  // TAN-10999：团队与成员
  list_teams: { scope: 'read', permission: 'team.read' },
  list_team_members: { scope: 'read', permission: 'team.read' },
  // TAN-10999 / TAN-11075：事项（细粒度动作 scope 覆盖读/创建/更新/归档/认领/审批）
  search_issues: { scope: 'read', permission: 'issue.read', actionScope: 'issue:read' },
  get_issue: { scope: 'read', permission: 'issue.read', actionScope: 'issue:read' },
  create_issue: { scope: 'write', permission: 'issue.write', actionScope: 'issue:create' },
  update_issue: { scope: 'write', permission: 'issue.write', actionScope: 'issue:update' },
  set_issue_state: { scope: 'write', permission: 'issue.write', actionScope: 'issue:update' },
  // TAN-10999：项目与里程碑
  list_projects: { scope: 'read', permission: 'team.read' },
  get_project: { scope: 'read', permission: 'team.read' },
  create_project: { scope: 'write', permission: 'team.update' },
  update_project: { scope: 'write', permission: 'team.update' },
  list_milestones: { scope: 'read', permission: 'team.read' },
  create_milestone: { scope: 'write', permission: 'team.update' },
  update_milestone: { scope: 'write', permission: 'team.update' },
  // TAN-10999：标签与评论
  list_labels: { scope: 'read', permission: 'team.read' },
  set_issue_labels: { scope: 'write', permission: 'issue.write' },
  list_comments: { scope: 'read', permission: 'issue.read' },
  add_comment: { scope: 'write', permission: 'issue.write' },
  list_issue_relations: { scope: 'read', permission: 'issue.read', actionScope: 'issue:read' },
  add_issue_relation: { scope: 'write', permission: 'issue.write', actionScope: 'issue:update' },
  remove_issue_relation: { scope: 'write', permission: 'issue.write', actionScope: 'issue:update' },
  create_label: { scope: 'write', permission: 'settings.update' },
  update_label: { scope: 'write', permission: 'settings.update' },
  list_cycles: { scope: 'read', permission: 'team.read' },
  resolve_patrol_blocker: { scope: 'write', permission: 'settings.update' },
  create_patrol_task: { scope: 'write', permission: 'settings.update' },
  update_patrol_capacity: { scope: 'write', permission: 'settings.update' },
  set_patrol_enabled: { scope: 'write', permission: 'settings.update' },
  get_patrol_queue: { scope: 'read', permission: 'issue.read' },
  get_patrol_health: { scope: 'read', permission: 'team.read' },
  scan_patrol: { scope: 'write', permission: 'settings.update' },
  rename_patrol: { scope: 'write', permission: 'settings.update' },
  set_patrol_archived: { scope: 'write', permission: 'settings.update' },
  run_patrol_blocker_action: { scope: 'write', permission: 'settings.update' },
  cancel_patrol_execution: { scope: 'write', permission: 'settings.update' },
  stop_failed_patrol_review: { scope: 'write', permission: 'settings.update' },
  list_runs: { scope: 'read', permission: 'issue.read', actionScope: 'issue:read' },
  get_run: { scope: 'read', permission: 'issue.read', actionScope: 'issue:read' },
  list_run_events: { scope: 'read', permission: 'issue.read', actionScope: 'issue:read' },
  cancel_run: { scope: 'write', permission: 'run.execute' },
  list_patrol_blockers: { scope: 'read', permission: 'team.read' },
  get_dispatch_status: { scope: 'read', permission: 'issue.read', actionScope: 'issue:read' },
  get_patrol_status: { scope: 'read', permission: 'issue.read', actionScope: 'issue:read' },
  list_patrol_tasks: { scope: 'read', permission: 'team.read' },
  list_patrol_logs: { scope: 'read', permission: 'team.read' },
  list_agents: { scope: 'read', permission: 'team.read' },
  list_agent_models: { scope: 'read', permission: 'team.read' },
  list_agent_sessions: { scope: 'read', permission: 'team.read' },
  read_agent_session: { scope: 'read', permission: 'team.read' },
  dispatch_issue_to_agent: { scope: 'write', permission: 'issue.write', actionScope: 'issue:dispatch' },
  // TAN-11128：Worker 接入时登记自己的可用模型；只写自身管理字段，不派单、不改事项。
  // 不引入新的细粒度 scope：团队读权限即可登记，越权边界由服务层（只能登记自己）兜住。
  register_agent_models: { scope: 'write', permission: 'team.read', actionScope: 'write' },
  // TAN-11000：知识库与团队记忆
  list_kb_collections: { scope: 'read', permission: 'team.read' },
  search_kb: { scope: 'read', permission: 'team.read' },
  get_kb_document: { scope: 'read', permission: 'team.read' },
  get_memory_status: { scope: 'read', permission: 'team.read' },
  get_daxe_mcp_guide: { scope: 'read', permission: 'team.read' },
  search_common_memory: { scope: 'read', permission: 'team.read' },
  search_team_memory: { scope: 'read', permission: 'team.read' },
  save_team_memory: { scope: 'write', permission: 'issue.write' },
  // TAN-11000 / TAN-11075：Agent 认领、续租、释放与上报
  claim_issue: { scope: 'write', permission: 'run.execute', actionScope: 'issue:claim', replayOnStale: false },
  renew_issue_lease: { scope: 'write', permission: 'run.execute', actionScope: 'issue:claim' },
  release_issue_lease: { scope: 'write', permission: 'run.execute', actionScope: 'issue:claim' },
  report_issue_result: { scope: 'write', permission: 'run.execute', actionScope: 'issue:claim' },
  // TAN-11028：调度计划与可恢复移除/永久删除
  plan_issue_dispatch: { scope: 'write', permission: 'issue.write' },
  get_dispatch_plan: { scope: 'read', permission: 'issue.read' },
  apply_dispatch_plan: { scope: 'write', permission: 'issue.write' },
  archive_issue: { scope: 'write', permission: 'issue.write', actionScope: 'issue:archive' },
  restore_issue: { scope: 'write', permission: 'issue.write', actionScope: 'issue:archive' },
  // TAN-11075：事项审批（通过/驳回），复用 issue.triage 角色权限。
  approve_issue: { scope: 'write', permission: 'issue.triage', actionScope: 'issue:approve' },
  // 永久删除复用团队角色里的 issue.delete（仅 owner/admin 默认拥有）。
  delete_issue_permanently: { scope: 'write', permission: 'issue.delete' },
  // Daxe Studio 开发工作台（导入/建站/预览/截图/批注/构建/部署服务器/代码仓库）。
  studio_list_templates: { scope: 'read', permission: 'team.read' },
  studio_list_projects: { scope: 'read', permission: 'team.read' },
  studio_get_project: { scope: 'read', permission: 'team.read' },
  studio_check_env: { scope: 'read', permission: 'team.read' },
  studio_get_status: { scope: 'read', permission: 'team.read' },
  studio_get_errors: { scope: 'read', permission: 'team.read' },
  studio_capture_preview: { scope: 'read', permission: 'team.read' },
  studio_list_annotations: { scope: 'read', permission: 'team.read' },
  studio_get_deploy_config: { scope: 'read', permission: 'team.read' },
  studio_test_deploy: { scope: 'read', permission: 'team.read' },
  studio_get_repo_status: { scope: 'read', permission: 'team.read' },
  studio_create_project: { scope: 'write', permission: 'team.update' },
  studio_import_project: { scope: 'write', permission: 'team.update' },
  studio_delete_project: { scope: 'write', permission: 'team.update' },
  studio_save_project_as_template: { scope: 'write', permission: 'team.update' },
  studio_start_preview: { scope: 'write', permission: 'issue.write' },
  studio_stop_preview: { scope: 'write', permission: 'issue.write' },
  studio_resolve_annotation: { scope: 'write', permission: 'issue.write' },
  studio_build_project: { scope: 'write', permission: 'issue.write' },
  studio_configure_deploy: { scope: 'write', permission: 'team.update' },
  studio_run_deploy: { scope: 'write', permission: 'team.update' },
  studio_stop_deploy: { scope: 'write', permission: 'team.update' },
  studio_configure_repo: { scope: 'write', permission: 'team.update' },
  studio_push_repo: { scope: 'write', permission: 'team.update' },
  // Daxe Studio 数据库管理（测试库 + 生产库 CRUD + 访问密码 + 二次验证）。
  studio_get_database_config: { scope: 'read', permission: 'team.read' },
  studio_test_database: { scope: 'read', permission: 'team.read' },
  studio_list_database_tables: { scope: 'read', permission: 'team.read' },
  studio_prepare_database_confirm: { scope: 'read', permission: 'team.read' },
  studio_configure_database: { scope: 'write', permission: 'team.update' },
  studio_init_test_database: { scope: 'write', permission: 'team.update' },
  studio_query_database_rows: { scope: 'write', permission: 'team.update' },
  studio_insert_database_row: { scope: 'write', permission: 'team.update' },
  studio_update_database_row: { scope: 'write', permission: 'team.update' },
  studio_delete_database_row: { scope: 'write', permission: 'team.update' },
  studio_execute_database_sql: { scope: 'write', permission: 'team.update' },
  studio_list_database_backups: { scope: 'read', permission: 'team.read' },
  studio_backup_database: { scope: 'write', permission: 'team.update' },
  studio_delete_database_backup: { scope: 'write', permission: 'team.update' },
};

/** 业务写入工具（TAN-10999）与 Worker 自有写入工具分开统计，避免误报业务工具已就绪。 */
export const WORKER_MCP_TOOLS = new Set([
  'claim_issue', 'renew_issue_lease', 'release_issue_lease', 'report_issue_result',
  'get_daxe_mcp_guide', 'search_common_memory', 'search_team_memory', 'save_team_memory',
]);

/** 桥接凭据的 executor 选择器约束其自身身份。单独授予的派单权可查找同团队目标。 */
export function canWorkerDelegate(identity: McpIdentity): boolean {
  return identity.kind === 'agent' && identity.authMethod === 'worker_key' &&
    !identity.actingUserId && identity.scopes.includes('issue:dispatch');
}

export const CreateCredentialInput = z.strictObject({
  name: z.string().trim().min(1).max(80),
  scopes: z.array(z.enum(MCP_SCOPES)).min(1).max(MCP_SCOPES.length),
  teamIds: z.array(z.string().trim().min(1)).max(100).optional(),
  /** TAN-11075：项目/执行器选择器；签发时写入 scopes_json，不新增列。 */
  projectIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
  agentIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
  /** 无团队个人模式：teamIds 必须为空，仅可调用个人工具。 */
  personal: z.boolean().optional(),
  binding: z.enum(MCP_BINDINGS).default('local'),
  ttlSeconds: z.number().int().min(30).max(30 * 24 * 3600).default(86400),
});

export type CreateCredentialInput = z.infer<typeof CreateCredentialInput>;

export interface CredentialView {
  id: string;
  name: string;
  binding: McpBinding;
  scopes: readonly string[];
  teamIds: readonly string[];
  projectIds: readonly string[];
  agentIds: readonly string[];
  personal: boolean;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  rotatedAt: string | null;
  lastUsedAt: string | null;
}

const TOKEN_PREFIX = 'daxe_mcp_';
const tokenPattern = new RegExp(`^${TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`);
const hash = (value: string): string => createHash('sha256').update(value).digest('hex');

/**
 * 兼容 ISO 8601 与旧迁移写入的 SQLite datetime（空格分隔、无时区）。
 * 后一种按 UTC 解析；无法解析的时间一律视为已过期，避免格式差异造成提前放行。
 */
const expiryTime = (value: string): number => {
  const trimmed = value.trim();
  const normalized = trimmed.replace(' ', 'T');
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized);
  const parsed = Date.parse(hasZone ? normalized : `${normalized}Z`);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
};
/** 只接受已知 scope；未知值（含手工篡改 JSON）直接丢弃。 */
const parseScopes = (value: unknown): string[] => {
  if (!Array.isArray(value)) return ['read'];
  const scopes = value.filter(
    (item): item is string => typeof item === 'string' && (SCOPE_VALUES.has(item) || isSelector(item)),
  );
  return scopes.length ? scopes : ['read'];
};

const selectedIds = (scopes: readonly string[], prefix: string): string[] =>
  scopes.filter((scope) => scope.startsWith(prefix)).map((scope) => scope.slice(prefix.length)).filter(Boolean);

interface CredentialRow {
  id: string;
  user_id: string;
  name: string;
  binding: McpBinding;
  scopes_json: string;
  team_ids_json: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  rotated_at: string | null;
  last_used_at: string | null;
  user_name: string | null;
}

interface WorkerRow {
  id: string;
  teamId: string;
  name: string | null;
  credentialId: string | null;
  scopes: unknown;
  binding: McpBinding | null;
  expiresAt: string | null;
}

export interface McpAuthOptions {
  verifyUser: (accessToken: string) => { userId: string; displayName: string };
  listTeams: (userId: string) => Array<{ id: string; role: string }>;
  now?: () => Date;
}

export class McpAuthService {
  private readonly now: () => Date;
  private readonly handle: DbHandle;
  private readonly options: McpAuthOptions;

  constructor(handle: DbHandle, options: McpAuthOptions) {
    this.handle = handle;
    this.options = options;
    this.now = options.now ?? (() => new Date());
  }

  /** 创建作用域凭据；明文令牌只返回一次，库里只留哈希。 */
  issue(userId: string, input: CreateCredentialInput): { credential: CredentialView; token: string } {
    const parsed = CreateCredentialInput.parse(input);
    const memberships = this.options.listTeams(userId);
    const allowed = new Set(memberships.map((team) => team.id));
    const personal = parsed.personal === true;
    const teamIds = parsed.teamIds ? [...new Set(parsed.teamIds)] : personal ? [] : [...allowed];
    if (personal && teamIds.length > 0) {
      throw appError('VALIDATION_ERROR', '个人模式凭据不能带团队范围');
    }
    if (!personal && teamIds.length === 0) throw appError('VALIDATION_ERROR', '凭据至少需要一个团队范围');
    for (const teamId of teamIds) {
      if (!allowed.has(teamId)) throw appError('FORBIDDEN', '不能为未加入的团队签发凭据');
    }
    const projectIds = [...new Set(parsed.projectIds ?? [])];
    const agentIds = [...new Set(parsed.agentIds ?? [])];
    if ((projectIds.length || agentIds.length) && personal) {
      throw appError('VALIDATION_ERROR', '个人模式凭据不能带项目或执行器选择器');
    }
    this.assertSelectors(teamIds, projectIds, agentIds);
    const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    const id = randomUUID();
    const createdAt = this.now().toISOString();
    const expiresAt = new Date(this.now().getTime() + parsed.ttlSeconds * 1000).toISOString();
    const storedScopes = [
      ...parsed.scopes,
      ...projectIds.map((projectId) => `${PROJECT_SCOPE_PREFIX}${projectId}`),
      ...agentIds.map((agentId) => `${EXECUTOR_SCOPE_PREFIX}${agentId}`),
      ...(personal ? [PERSONAL_SCOPE] : []),
    ];
    this.handle.sqlite
      .prepare(
        `INSERT INTO mcp_credentials
          (id, user_id, name, token_hash, binding, scopes_json, team_ids_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        userId,
        parsed.name,
        hash(token),
        parsed.binding,
        JSON.stringify(storedScopes),
        JSON.stringify(teamIds),
        createdAt,
        expiresAt,
      );
    return { credential: this.view(this.row(id)!), token };
  }

  /** 选择器只能指向团队快照内的项目/Agent，阻断借签发接口做跨团队提权。 */
  private assertSelectors(teamIds: readonly string[], projectIds: readonly string[], agentIds: readonly string[]): void {
    const teams = new Set(teamIds);
    for (const projectId of projectIds) {
      const project = this.handle.sqlite.prepare('SELECT team_id AS teamId FROM projects WHERE id = ?')
        .get(projectId) as { teamId: string | null } | undefined;
      if (!project) throw appError('NOT_FOUND', `项目不存在：${projectId}`);
      const linked = this.handle.sqlite
        .prepare('SELECT team_id AS teamId FROM project_teams WHERE project_id = ?')
        .all(projectId) as Array<{ teamId: string }>;
      const owners = new Set([...linked.map((row) => row.teamId), ...(project.teamId ? [project.teamId] : [])]);
      if (![...teams].some((teamId) => owners.has(teamId))) {
        throw appError('FORBIDDEN', `项目 ${projectId} 不在凭据授权团队内`);
      }
    }
    for (const agentId of agentIds) {
      const agent = this.handle.sqlite.prepare('SELECT team_id AS teamId FROM agents WHERE id = ?')
        .get(agentId) as { teamId: string | null } | undefined;
      if (!agent) throw appError('NOT_FOUND', `执行器不存在：${agentId}`);
      if (!agent.teamId || !teams.has(agent.teamId)) {
        throw appError('FORBIDDEN', `执行器 ${agentId} 不在凭据授权团队内`);
      }
    }
  }

  list(userId: string): CredentialView[] {
    const rows = this.handle.sqlite
      .prepare('SELECT * FROM mcp_credentials WHERE user_id = ? ORDER BY created_at DESC')
      .all(userId) as CredentialRow[];
    return rows.map((row) => this.view(row));
  }

  revoke(userId: string, id: string): { revoked: boolean } {
    const result = this.handle.sqlite
      .prepare('UPDATE mcp_credentials SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
      .run(this.now().toISOString(), id, userId);
    if (result.changes === 0) throw appError('NOT_FOUND', '凭据不存在或已撤销');
    return { revoked: true };
  }

  /** 轮换：新令牌替换哈希，旧令牌在下一次调用立即失效。 */
  rotate(userId: string, id: string, ttlSeconds = 86400): { credential: CredentialView; token: string } {
    const existing = this.handle.sqlite
      .prepare('SELECT * FROM mcp_credentials WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
      .get(id, userId) as CredentialRow | undefined;
    if (!existing) throw appError('NOT_FOUND', '凭据不存在或已撤销');
    const ttl = z.number().int().min(30).max(30 * 24 * 3600).parse(ttlSeconds);
    const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    this.handle.sqlite
      .prepare(
        `UPDATE mcp_credentials SET token_hash = ?, expires_at = ?, rotated_at = ?, last_used_at = NULL WHERE id = ?`,
      )
      .run(
        hash(token),
        new Date(this.now().getTime() + ttl * 1000).toISOString(),
        this.now().toISOString(),
        id,
      );
    return { credential: this.view(this.row(id)!), token };
  }

  /**
   * TAN-11173（M03）：只读凭据状态，供巡检判断是否临近到期。
   * 不更新 last_used_at，不返回哈希或明文令牌。
   */
  inspectCredential(token: string): {
    id: string;
    userId: string;
    binding: McpBinding;
    scopes: string[];
    teamIds: string[];
    expiresAt: string;
    revokedAt: string | null;
  } | null {
    if (typeof token !== 'string' || !tokenPattern.test(token)) return null;
    const row = this.handle.sqlite
      .prepare('SELECT * FROM mcp_credentials WHERE token_hash = ?')
      .get(hash(token)) as CredentialRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      binding: row.binding,
      scopes: parseScopes(JSON.parse(row.scopes_json) as unknown),
      teamIds: JSON.parse(row.team_ids_json) as string[],
      expiresAt: expiryTime(row.expires_at) === Number.NEGATIVE_INFINITY
        ? new Date(0).toISOString()
        : new Date(expiryTime(row.expires_at)).toISOString(),
      revokedAt: row.revoked_at,
    };
  }

  /**
   * TAN-11173（M03）：在既有授权范围内延长有效期。
   * 不旋转令牌、不改 scopes/team_ids，避免扩大团队或工具权限；
   * 返回原到期时间供调用方在后续写入失败时回退。
   */
  renewCredential(
    token: string,
    ttlSeconds = 30 * 24 * 3600,
  ): { credentialId: string; previousExpiresAt: string; expiresAt: string } {
    const current = this.inspectCredential(token);
    if (!current) throw appError('UNAUTHORIZED', 'MCP 凭据无效');
    if (current.revokedAt) throw appError('UNAUTHORIZED', 'MCP 凭据已撤销');
    const ttl = z.number().int().min(30).max(30 * 24 * 3600).parse(ttlSeconds);
    const expiresAt = new Date(this.now().getTime() + ttl * 1000).toISOString();
    const result = this.handle.sqlite
      .prepare(
        `UPDATE mcp_credentials SET expires_at = ?
          WHERE id = ? AND revoked_at IS NULL`,
      )
      .run(expiresAt, current.id);
    if (result.changes === 0) throw appError('CONFLICT', 'MCP 凭据已撤销，不能续期');
    return { credentialId: current.id, previousExpiresAt: current.expiresAt, expiresAt };
  }

  /** 续期后的配置写入失败时恢复原有效期；只回退时间，不复制或重建凭据。 */
  restoreCredentialExpiry(credentialId: string, previousExpiresAt: string): void {
    const previous = new Date(previousExpiresAt);
    if (!Number.isFinite(previous.getTime())) return;
    this.handle.sqlite
      .prepare('UPDATE mcp_credentials SET expires_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(previous.toISOString(), credentialId);
  }

  /** 客户端自撤销：只能是当前调用所使用的那份凭据。 */
  revokeOwn(identity: McpIdentity): { revoked: boolean } {
    if (!identity.credentialId || identity.kind !== 'user') {
      throw appError('FORBIDDEN', '此操作仅适用于作用域凭据');
    }
    return this.revoke(identity.id, identity.credentialId);
  }

  /** 从 Authorization 头解析身份；任何失败都映射为 401/403 AppError。 */
  resolve(authorization: unknown): McpIdentity {
    const match = typeof authorization === 'string' ? /^Bearer\s+(\S+)$/i.exec(authorization) : null;
    if (!match?.[1]) throw appError('UNAUTHORIZED', '需要 Daxe 用户令牌或 MCP 凭据');
    const token = match[1];

    if (token.startsWith(TOKEN_PREFIX)) return this.resolveCredential(token);
    if (/^daxe_agent_[A-Za-z0-9_-]{43}$/.test(token)) return this.resolveWorker(token);

    try {
      const actor = this.options.verifyUser(token);
      return {
        kind: 'user',
        id: actor.userId,
        displayName: actor.displayName,
        authMethod: 'jwt',
        credentialId: null,
        scopes: ['read', 'write'],
        teamIds: this.options.listTeams(actor.userId).map((team) => team.id),
        binding: 'local',
      };
    } catch (error) {
      if (error instanceof AuthError) throw appError('UNAUTHORIZED', '用户令牌无效、过期或会话已撤销');
      throw error;
    }
  }

  private resolveCredential(token: string): McpIdentity {
    if (!tokenPattern.test(token)) throw appError('UNAUTHORIZED', 'MCP 凭据格式无效');
    const row = this.handle.sqlite
      .prepare('SELECT * FROM mcp_credentials WHERE token_hash = ?')
      .get(hash(token)) as CredentialRow | undefined;
    const now = this.now().toISOString();
    if (!row) throw appError('UNAUTHORIZED', 'MCP 凭据无效');
    if (row.revoked_at) throw appError('UNAUTHORIZED', 'MCP 凭据已撤销');
    if (row.expires_at <= now) throw appError('UNAUTHORIZED', 'MCP 凭据已过期');

    const snapshot = JSON.parse(row.team_ids_json) as unknown;
    const teamIds = Array.isArray(snapshot) ? snapshot.filter((id): id is string => typeof id === 'string') : [];
    const scopes = parseScopes(JSON.parse(row.scopes_json) as unknown);
    const personal = scopes.includes(PERSONAL_SCOPE);
    // 团队快照不是授权替代品：成员关系被移除后同一凭据立即失效。
    const active = new Set(this.options.listTeams(row.user_id).map((team) => team.id));
    const validTeams = teamIds.filter((id) => active.has(id));
    if (!personal && validTeams.length === 0) throw appError('UNAUTHORIZED', '凭据的团队授权已失效');
    this.handle.sqlite.prepare('UPDATE mcp_credentials SET last_used_at = ? WHERE id = ?').run(now, row.id);

    return {
      kind: 'user',
      id: row.user_id,
      displayName: row.user_name ?? row.user_id,
      authMethod: 'mcp_token',
      credentialId: row.id,
      scopes,
      teamIds: validTeams,
      binding: row.binding,
      projectIds: selectedIds(scopes, PROJECT_SCOPE_PREFIX),
      executorIds: selectedIds(scopes, EXECUTOR_SCOPE_PREFIX),
      personal,
    };
  }

  private resolveWorker(token: string): McpIdentity {
    // 新桥接连接：每条连接独立凭据，scope 与用户所选 read/write 一致；连接撤销即失效。
    const row = this.handle.sqlite
      .prepare(
        `SELECT k.id AS credentialId, a.id, a.team_id AS teamId, a.name, k.scopes_json AS scopes,
                c.binding, k.expires_at AS expiresAt
          FROM mcp_worker_credentials k
          JOIN mcp_connections c ON c.id = k.connection_id AND c.revoked_at IS NULL AND c.mode = 'bridge'
          JOIN agents a ON a.id = k.agent_id JOIN teams t ON t.id = a.team_id
          WHERE k.token_hash = ? AND k.revoked_at IS NULL
            AND a.adapter_type = 'external' AND a.enabled = 1`,
      )
      .get(hash(token)) as WorkerRow | undefined;
    if (row) {
      if (row.expiresAt && expiryTime(String(row.expiresAt)) <= this.now().getTime()) {
        throw appError('UNAUTHORIZED', '桥接 Worker 凭据已过期');
      }
      let storedScopes: unknown = [];
      try { storedScopes = JSON.parse(String(row.scopes)); } catch { storedScopes = []; }
      const scopes = parseScopes(storedScopes);
      return {
        kind: 'agent',
        id: row.id,
        displayName: row.name ?? row.id,
        authMethod: 'worker_key',
        credentialId: row.credentialId,
        scopes,
        teamIds: [row.teamId],
        binding: row.binding,
        projectIds: selectedIds(scopes, PROJECT_SCOPE_PREFIX),
        executorIds: selectedIds(scopes, EXECUTOR_SCOPE_PREFIX),
        personal: false,
      };
    }
    // 兼容升级前由 /api/agents/:id/worker-key 签发的共享 Agent 密钥。
    const legacy = this.handle.sqlite
      .prepare(
        `SELECT a.id, a.team_id AS teamId, a.name FROM agent_worker_keys k
          JOIN agents a ON a.id = k.agent_id JOIN teams t ON t.id = a.team_id
          WHERE k.token_hash = ? AND a.adapter_type = 'external' AND a.enabled = 1`,
      )
      .get(hash(token)) as WorkerRow | undefined;
    if (!legacy) throw appError('UNAUTHORIZED', 'Agent 已停用或密钥无效');
    return {
      kind: 'agent',
      id: legacy.id,
      displayName: legacy.name ?? legacy.id,
      authMethod: 'worker_key',
      credentialId: null,
      scopes: ['read', 'write'],
      teamIds: [legacy.teamId],
      binding: null,
      projectIds: [],
      executorIds: [],
      personal: false,
    };
  }

  /**
   * 工具调用前的统一门禁：作用域 -> 团队范围 -> 成员角色 -> 目标与关联 ID。
   * 失败抛 AppError，调用方映射成结构化 MCP 工具错误。
   */
  authorizeTool(identity: McpIdentity, tool: string, args: unknown): void {
    const policy = MCP_TOOL_POLICIES[tool];
    if (!policy) throw appError('NOT_FOUND', `未知 MCP 工具：${tool}`);
    if (identity.allowedTools && !identity.allowedTools.includes(tool)) {
      throw appError('FORBIDDEN', '当前智能体未获此工具授权');
    }
    if (identity.personal && !PERSONAL_MODE_TOOLS.has(tool)) {
      throw appError('FORBIDDEN', '个人模式凭据仅可调用工作区摘要与自撤销工具');
    }
    // 粗粒度 write/read 兼容旧凭据；细粒度动作 scope 可独立授予，未授予的一律拒绝。
    const coarse = identity.scopes.includes(policy.scope);
    const action = policy.actionScope ? identity.scopes.includes(policy.actionScope) : false;
    if (!coarse && !action) {
      const hasWriteCapability = identity.scopes.some(
        (scope) => scope === 'write' || (scope.startsWith('issue:') && scope !== 'issue:read'),
      );
      const message = policy.actionScope && hasWriteCapability
        ? `缺少工具作用域：${policy.actionScope}`
        : (policy.scope === 'write' ? '只读凭据不能执行写入工具' : '缺少工具作用域：read');
      throw appError('FORBIDDEN', message);
    }
    const input = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
    const delegationLookup = tool === 'list_agent_models' || tool === 'list_agent_sessions' || tool === 'read_agent_session' || tool === 'dispatch_issue_to_agent';
    if (!delegationLookup || !canWorkerDelegate(identity)) this.assertExecutorScope(identity, input);
    this.assertProjectScope(identity, tool, input);
    const teamId = typeof input['teamId'] === 'string' ? input['teamId']
      : identity.actingUserId && identity.teamIds.length === 1 ? identity.teamIds[0]! : null;
    const userId = identity.actingUserId ?? (identity.kind === 'user' ? identity.id : undefined);
    if (teamId) {
      if (!identity.teamIds.includes(teamId)) throw appError('FORBIDDEN', '团队不在凭据授权范围内');
      if (userId) {
        const role = resolveRole(this.handle, teamId, userId);
        if (!role || !can(role, policy.permission)) {
          throw appError('FORBIDDEN', `缺少权限：${policy.permission}`);
        }
      }
    }
    if (policy.resource) {
      const resourceId = policy.idField ? input[policy.idField] : undefined;
      if (typeof resourceId === 'string' && resourceId.trim()) {
        if (!teamId) throw appError('VALIDATION_ERROR', '访问资源必须指定 teamId');
        if (userId) {
          const result = authorize(this.handle, {
            userId,
            teamId,
            resourceType: policy.resource,
            resourceId,
            action: policy.action ?? 'read',
          });
          if (!result.allowed) {
            throw appError(result.status === 404 ? 'NOT_FOUND' : 'FORBIDDEN', result.reason ?? '无权访问目标资源');
          }
        } else {
          const table = policy.resource === 'issue' ? 'issues' : policy.resource === 'project' ? 'projects' : 'agents';
          const row = this.handle.sqlite.prepare(`SELECT team_id AS teamId FROM ${table} WHERE id = ?`).get(resourceId) as
            | { teamId: string | null }
            | undefined;
          if (!row?.teamId || row.teamId !== teamId) throw appError('NOT_FOUND', '资源不存在');
        }
      }
    }
    if (tool === 'revoke_current_credential' && !identity.credentialId) {
      throw appError('FORBIDDEN', '此操作仅适用于作用域凭据');
    }
  }

  /** 执行器选择器：Agent 身份自身或被显式指定的 agentId 必须在签发清单内。 */
  private assertExecutorScope(identity: McpIdentity, input: Record<string, unknown>): void {
    const executors = identity.executorIds ?? [];
    if (executors.length === 0) return;
    if (identity.kind === 'agent' && !executors.includes(identity.id)) {
      throw appError('FORBIDDEN', '当前执行器不在凭据授权范围内');
    }
    for (const key of ['agentId', 'workerAgentId']) {
      const value = input[key];
      if (typeof value === 'string' && value && !executors.includes(value)) {
        throw appError('FORBIDDEN', '目标执行器不在凭据授权范围内');
      }
    }
    if (input['assigneeType'] === 'agent' && typeof input['assigneeId'] === 'string'
        && input['assigneeId'] && !executors.includes(input['assigneeId'])) {
      throw appError('FORBIDDEN', '被指派的执行器不在凭据授权范围内');
    }
  }

  /** 项目选择器：收窄事项工具的目标项目，禁止跨项目读写。 */
  private assertProjectScope(identity: McpIdentity, tool: string, input: Record<string, unknown>): void {
    const projects = identity.projectIds ?? [];
    if (projects.length === 0) return;
    const projectRef = typeof input['projectId'] === 'string' ? input['projectId'] : null;
    if (projectRef) {
      const row = this.handle.sqlite
        .prepare('SELECT id FROM projects WHERE id = ? OR slug = ?')
        .get(projectRef, projectRef) as { id: string } | undefined;
      if (!row || !projects.includes(row.id)) throw appError('FORBIDDEN', '项目不在凭据授权范围内');
      return;
    }
    if (tool === 'create_issue' || tool === 'search_issues') {
      throw appError('VALIDATION_ERROR', '项目作用域凭据调用此工具必须显式指定 projectId');
    }
    if (tool === 'create_patrol_task' || tool === 'update_patrol_capacity' || tool === 'set_patrol_enabled') {
      throw appError('FORBIDDEN', '轮巡管理需要团队级凭据，项目作用域凭据不能创建或修改轮巡');
    }
    const patrolQuery = tool === 'resolve_patrol_blocker' || tool === 'list_patrol_logs' || tool === 'list_patrol_blockers';
    if (patrolQuery && !input['issueId']) throw appError('FORBIDDEN', '项目凭据必须按事项查询轮巡');
    const issueRef = patrolQuery && typeof input['issueId'] === 'string' ? input['issueId'] : typeof input['id'] === 'string' && input['id']
      ? input['id']
      : typeof input['identifier'] === 'string' ? input['identifier'] : null;
    if (issueRef) {
      const row = this.handle.sqlite
        .prepare('SELECT project_id AS projectId FROM issues WHERE id = ? OR identifier = ?')
        .get(issueRef, issueRef) as { projectId: string | null } | undefined;
      if (!row?.projectId || !projects.includes(row.projectId)) {
        throw appError('FORBIDDEN', '事项不在凭据授权的项目范围内');
      }
    }
  }

  private row(id: string): CredentialRow | undefined {
    return this.handle.sqlite
      .prepare('SELECT c.*, u.name AS user_name FROM mcp_credentials c JOIN users u ON u.id = c.user_id WHERE c.id = ?')
      .get(id) as CredentialRow | undefined;
  }

  private view(row: CredentialRow): CredentialView {
    const scopes = parseScopes(JSON.parse(row.scopes_json) as unknown);
    const teamIds = JSON.parse(row.team_ids_json) as unknown;
    return {
      id: row.id,
      name: row.name,
      binding: row.binding,
      scopes,
      teamIds: Array.isArray(teamIds) ? teamIds.filter((id): id is string => typeof id === 'string') : [],
      projectIds: selectedIds(scopes, PROJECT_SCOPE_PREFIX),
      agentIds: selectedIds(scopes, EXECUTOR_SCOPE_PREFIX),
      personal: scopes.includes(PERSONAL_SCOPE),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      revokedAt: row.revoked_at,
      rotatedAt: row.rotated_at,
      lastUsedAt: row.last_used_at,
    };
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}
