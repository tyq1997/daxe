import type { DbHandle } from '../../db/client.ts';
import type {
  ProjectMemberCandidate,
  ProjectMemberView,
  ProjectMembersView,
  ReplaceProjectMembersInput,
} from './schemas.ts';
import { projectTeamIds } from './teams.ts';
import { isRole, type Role } from '../teams/roles.ts';
import { recordChange } from '../changes/ledger.ts';

export type ProjectMemberErrorCode = 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION';

export class ProjectMemberError extends Error {
  readonly code: ProjectMemberErrorCode;
  readonly details?: unknown;

  constructor(code: ProjectMemberErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'ProjectMemberError';
    this.code = code;
    this.details = details;
  }
}

interface UserRow {
  userId: string;
  name: string | null;
  email: string | null;
  teamId: string;
}

interface ProjectRow {
  lead_id: string | null;
  version: number;
}

interface MemberRow {
  userId: string;
  role: string;
  version: number;
}

const DEFAULT_ROLE: Role = 'member';

function asRole(value: unknown): Role {
  return isRole(value) ? value : DEFAULT_ROLE;
}

/**
 * TAN-11014：项目人类成员。
 *
 * 候选人只来自项目参与团队的真实成员（memberships + users）；Agent 成员池继续由
 * project_agents 管理，两者在读取视图中分开返回。所有写操作都校验候选资格，
 * 负责人自动成为项目成员；移除/离队时负责人置空而不是留下悬挂引用。
 */
export class ProjectMemberService {
  private readonly sqlite: DbHandle['sqlite'];

  constructor(handle: { sqlite: DbHandle['sqlite'] }) {
    this.sqlite = handle.sqlite;
  }

  private project(projectId: string): ProjectRow {
    const row = this.sqlite
      .prepare('SELECT lead_id, version FROM projects WHERE id = ?')
      .get(projectId) as ProjectRow | undefined;
    if (!row) throw new ProjectMemberError('NOT_FOUND', `项目不存在：${projectId}`);
    return row;
  }

  private teamId(projectId: string): string {
    return projectTeamIds(this.sqlite, projectId)[0] ?? '';
  }

  private record(
    projectId: string,
    action: string,
    version: number,
    actorId: string,
    changes: Array<{ field: string; from: unknown; to: unknown }>,
    metadata: Record<string, unknown> = {},
  ): void {
    recordChange(this.sqlite, {
      entityType: 'project_member',
      entityId: projectId,
      action,
      version,
      teamId: this.teamId(projectId),
      projectId,
      actorId,
      changes,
      metadata,
    });
  }

  /**
   * 项目参与团队中真实存在的用户，按用户去重并汇总其所属团队。
   * teamIds 覆盖用于同时变更团队归属的更新：按变更后的团队而非库中旧归属校验。
   */
  candidateMap(projectId: string, teamIds?: string[]): Map<string, ProjectMemberCandidate> {
    this.project(projectId);
    const scope = teamIds === undefined
      ? projectTeamIds(this.sqlite, projectId)
      : [...new Set(teamIds.filter(Boolean))];
    const result = new Map<string, ProjectMemberCandidate>();
    if (scope.length === 0) return result;
    const placeholders = scope.map(() => '?').join(', ');
    const rows = this.sqlite
      .prepare(
        `SELECT u.id AS userId, u.name, u.email, m.team_id AS teamId
           FROM memberships m
           JOIN users u ON u.id = m.user_id
          WHERE m.team_id IN (${placeholders})
          ORDER BY u.name, u.email, m.team_id`,
      )
      .all(...scope) as UserRow[];
    for (const row of rows) {
      const existing = result.get(row.userId);
      if (existing) {
        if (!existing.teams.includes(row.teamId)) existing.teams.push(row.teamId);
        continue;
      }
      result.set(row.userId, {
        userId: row.userId,
        name: row.name?.trim() || row.email || row.userId,
        email: row.email ?? null,
        teams: [row.teamId],
      });
    }
    return result;
  }

  candidates(projectId: string): ProjectMemberCandidate[] {
    return [...this.candidateMap(projectId).values()];
  }

  /** 已保存成员、负责人、合格候选与 Agent 成员池；刷新后直接回读。 */
  list(projectId: string): ProjectMembersView {
    const project = this.project(projectId);
    const candidates = this.candidateMap(projectId);
    const rows = this.sqlite
      .prepare(
        `SELECT pm.user_id AS userId, pm.role, pm.version, u.name, u.email
           FROM project_members pm
           LEFT JOIN users u ON u.id = pm.user_id
          WHERE pm.project_id = ?
          ORDER BY u.name, u.email, pm.user_id`,
      )
      .all(projectId) as Array<{
      userId: string;
      role: string;
      version: number;
      name: string | null;
      email: string | null;
    }>;
    const items: ProjectMemberView[] = rows.map((row) => ({
      userId: row.userId,
      name: row.name?.trim() || row.email || row.userId,
      email: row.email ?? null,
      teams: candidates.get(row.userId)?.teams ?? [],
      isLead: row.userId === project.lead_id,
      role: asRole(row.role),
      version: row.version,
    }));
    const leadId = project.lead_id ?? null;
    if (leadId && !items.some((item) => item.userId === leadId)) {
      const candidate = candidates.get(leadId);
      items.unshift({
        userId: leadId,
        name: candidate?.name ?? leadId,
        email: candidate?.email ?? null,
        teams: candidate?.teams ?? [],
        isLead: true,
        role: 'owner',
        version: 1,
      });
    }
    const agents = this.sqlite
      .prepare(
        `SELECT pa.agent_id AS agentId, a.name, pa.role, a.status,
                (SELECT COUNT(*) FROM runs r
                  WHERE r.agent_id = pa.agent_id
                    AND r.status IN ('queued','running','awaiting_approval')) AS activeRuns
           FROM project_agents pa
           JOIN agents a ON a.id = pa.agent_id
          WHERE pa.project_id = ?
            AND (a.seed_source IS NULL OR a.seed_source <> 'seed')
          ORDER BY CASE pa.role WHEN 'lead' THEN 0 ELSE 1 END, a.name`,
      )
      .all(projectId) as Array<{
      agentId: string;
      name: string;
      role: string;
      status: string;
      activeRuns: number;
    }>;
    return {
      projectId,
      leadId,
      items,
      candidates: [...candidates.values()],
      agents: agents.map((agent) => ({
        agentId: agent.agentId,
        name: agent.name,
        role: agent.role === 'lead' ? 'lead' : 'member',
        status: agent.status,
        activeRuns: agent.activeRuns,
      })),
    };
  }

  /** 供项目主服务在写 lead_id 前复用同一套候选校验，可指定变更后的团队归属。 */
  assertCandidateUser(
    projectId: string,
    userId: string,
    allowAnyUser = false,
    teamIds?: string[],
  ): void {
    this.assertCandidate(projectId, userId, allowAnyUser, teamIds);
  }

  /** 事务内确保用户在项目成员表中（不单独递增项目版本）。 */
  ensureMember(projectId: string, userId: string, role: Role = DEFAULT_ROLE): void {
    this.sqlite
      .prepare(
        `INSERT INTO project_members (project_id, user_id, role, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, user_id) DO NOTHING`,
      )
      .run(projectId, userId, role, new Date().toISOString(), new Date().toISOString());
  }

  private assertCandidate(
    projectId: string,
    userId: string,
    allowAnyUser: boolean,
    teamIds?: string[],
  ): void {
    if (allowAnyUser) {
      const row = this.sqlite.prepare('SELECT id FROM users WHERE id = ?').get(userId);
      if (!row) throw new ProjectMemberError('VALIDATION', `用户不存在：${userId}`, { userId });
      return;
    }
    if (!this.candidateMap(projectId, teamIds).has(userId)) {
      throw new ProjectMemberError(
        'VALIDATION',
        `用户不是项目参与团队成员：${userId}`,
        { userId, reason: 'NOT_PROJECT_TEAM_MEMBER' },
      );
    }
  }

  /** 团队归属变更或离队后，清掉已不合格的成员与负责人。 */
  reconcile(projectId: string, bumpVersion = false): void {
    this.project(projectId);
    const allowed = new Set(this.candidateMap(projectId).keys());
    const rows = this.sqlite
      .prepare('SELECT user_id AS userId FROM project_members WHERE project_id = ?')
      .all(projectId) as Array<{ userId: string }>;
    const stale = rows.filter((row) => !allowed.has(row.userId)).map((row) => row.userId);
    const current = this.project(projectId);
    const clearLead = current.lead_id !== null && !allowed.has(current.lead_id);
    if (stale.length === 0 && !clearLead) return;
    const now = new Date().toISOString();
    this.sqlite.transaction(() => {
      const remove = this.sqlite.prepare(
        'DELETE FROM project_members WHERE project_id = ? AND user_id = ?',
      );
      for (const userId of stale) remove.run(projectId, userId);
      if (clearLead) {
        this.sqlite
          .prepare(
            bumpVersion
              ? 'UPDATE projects SET lead_id = NULL, updated_at = ?, version = version + 1 WHERE id = ?'
              : 'UPDATE projects SET lead_id = NULL WHERE id = ?',
          )
          .run(...(bumpVersion ? [now, projectId] : [projectId]));
      }
    })();
  }

  /** 整组替换成员；负责人省略时，被移除的负责人自动清空。 */
  replace(
    projectId: string,
    input: ReplaceProjectMembersInput,
    opts: { bumpVersion?: boolean; allowAnyUser?: boolean; actorId?: string } = {},
  ): ProjectMembersView {
    const current = this.project(projectId);
    const bumpVersion = opts.bumpVersion !== false;
    const allowAnyUser = opts.allowAnyUser === true;
    const actorId = opts.actorId ?? 'local-user';
    const memberIds = [...new Set(input.memberIds)];
    for (const userId of memberIds) this.assertCandidate(projectId, userId, allowAnyUser);

    const leadId = input.leadId === undefined
      ? (current.lead_id !== null && memberIds.includes(current.lead_id) ? current.lead_id : null)
      : input.leadId;
    const finalIds = [...memberIds];
    if (leadId && !finalIds.includes(leadId)) {
      this.assertCandidate(projectId, leadId, allowAnyUser);
      finalIds.push(leadId);
    }
    for (const userId of Object.keys(input.roles ?? {})) {
      if (!finalIds.includes(userId)) {
        throw new ProjectMemberError('VALIDATION', `角色指定的用户不在成员列表中：${userId}`, {
          userId,
        });
      }
    }
    const before = this.sqlite
      .prepare('SELECT user_id AS userId, role, version FROM project_members WHERE project_id = ?')
      .all(projectId) as MemberRow[];
    const beforeByUser = new Map(before.map((row) => [row.userId, row]));
    const beforeRoles = new Map(before.map((row) => [row.userId, asRole(row.role)]));
    const now = new Date().toISOString();
    this.sqlite.transaction(() => {
      this.sqlite.prepare('DELETE FROM project_members WHERE project_id = ?').run(projectId);
      const insert = this.sqlite.prepare(
        `INSERT INTO project_members (project_id, user_id, role, created_at, updated_at, version)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const userId of finalIds) {
        const previous = beforeByUser.get(userId);
        const explicit = input.roles?.[userId];
        const inherited = userId === leadId ? 'owner' : (beforeRoles.get(userId) ?? DEFAULT_ROLE);
        const nextRole = explicit ?? inherited;
        // 保留未变角色的行版本；角色变化才递增，避免刷新成员列表就把别人的乐观锁打旧。
        const nextVersion = previous
          ? previous.role === nextRole
            ? previous.version
            : previous.version + 1
          : 1;
        insert.run(projectId, userId, nextRole, now, now, nextVersion);
      }
      const nextProjectVersion = bumpVersion ? current.version + 1 : current.version;
      this.sqlite
        .prepare(
          bumpVersion
            ? 'UPDATE projects SET lead_id = ?, updated_at = ?, version = version + 1 WHERE id = ?'
            : 'UPDATE projects SET lead_id = ?, updated_at = ? WHERE id = ?',
        )
        .run(leadId, now, projectId);
      const afterRoles = finalIds.map((userId) => ({
        userId,
        role: input.roles?.[userId] ?? (userId === leadId ? 'owner' : (beforeRoles.get(userId) ?? DEFAULT_ROLE)),
      }));
      this.record(
        projectId,
        'replaced',
        nextProjectVersion,
        actorId,
        [
          {
            field: 'members',
            from: before.map((row) => ({ userId: row.userId, role: asRole(row.role) })),
            to: afterRoles,
          },
          ...(current.lead_id !== leadId
            ? [{ field: 'leadId', from: current.lead_id, to: leadId }]
            : []),
        ],
        { leadId },
      );
    })();
    return this.list(projectId);
  }

  add(
    projectId: string,
    userId: string,
    allowAnyUser = false,
    role?: Role,
    actorId = 'local-user',
  ): ProjectMembersView {
    this.project(projectId);
    this.assertCandidate(projectId, userId, allowAnyUser);
    if (role !== undefined && !isRole(role)) {
      throw new ProjectMemberError('VALIDATION', `角色不合法：${role}`, { userId, role });
    }
    const now = new Date().toISOString();
    this.sqlite.transaction(() => {
      const existing = this.sqlite
        .prepare('SELECT role, version FROM project_members WHERE project_id = ? AND user_id = ?')
        .get(projectId, userId) as { role: string; version: number } | undefined;
      // 重复添加且未显式指定角色时保留原角色，避免把 admin/owner 静默降级为 member。
      const nextRole = role ?? (existing ? asRole(existing.role) : DEFAULT_ROLE);
      if (existing) {
        this.sqlite
          .prepare(
            `UPDATE project_members SET role = ?, updated_at = ?, version = version + 1
              WHERE project_id = ? AND user_id = ?`,
          )
          .run(nextRole, now, projectId, userId);
      } else {
        this.sqlite
          .prepare(
            `INSERT INTO project_members (project_id, user_id, role, created_at, updated_at, version)
             VALUES (?, ?, ?, ?, ?, 1)`,
          )
          .run(projectId, userId, nextRole, now, now);
      }
      this.sqlite
        .prepare('UPDATE projects SET updated_at = ?, version = version + 1 WHERE id = ?')
        .run(now, projectId);
      this.record(
        projectId,
        existing ? 'role_changed' : 'added',
        this.project(projectId).version,
        actorId,
        [{ field: 'role', from: existing ? asRole(existing.role) : null, to: nextRole }],
        { userId },
      );
    })();
    return this.list(projectId);
  }

  remove(projectId: string, userId: string, actorId = 'local-user'): ProjectMembersView {
    this.project(projectId);
    const now = new Date().toISOString();
    this.sqlite.transaction(() => {
      const existing = this.sqlite
        .prepare('SELECT role FROM project_members WHERE project_id = ? AND user_id = ?')
        .get(projectId, userId) as { role: string } | undefined;
      this.sqlite
        .prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?')
        .run(projectId, userId);
      this.sqlite
        .prepare('UPDATE projects SET lead_id = NULL WHERE id = ? AND lead_id = ?')
        .run(projectId, userId);
      this.sqlite
        .prepare('UPDATE projects SET updated_at = ?, version = version + 1 WHERE id = ?')
        .run(now, projectId);
      this.record(
        projectId,
        'removed',
        this.project(projectId).version,
        actorId,
        [{ field: 'role', from: existing ? asRole(existing.role) : null, to: null }],
        { userId },
      );
    })();
    return this.list(projectId);
  }

  /** 修改单个成员角色；提供 version 时做乐观锁，冲突返回最新版本与成员快照。 */
  setRole(
    projectId: string,
    userId: string,
    role: Role,
    opts: { version?: number; actorId?: string } = {},
  ): ProjectMembersView {
    this.project(projectId);
    if (!isRole(role)) {
      throw new ProjectMemberError('VALIDATION', `角色不合法：${role}`, { userId, role });
    }
    this.sqlite.transaction(() => {
      const row = this.sqlite
        .prepare('SELECT role, version FROM project_members WHERE project_id = ? AND user_id = ?')
        .get(projectId, userId) as { role: string; version: number } | undefined;
      if (!row) {
        throw new ProjectMemberError('NOT_FOUND', `项目成员不存在：${userId}`, { userId });
      }
      if (opts.version !== undefined && row.version !== opts.version) {
        throw new ProjectMemberError('CONFLICT', '版本冲突：请重读后重试', {
          version: row.version,
          latestVersion: row.version,
          latest: {
            userId,
            role: asRole(row.role),
            version: row.version,
          },
        });
      }
      const now = new Date().toISOString();
      this.sqlite
        .prepare(
          `UPDATE project_members SET role = ?, updated_at = ?, version = version + 1
            WHERE project_id = ? AND user_id = ?`,
        )
        .run(role, now, projectId, userId);
      this.sqlite
        .prepare('UPDATE projects SET updated_at = ?, version = version + 1 WHERE id = ?')
        .run(now, projectId);
      this.record(
        projectId,
        'role_changed',
        this.project(projectId).version,
        opts.actorId ?? 'local-user',
        [{ field: 'role', from: asRole(row.role), to: role }],
        { userId, memberVersion: row.version + 1 },
      );
    })();
    return this.list(projectId);
  }

  /** 替换负责人；负责人自动进入项目成员表并标记 owner。 */
  setLead(
    projectId: string,
    leadId: string | null,
    allowAnyUser = false,
    actorId = 'local-user',
  ): ProjectMembersView {
    const current = this.project(projectId);
    if (leadId) this.assertCandidate(projectId, leadId, allowAnyUser);
    const now = new Date().toISOString();
    this.sqlite.transaction(() => {
      if (leadId) {
        this.sqlite
          .prepare(
            `INSERT INTO project_members (project_id, user_id, role, created_at, updated_at, version)
             VALUES (?, ?, 'owner', ?, ?, 1)
             ON CONFLICT(project_id, user_id) DO UPDATE SET
               role = 'owner', updated_at = excluded.updated_at, version = version + 1`,
          )
          .run(projectId, leadId, now, now);
      }
      this.sqlite
        .prepare('UPDATE projects SET lead_id = ?, updated_at = ?, version = version + 1 WHERE id = ?')
        .run(leadId, now, projectId);
      this.record(
        projectId,
        'lead_changed',
        this.project(projectId).version,
        actorId,
        [{ field: 'leadId', from: current.lead_id, to: leadId }],
        { userId: leadId },
      );
    })();
    if (current.lead_id && leadId !== current.lead_id) this.reconcile(projectId);
    return this.list(projectId);
  }
}
