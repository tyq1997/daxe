/**
 * TAN-11213：账号 Profile / 接力策略服务。
 *
 * - 所有写入口都重新跑 Zod（不仅依赖路由层），非法输入统一抛 ZodError；
 * - 任何响应字段都不包含凭据；错误摘要/标签/路径等自由文本输出前经 redactSecrets 兜底；
 * - 消费级订阅在同一策略中强制同厂商并发 1；
 * - Profile 目录必须位于 profilesRoot 边界内，且 Profile 之间不得目录重叠。
 */
import { randomUUID } from 'node:crypto';
import {
  AccountProfileSchema,
  CreateAccountProfileSchema,
  CreateRelayPolicySchema,
  RelayPolicySchema,
  ResetAccountProfileSchema,
  SetAccountProfileEnabledSchema,
  SetRelayPolicyEnabledSchema,
  UpdateAccountProfileSchema,
  UpdateRelayPolicySchema,
  effectiveMaxConcurrentPerVendor,
  hasSubscriptionSerialLock,
  type AccountProfile,
  type AccountProvider,
  type AccountProfileState,
  type BillingType,
  type CreateAccountProfileInput,
  type CreateRelayPolicyInput,
  type RelayPolicy,
  type SessionShareMode,
} from '@daex/core';
import type { DbHandle } from '../../db/client.ts';
import { redactSecrets } from '../secrets/crypto.ts';
import { AccountRelayError } from './account-relay-errors.ts';
import {
  pathsOverlap,
  resolveProfileDirectory,
  type ProfileDirectoryInitResult,
  initProfileDirectory,
} from './profile-directory.ts';

export interface AccountRelayServiceOptions {
  /** Profile 目录的合法根；任何 profileDir 都必须严格位于其下。 */
  profilesRoot: string;
  now?: () => string;
}

interface AccountProfileRow {
  id: string;
  team_id: string;
  agent_id: string;
  provider: string;
  label: string;
  profile_dir: string;
  session_share_mode: string;
  billing_type: string;
  priority: number;
  enabled: number | boolean;
  state: string;
  cooldown_until: string | null;
  last_fault_code: string | null;
  last_error_summary: string | null;
  created_at: string;
  updated_at: string;
}

interface RelayPolicyRow {
  id: string;
  team_id: string | null;
  project_id: string | null;
  ordering_strategy: string;
  candidates_json: string;
  max_concurrent_per_vendor: number;
  allowed_error_codes_json: string;
  max_relays_per_task: number;
  enabled: number | boolean;
  created_at: string;
  updated_at: string;
}

interface ProfileBillingRow {
  id: string;
  billingType: BillingType;
}

interface AgentTeamRow {
  id: string;
  teamId: string | null;
}

export type AccountProfileView = AccountProfile;
export type RelayPolicyView = RelayPolicy & { subscriptionSerialLocked: boolean };

export interface AccountProfileListFilter {
  teamId?: string;
  agentId?: string;
  provider?: AccountProvider;
  state?: AccountProfileState;
  billingType?: BillingType;
  sessionShareMode?: SessionShareMode;
  enabled?: boolean;
}

export interface RelayPolicyListFilter {
  teamId?: string;
  projectId?: string;
  enabled?: boolean;
}

function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: string } | undefined)?.code ?? '';
  return code.startsWith('SQLITE_CONSTRAINT');
}

function safeText(value: string, max = 2000): string {
  return redactSecrets(value).slice(0, max);
}

function mapProfileRow(row: AccountProfileRow): AccountProfileView {
  return AccountProfileSchema.parse({
    id: row.id,
    teamId: row.team_id,
    agentId: row.agent_id,
    provider: row.provider,
    label: safeText(row.label, 120),
    profileDir: safeText(row.profile_dir, 1024),
    sessionShareMode: row.session_share_mode,
    billingType: row.billing_type,
    priority: row.priority,
    enabled: Boolean(row.enabled),
    state: row.state,
    cooldownUntil: row.cooldown_until,
    lastFaultCode: row.last_fault_code === null ? null : safeText(row.last_fault_code, 64),
    lastErrorSummary:
      row.last_error_summary === null ? null : safeText(row.last_error_summary, 2000),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function parseJsonArray(raw: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    throw new AccountRelayError('VALIDATION_ERROR', '接力策略 JSON 字段已损坏，请修复后再操作');
  }
}

function mapPolicyRow(row: RelayPolicyRow): RelayPolicy {
  return RelayPolicySchema.parse({
    id: row.id,
    teamId: row.team_id,
    projectId: row.project_id,
    orderingStrategy: row.ordering_strategy,
    candidates: parseJsonArray(row.candidates_json),
    maxConcurrentPerVendor: row.max_concurrent_per_vendor,
    allowedErrorCodes: parseJsonArray(row.allowed_error_codes_json),
    maxRelaysPerTask: row.max_relays_per_task,
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function normalizeBoolean(value: boolean): number {
  return value ? 1 : 0;
}

export class AccountProfileService {
  private readonly handle: DbHandle;
  private readonly options: AccountRelayServiceOptions;
  private readonly now: () => string;

  constructor(handle: DbHandle, options: AccountRelayServiceOptions) {
    this.handle = handle;
    this.options = options;
    if (!options?.profilesRoot?.trim()) {
      throw new Error('AccountProfileService 需要配置 profilesRoot');
    }
    this.now = options.now ?? (() => new Date().toISOString());
  }

  get profilesRoot(): string {
    return this.options.profilesRoot;
  }

  list(filter: AccountProfileListFilter = {}): AccountProfileView[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.teamId !== undefined) {
      where.push('team_id = ?');
      params.push(filter.teamId);
    }
    if (filter.agentId !== undefined) {
      where.push('agent_id = ?');
      params.push(filter.agentId);
    }
    if (filter.provider !== undefined) {
      where.push('provider = ?');
      params.push(filter.provider);
    }
    if (filter.state !== undefined) {
      where.push('state = ?');
      params.push(filter.state);
    }
    if (filter.billingType !== undefined) {
      where.push('billing_type = ?');
      params.push(filter.billingType);
    }
    if (filter.sessionShareMode !== undefined) {
      where.push('session_share_mode = ?');
      params.push(filter.sessionShareMode);
    }
    if (filter.enabled !== undefined) {
      where.push('enabled = ?');
      params.push(normalizeBoolean(filter.enabled));
    }
    const sql = [
      'SELECT * FROM agent_account_profiles',
      where.length > 0 ? `WHERE ${where.join(' AND ')}` : '',
      'ORDER BY priority ASC, created_at ASC, id ASC',
    ]
      .filter(Boolean)
      .join(' ');
    const rows = this.handle.sqlite.prepare(sql).all(...params) as AccountProfileRow[];
    return rows.map(mapProfileRow);
  }

  get(id: string): AccountProfileView {
    return mapProfileRow(this.row(id));
  }

  create(
    raw: CreateAccountProfileInput | unknown,
    options: { allowCrossTeamAgent?: boolean } = {},
  ): AccountProfileView {
    const input = CreateAccountProfileSchema.parse(raw);
    this.assertAgentInTeam(input.agentId, input.teamId, options.allowCrossTeamAgent);
    const resolved = resolveProfileDirectory(this.options.profilesRoot, input.profileDir);
    this.assertNoDirectoryOverlap(resolved, null);

    const id = randomUUID();
    const timestamp = this.now();
    try {
      this.handle.sqlite
        .prepare(
          `INSERT INTO agent_account_profiles (
             id, team_id, agent_id, provider, label, profile_dir, session_share_mode,
             billing_type, priority, enabled, state, cooldown_until, last_fault_code,
             last_error_summary, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'healthy', NULL, NULL, NULL, ?, ?)`,
        )
        .run(
          id,
          input.teamId,
          input.agentId,
          input.provider,
          input.label,
          input.profileDir.trim(),
          input.sessionShareMode,
          input.billingType,
          input.priority,
          normalizeBoolean(input.enabled),
          timestamp,
          timestamp,
        );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountRelayError(
          'CONFLICT',
          'profileDir 已被其它 Profile 使用，必须保持目录隔离',
          409,
        );
      }
      throw error;
    }
    return this.get(id);
  }

  update(
    id: string,
    raw: unknown,
    options: { allowCrossTeamAgent?: boolean } = {},
  ): AccountProfileView {
    const input = UpdateAccountProfileSchema.parse(raw);
    const currentRow = this.row(id);
    const current = mapProfileRow(currentRow);

    if (input.agentId !== undefined && input.agentId !== current.agentId) {
      this.assertAgentInTeam(input.agentId, current.teamId, options.allowCrossTeamAgent);
    }
    const nextProfileDir =
      input.profileDir !== undefined ? input.profileDir.trim() : currentRow.profile_dir;
    if (input.profileDir !== undefined) {
      const resolved = resolveProfileDirectory(this.options.profilesRoot, nextProfileDir);
      this.assertNoDirectoryOverlap(resolved, id);
    }

    const sets: string[] = [];
    const params: unknown[] = [];
    if (input.agentId !== undefined) {
      sets.push('agent_id = ?');
      params.push(input.agentId);
    }
    if (input.provider !== undefined) {
      sets.push('provider = ?');
      params.push(input.provider);
    }
    if (input.label !== undefined) {
      sets.push('label = ?');
      params.push(input.label);
    }
    if (input.profileDir !== undefined) {
      sets.push('profile_dir = ?');
      params.push(nextProfileDir);
    }
    if (input.sessionShareMode !== undefined) {
      sets.push('session_share_mode = ?');
      params.push(input.sessionShareMode);
    }
    if (input.billingType !== undefined) {
      sets.push('billing_type = ?');
      params.push(input.billingType);
    }
    if (input.priority !== undefined) {
      sets.push('priority = ?');
      params.push(input.priority);
    }
    if (input.enabled !== undefined) {
      sets.push('enabled = ?');
      params.push(normalizeBoolean(input.enabled));
    }
    const timestamp = this.now();
    sets.push('updated_at = ?');
    params.push(timestamp);

    try {
      this.handle.sqlite
        .prepare(`UPDATE agent_account_profiles SET ${sets.join(', ')} WHERE id = ?`)
        .run(...params, id);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountRelayError(
          'CONFLICT',
          'profileDir 已被其它 Profile 使用，必须保持目录隔离',
          409,
        );
      }
      throw error;
    }

    // 订阅账号新增/变更后，引用它的策略同厂商并发上限强制回 1。
    const nextBilling = input.billingType ?? current.billingType;
    if (nextBilling === 'subscription') {
      this.clampSubscriptionPolicies([id], timestamp);
    }
    return this.get(id);
  }

  remove(id: string): void {
    this.row(id);
    const timestamp = this.now();
    const transaction = this.handle.sqlite.transaction(() => {
      this.handle.sqlite.prepare('DELETE FROM agent_account_profiles WHERE id = ?').run(id);
      // 清理策略里的悬空候选，避免接力时引用已删除的 Profile。
      const policies = this.handle.sqlite
        .prepare('SELECT id, candidates_json FROM relay_policies')
        .all() as Array<{ id: string; candidates_json: string }>;
      for (const policy of policies) {
        const candidates = parseJsonArray(policy.candidates_json);
        const filtered = candidates.filter((candidate) => candidate !== id);
        if (filtered.length !== candidates.length) {
          this.handle.sqlite
            .prepare('UPDATE relay_policies SET candidates_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(filtered), timestamp, policy.id);
        }
      }
    });
    transaction();
  }

  setEnabled(id: string, raw: unknown): AccountProfileView {
    const input = SetAccountProfileEnabledSchema.parse(raw);
    this.row(id);
    this.handle.sqlite
      .prepare('UPDATE agent_account_profiles SET enabled = ?, updated_at = ? WHERE id = ?')
      .run(normalizeBoolean(input.enabled), this.now(), id);
    return this.get(id);
  }

  /** 手动重置：冷却 / 熔断一起解除，恢复 healthy 并清空故障记录。 */
  resetState(id: string, raw: unknown = {}): AccountProfileView {
    ResetAccountProfileSchema.parse(raw ?? {});
    this.row(id);
    this.handle.sqlite
      .prepare(
        `UPDATE agent_account_profiles
            SET state = 'healthy', cooldown_until = NULL, last_fault_code = NULL,
                last_error_summary = NULL, updated_at = ?
          WHERE id = ?`,
      )
      .run(this.now(), id);
    return this.get(id);
  }

  /** 只读校验 Profile 目录边界与重叠情况（不创建目录）。 */
  validateDirectory(id: string): {
    ok: boolean;
    resolved: string | null;
    code: string | null;
    message: string | null;
  } {
    const profile = this.row(id);
    try {
      const resolved = resolveProfileDirectory(this.options.profilesRoot, profile.profile_dir);
      this.assertNoDirectoryOverlap(resolved, id);
      return { ok: true, resolved: safeText(resolved, 1024), code: null, message: null };
    } catch (error) {
      if (error instanceof AccountRelayError) {
        return { ok: false, resolved: null, code: error.code, message: error.message };
      }
      throw error;
    }
  }

  /** 初始化目录（幂等）；不触碰 auth.json 等登录态文件。 */
  initDirectory(id: string): ProfileDirectoryInitResult {
    const profile = this.row(id);
    const resolved = resolveProfileDirectory(this.options.profilesRoot, profile.profile_dir);
    this.assertNoDirectoryOverlap(resolved, id);
    const result = initProfileDirectory({
      profilesRoot: this.options.profilesRoot,
      provider: profile.provider as AccountProvider,
      profileDir: profile.profile_dir,
      sessionShareMode: profile.session_share_mode as SessionShareMode,
    });
    // 输出前统一脱敏（正常路径不会被改动；防止目录名/环境变量被塞入凭据样式字符串）。
    return {
      ...result,
      profileDir: safeText(result.profileDir, 1024),
      codexHome: result.codexHome === null ? null : safeText(result.codexHome, 1024),
      configDir: safeText(result.configDir, 1024),
      launchHome: result.launchHome === null ? null : safeText(result.launchHome, 1024),
      env: Object.fromEntries(
        Object.entries(result.env).map(([key, value]) => [key, safeText(value, 1024)]),
      ),
      sessions:
        result.sessions === null
          ? null
          : {
              ...result.sessions,
              path: safeText(result.sessions.path, 1024),
              target:
                result.sessions.target === null ? null : safeText(result.sessions.target, 1024),
            },
    };
  }

  private assertAgentInTeam(
    agentId: string,
    teamId: string,
    allowCrossTeamAgent = false,
  ): void {
    const agent = this.handle.sqlite
      .prepare('SELECT id, team_id AS teamId FROM agents WHERE id = ?')
      .get(agentId) as AgentTeamRow | undefined;
    if (!agent) throw new AccountRelayError('AGENT_NOT_FOUND', '智能体不存在', 404);
    if (allowCrossTeamAgent) return;
    if (agent.teamId === teamId) return;
    const membership = this.handle.sqlite
      .prepare('SELECT 1 AS ok FROM agent_team_memberships WHERE agent_id = ? AND team_id = ?')
      .get(agentId, teamId);
    if (!membership) {
      throw new AccountRelayError('VALIDATION_ERROR', '智能体不属于该团队，无法绑定账号 Profile');
    }
  }

  private row(id: string): AccountProfileRow {
    const row = this.handle.sqlite
      .prepare('SELECT * FROM agent_account_profiles WHERE id = ?')
      .get(id) as AccountProfileRow | undefined;
    if (!row) throw new AccountRelayError('NOT_FOUND', '账号 Profile 不存在', 404);
    return row;
  }

  private assertNoDirectoryOverlap(resolved: string, excludeId: string | null): void {
    const rows = this.handle.sqlite
      .prepare('SELECT id, profile_dir AS profileDir FROM agent_account_profiles')
      .all() as Array<{ id: string; profileDir: string }>;
    for (const row of rows) {
      if (row.id === excludeId) continue;
      let other: string;
      try {
        other = resolveProfileDirectory(this.options.profilesRoot, row.profileDir);
      } catch {
        continue; // 历史损坏行不阻塞其它合法 Profile 的创建
      }
      if (pathsOverlap(resolved, other)) {
        throw new AccountRelayError(
          'CONFLICT',
          'profileDir 与已有 Profile 目录重叠；每个账号必须使用独立目录',
          409,
        );
      }
    }
  }

  private clampSubscriptionPolicies(profileIds: readonly string[], timestamp: string): void {
    const selected = new Set(profileIds);
    const rows = this.handle.sqlite
      .prepare(
        'SELECT id, candidates_json, max_concurrent_per_vendor, allowed_error_codes_json, ordering_strategy, max_relays_per_task, team_id, project_id, enabled, created_at, updated_at FROM relay_policies WHERE max_concurrent_per_vendor > 1',
      )
      .all() as RelayPolicyRow[];
    for (const row of rows) {
      const candidates = parseJsonArray(row.candidates_json).filter(
        (candidate): candidate is string => typeof candidate === 'string',
      );
      if (!candidates.some((candidate) => selected.has(candidate))) continue;
      this.handle.sqlite
        .prepare(
          'UPDATE relay_policies SET max_concurrent_per_vendor = 1, updated_at = ? WHERE id = ?',
        )
        .run(timestamp, row.id);
    }
  }
}

export class RelayPolicyService {
  private readonly handle: DbHandle;
  private readonly now: () => string;

  constructor(handle: DbHandle, options: { now?: () => string } = {}) {
    this.handle = handle;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  list(filter: RelayPolicyListFilter = {}): RelayPolicyView[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.teamId !== undefined) {
      // 团队级策略直接匹配；项目级策略（team_id 为空）按项目归属团队匹配。
      where.push(
        `(team_id = ? OR (team_id IS NULL AND project_id IN (
            SELECT id FROM projects WHERE team_id = ?
            UNION SELECT project_id FROM project_teams WHERE team_id = ?
          )))`,
      );
      params.push(filter.teamId, filter.teamId, filter.teamId);
    }
    if (filter.projectId !== undefined) {
      where.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.enabled !== undefined) {
      where.push('enabled = ?');
      params.push(normalizeBoolean(filter.enabled));
    }
    const sql = [
      'SELECT * FROM relay_policies',
      where.length > 0 ? `WHERE ${where.join(' AND ')}` : '',
      'ORDER BY created_at ASC, id ASC',
    ]
      .filter(Boolean)
      .join(' ');
    const rows = this.handle.sqlite.prepare(sql).all(...params) as RelayPolicyRow[];
    return rows.map((row) => this.toView(row));
  }

  get(id: string): RelayPolicyView {
    return this.toView(this.row(id));
  }

  create(
    raw: CreateRelayPolicyInput | unknown,
    options: { allowCrossTeamCandidates?: boolean } = {},
  ): RelayPolicyView {
    const input = CreateRelayPolicySchema.parse(raw);
    let teamId = input.teamId ?? null;
    const projectId = input.projectId ?? null;
    if (!teamId && projectId) teamId = this.teamOfProject(projectId);

    const candidates = input.candidates;
    const billingProfiles = this.assertCandidatesBelong(
      candidates,
      teamId,
      projectId,
      options.allowCrossTeamCandidates,
    );
    const effectiveMax = effectiveMaxConcurrentPerVendor(
      { candidates, maxConcurrentPerVendor: input.maxConcurrentPerVendor },
      billingProfiles,
    );
    const id = randomUUID();
    const timestamp = this.now();
    this.handle.sqlite
      .prepare(
        `INSERT INTO relay_policies (
           id, team_id, project_id, ordering_strategy, candidates_json,
           max_concurrent_per_vendor, allowed_error_codes_json, max_relays_per_task,
           enabled, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        teamId,
        projectId,
        input.orderingStrategy,
        JSON.stringify(candidates),
        effectiveMax,
        JSON.stringify(input.allowedErrorCodes),
        input.maxRelaysPerTask,
        normalizeBoolean(input.enabled),
        timestamp,
        timestamp,
      );
    return this.get(id);
  }

  update(
    id: string,
    raw: unknown,
    options: { allowCrossTeamCandidates?: boolean } = {},
  ): RelayPolicyView {
    const input = UpdateRelayPolicySchema.parse(raw);
    const current = this.row(id);
    const merged = mapPolicyRow(current);

    const candidates = input.candidates ?? merged.candidates;
    if (input.candidates !== undefined) {
      this.assertCandidatesBelong(
        candidates,
        merged.teamId,
        merged.projectId,
        options.allowCrossTeamCandidates,
      );
    }
    const billingProfiles = this.profilesBilling();
    const effectiveMax = effectiveMaxConcurrentPerVendor(
      {
        candidates,
        maxConcurrentPerVendor: input.maxConcurrentPerVendor ?? merged.maxConcurrentPerVendor,
      },
      billingProfiles,
    );

    const sets: string[] = [];
    const params: unknown[] = [];
    if (input.orderingStrategy !== undefined) {
      sets.push('ordering_strategy = ?');
      params.push(input.orderingStrategy);
    }
    if (input.candidates !== undefined) {
      sets.push('candidates_json = ?');
      params.push(JSON.stringify(candidates));
    }
    sets.push('max_concurrent_per_vendor = ?');
    params.push(effectiveMax);
    if (input.allowedErrorCodes !== undefined) {
      sets.push('allowed_error_codes_json = ?');
      params.push(JSON.stringify(input.allowedErrorCodes));
    }
    if (input.maxRelaysPerTask !== undefined) {
      sets.push('max_relays_per_task = ?');
      params.push(input.maxRelaysPerTask);
    }
    if (input.enabled !== undefined) {
      sets.push('enabled = ?');
      params.push(normalizeBoolean(input.enabled));
    }
    sets.push('updated_at = ?');
    params.push(this.now());
    this.handle.sqlite
      .prepare(`UPDATE relay_policies SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params, id);
    return this.get(id);
  }

  remove(id: string): void {
    this.row(id);
    this.handle.sqlite.prepare('DELETE FROM relay_policies WHERE id = ?').run(id);
  }

  setEnabled(id: string, raw: unknown): RelayPolicyView {
    const input = SetRelayPolicyEnabledSchema.parse(raw);
    this.row(id);
    this.handle.sqlite
      .prepare('UPDATE relay_policies SET enabled = ?, updated_at = ? WHERE id = ?')
      .run(normalizeBoolean(input.enabled), this.now(), id);
    return this.get(id);
  }

  private row(id: string): RelayPolicyRow {
    const row = this.handle.sqlite.prepare('SELECT * FROM relay_policies WHERE id = ?').get(id) as
      RelayPolicyRow | undefined;
    if (!row) throw new AccountRelayError('NOT_FOUND', '接力策略不存在', 404);
    return row;
  }

  private toView(row: RelayPolicyRow): RelayPolicyView {
    const policy = mapPolicyRow(row);
    return {
      ...policy,
      subscriptionSerialLocked: hasSubscriptionSerialLock(policy, this.profilesBilling()),
    };
  }

  private profilesBilling(): ProfileBillingRow[] {
    const rows = this.handle.sqlite
      .prepare('SELECT id, billing_type AS billingType FROM agent_account_profiles')
      .all() as Array<{ id: string; billingType: BillingType }>;
    return rows;
  }

  private teamOfProject(projectId: string): string | null {
    try {
      const project = this.handle.sqlite
        .prepare('SELECT team_id AS teamId FROM projects WHERE id = ?')
        .get(projectId) as { teamId: string | null } | undefined;
      if (project?.teamId) return project.teamId;
      const primary = this.handle.sqlite
        .prepare(
          'SELECT team_id AS teamId FROM project_teams WHERE project_id = ? ORDER BY is_primary DESC, team_id ASC LIMIT 1',
        )
        .get(projectId) as { teamId: string } | undefined;
      return primary?.teamId ?? null;
    } catch {
      return null;
    }
  }

  private assertCandidatesBelong(
    candidates: readonly string[],
    teamId: string | null,
    projectId: string | null,
    allowCrossTeamCandidates = false,
  ): ProfileBillingRow[] {
    const profiles = this.profilesBilling();
    const placeholders = candidates.map(() => '?').join(', ');
    const rows =
      candidates.length === 0
        ? []
        : (this.handle.sqlite
            .prepare(
              `SELECT id, team_id AS teamId, billing_type AS billingType FROM agent_account_profiles WHERE id IN (${placeholders})`,
            )
            .all(...candidates) as Array<{ id: string; teamId: string; billingType: BillingType }>);
    const found = new Map(rows.map((row) => [row.id, row] as const));
    let allowedTeams: Set<string> | null = null;
    if (!allowCrossTeamCandidates && teamId) {
      allowedTeams = new Set([teamId]);
    } else if (!allowCrossTeamCandidates && projectId) {
      const teams = new Set<string>();
      try {
        const owned = this.handle.sqlite
          .prepare(
            'SELECT team_id AS teamId FROM projects WHERE id = ? AND team_id IS NOT NULL UNION SELECT team_id FROM project_teams WHERE project_id = ?',
          )
          .all(projectId, projectId) as Array<{ teamId: string }>;
        for (const row of owned) teams.add(row.teamId);
      } catch {
        /* 项目/团队成员表缺失时不额外限制（旧库兼容） */
      }
      if (teams.size > 0) allowedTeams = teams;
    }
    for (const candidate of candidates) {
      const row = found.get(candidate);
      if (!row) {
        throw new AccountRelayError('CANDIDATE_NOT_FOUND', '候选列表包含不存在的账号 Profile', 404);
      }
      if (allowedTeams && !allowedTeams.has(row.teamId)) {
        throw new AccountRelayError(
          'CANDIDATE_TEAM_MISMATCH',
          '候选账号 Profile 不属于该策略的团队范围',
        );
      }
    }
    // 串行锁判断内部只看 policy.candidates 命中的 Profile，候选外订阅号不会误触发。
    return profiles;
  }
}
