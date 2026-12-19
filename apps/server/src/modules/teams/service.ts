import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { can, canManageRole, isRole, type Permission, type Role } from './roles.ts';
import { recordChange } from '../changes/ledger.ts';

export type TeamErrorCode =
  | 'UNAUTHORIZED'
  /** TAN-11176：仅表示 access token 过期，云同步刷新器据此续期。 */
  | 'TOKEN_EXPIRED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'ALREADY_MEMBER'
  | 'CONFLICT'
  | 'INVITE_INVALID'
  | 'INVITE_EXPIRED'
  | 'OWNER_PROTECTED'
  /** TAN-11005：团队层级成环（或过深）被拒绝。 */
  | 'CYCLE'
  | 'VALIDATION_ERROR';

export class TeamError extends Error {
  readonly code: TeamErrorCode;
  readonly status: number;

  constructor(code: TeamErrorCode, message: string, status = 400) {
    super(message);
    this.name = 'TeamError';
    this.code = code;
    this.status = status;
  }
}

export interface MembershipView {
  teamId: string;
  userId: string;
  role: Role;
  email: string | null;
  name: string | null;
  createdAt: string;
}

export interface InviteView {
  id: string;
  teamId: string;
  email: string;
  role: Role;
  invitedBy: string;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface CreateInviteResult {
  invite: InviteView;
  /** 仅创建时返回一次；库里只存 sha256。 */
  token: string;
}

export interface TeamsOptions {
  /** 邀请有效期（毫秒），默认 7 天。 */
  inviteTtlMs?: number;
  now?: () => Date;
}

export const DEFAULT_INVITE_TTL_MS = 7 * 24 * 3600 * 1000;

/** 测试用内置团队：只在显式开启 bootstrap 开关且团队表为空时写入。 */
export const DEFAULT_TEAM_ID = 'team-dcl';
export const DEFAULT_TEAM_NAME = 'daxe';
export const DEFAULT_TEAM_KEY = 'DCL';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * 团队与成员服务。
 *
 * 角色：owner > admin > member > viewer；
 * - Owner 不可被移除/降级，只能通过 transferOwnership 转移；
 * - 邀请一次性（token 只存哈希）、可撤销、可过期；
 * - 跨团队隔离：所有操作都以 (teamId, userId) 的 membership 为前提。
 */
export class TeamsService {
  private readonly handle: DbHandle;
  private readonly now: () => Date;
  private readonly inviteTtlMs: number;

  constructor(handle: DbHandle, options: TeamsOptions = {}) {
    this.handle = handle;
    this.now = options.now ?? (() => new Date());
    this.inviteTtlMs = options.inviteTtlMs ?? DEFAULT_INVITE_TTL_MS;
  }

  private get db() {
    return this.handle.sqlite;
  }

  private iso(date: Date = this.now()): string {
    return date.toISOString();
  }

  private audit(teamId: string, actorId: string, action: string, detail: Record<string, unknown> = {}): void {
    this.db
      .prepare(
        `INSERT INTO activities (id, kind, actor_type, actor_id, issue_id, changes, metadata, created_at)
         VALUES (?, 'team.audit', 'user', ?, NULL, '[]', ?, ?)`,
      )
      .run(randomUUID(), actorId, JSON.stringify({ teamId, action, ...detail }), this.iso());
  }

  private membership(teamId: string, userId: string): { role: Role } | undefined {
    const row = this.db
      .prepare('SELECT role FROM memberships WHERE team_id = ? AND user_id = ?')
      .get(teamId, userId) as { role: string } | undefined;
    if (!row) return undefined;
    return { role: isRole(row.role) ? row.role : 'viewer' };
  }

  /** 写团队审计（供其它模块复用，如 Agent 共享）。 */
  recordAudit(teamId: string, actorId: string, action: string, detail: Record<string, unknown> = {}): void {
    this.audit(teamId, actorId, action, detail);
  }

  /** 断言 actor 在 team 内拥有某权限，返回其角色。 */
  requirePermission(teamId: string, actorId: string, permission: Permission): Role {
    const member = this.membership(teamId, actorId);
    if (!member) throw new TeamError('NOT_FOUND', '团队不存在或你不是成员', 404);
    if (!can(member.role, permission)) {
      throw new TeamError('FORBIDDEN', `当前角色（${member.role}）无权执行 ${permission}`, 403);
    }
    return member.role;
  }

  /** 创建团队：创建者即 owner（同一事务写 membership + 审计）。 */
  createTeam(actorId: string, input: { id?: string; name: string; key: string }): { id: string; name: string; key: string } {
    const name = input.name.trim();
    const key = input.key.trim().toUpperCase();
    if (!name) throw new TeamError('VALIDATION_ERROR', '团队名称不能为空', 400);
    if (!/^[A-Z][A-Z0-9]{1,9}$/.test(key)) {
      throw new TeamError('VALIDATION_ERROR', '团队 key 需 2-10 位大写字母/数字，且以字母开头', 400);
    }
    const user = this.db.prepare('SELECT id FROM users WHERE id = ?').get(actorId);
    if (!user) throw new TeamError('NOT_FOUND', '用户不存在', 404);
    const id = input.id?.trim() || `team-${randomUUID()}`;
    const now = this.iso();
    const tx = this.db.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM teams WHERE created_by = ? AND key = ?').get(actorId, key)) {
        throw new TeamError('CONFLICT', '你已创建过使用这个标识的团队，请换一个团队标识', 409);
      }
      if (this.db.prepare('SELECT 1 FROM teams WHERE id = ?').get(id)) {
        throw new TeamError('CONFLICT', '这个团队已存在', 409);
      }
      this.db.prepare('INSERT INTO teams (id, name, key, created_at, updated_at, created_by) VALUES (?, ?, ?, ?, ?, ?)').run(
        id,
        name,
        key,
        now,
        now,
        actorId,
      );
      this.db
        .prepare(
          `INSERT INTO memberships (team_id, user_id, role, created_at, updated_at)
           VALUES (?, ?, 'owner', ?, ?)`,
        )
        .run(id, actorId, now, now);
      this.audit(id, actorId, 'team.created', { name, key });
      recordChange(this.db, {
        entityType: 'team',
        entityId: id,
        action: 'created',
        version: 1,
        teamId: id,
        actorId,
        changes: [
          { field: 'name', from: null, to: name },
          { field: 'key', from: null, to: key },
        ],
      });
      const hasMembershipsTable = this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_team_memberships'")
        .get();
      if (hasMembershipsTable) {
        const localAgents = this.db
          .prepare(
            `SELECT id FROM agents
             WHERE owner_user_id = ? AND scope = 'local' AND (seed_source IS NULL OR seed_source != 'seed')`,
          )
          .all(actorId) as Array<{ id: string }>;
        const linkAgent = this.db.prepare(
          'INSERT OR IGNORE INTO agent_team_memberships (agent_id, team_id) VALUES (?, ?)',
        );
        for (const agent of localAgents) {
          linkAgent.run(agent.id, id);
        }
      }
    });
    tx.immediate();
    return { id, name, key };
  }

  deleteTeam(teamId: string, actorId: string): { id: string; deleted: true } {
    return this.db.transaction(() => {
      const role = this.requirePermission(teamId, actorId, 'settings.update');
      if (role !== 'owner') {
        throw new TeamError('FORBIDDEN', '只有团队所有者可以删除团队', 403);
      }
      const team = this.db.prepare('SELECT id, version FROM teams WHERE id = ?').get(teamId) as
        | { id: string; version: number }
        | undefined;
      if (!team) throw new TeamError('NOT_FOUND', '团队不存在', 404);
      recordChange(this.db, {
        entityType: 'team',
        entityId: teamId,
        action: 'deleted',
        version: team.version,
        teamId,
        actorId,
        changes: [{ field: 'deleted', from: false, to: true }],
      });
      this.db.prepare('DELETE FROM issues WHERE team_id = ?').run(teamId);
      this.db.prepare('DELETE FROM teams WHERE id = ?').run(teamId);
      return { id: teamId, deleted: true as const };
    }).immediate();
  }

  renameTeam(teamId: string, actorId: string, nextName: string): { id: string; name: string } {
    const name = nextName.trim();
    if (!name || name.length > 120) {
      throw new TeamError('VALIDATION_ERROR', '团队名称须为 1 至 120 个字符', 400);
    }
    return this.db.transaction(() => {
      this.requirePermission(teamId, actorId, 'settings.update');
      const team = this.db.prepare('SELECT name, version FROM teams WHERE id = ?').get(teamId) as
        | { name: string; version: number }
        | undefined;
      if (!team) throw new TeamError('NOT_FOUND', '团队不存在', 404);
      if (name !== team.name) {
        const version = team.version + 1;
        this.db
          .prepare('UPDATE teams SET name = ?, updated_at = ?, version = version + 1 WHERE id = ?')
          .run(name, this.iso(), teamId);
        this.audit(teamId, actorId, 'team.renamed', { from: team.name, to: name });
        recordChange(this.db, {
          entityType: 'team',
          entityId: teamId,
          action: 'updated',
          version,
          teamId,
          actorId,
          changes: [{ field: 'name', from: team.name, to: name }],
        });
      }
      return { id: teamId, name };
    }).immediate();
  }

  /** 测试用内置团队：空库时创建 daxe，并把现有用户加入，确保团队列表可见。 */
  ensureDefaultTeam(): { created: boolean; teamId: string | null } {
    const existing = this.db
      .prepare('SELECT id FROM teams WHERE id = ?')
      .get(DEFAULT_TEAM_ID) as { id: string } | undefined;
    if (!existing && this.db.prepare('SELECT 1 FROM teams LIMIT 1').get()) {
      return { created: false, teamId: null };
    }
    const users = this.db
      .prepare('SELECT id FROM users WHERE disabled_at IS NULL ORDER BY created_at ASC, id ASC')
      .all() as Array<{ id: string }>;
    if (!existing && users.length === 0) return { created: false, teamId: null };

    let created = false;
    this.db.transaction(() => {
      const now = this.iso();
      if (!existing) {
        this.db
          .prepare('INSERT INTO teams (id, name, key, icon, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(DEFAULT_TEAM_ID, DEFAULT_TEAM_NAME, DEFAULT_TEAM_KEY, 'DX', now, now);
        created = true;
      }
      const memberCount = (
        this.db.prepare('SELECT COUNT(*) AS count FROM memberships WHERE team_id = ?').get(DEFAULT_TEAM_ID) as {
          count: number;
        }
      ).count;
      if (memberCount === 0 && users.length > 0) {
        users.forEach((user, index) => {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO memberships (team_id, user_id, role, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .run(DEFAULT_TEAM_ID, user.id, index === 0 ? 'owner' : 'member', now, now);
        });
        this.audit(DEFAULT_TEAM_ID, users[0]?.id ?? 'local-user', 'team.bootstrap', {
          name: DEFAULT_TEAM_NAME,
          key: DEFAULT_TEAM_KEY,
        });
      }
    })();
    return { created, teamId: DEFAULT_TEAM_ID };
  }

  /** Retire only the unused team made by older desktop bootstrap code. */
  removeUnusedBootstrapTeam(): void {
    this.db.transaction(() => {
      const team = this.db.prepare(`
        SELECT created_at AS createdAt FROM teams
        WHERE id = ? AND name = ? AND key = ? AND icon = 'DX' AND updated_at = created_at
      `).get(DEFAULT_TEAM_ID, DEFAULT_TEAM_NAME, DEFAULT_TEAM_KEY) as { createdAt: string } | undefined;
      if (!team) return;

      const laterMember = this.db.prepare(`
        SELECT 1 FROM memberships
        WHERE team_id = ? AND (created_at <> ? OR updated_at <> ? OR role NOT IN ('owner', 'member'))
      `).get(DEFAULT_TEAM_ID, team.createdAt, team.createdAt);
      if (laterMember) return;

      const actions = this.db.prepare(`
        SELECT id, kind, metadata FROM activities WHERE instr(metadata, ?) > 0
      `).all(DEFAULT_TEAM_ID) as Array<{ id: string; kind: string; metadata: string }>;
      if (actions.length !== 1 || actions[0]?.kind !== 'team.audit') return;
      const bootstrap = JSON.parse(actions[0].metadata) as { teamId?: string; action?: string };
      if (bootstrap.teamId !== DEFAULT_TEAM_ID || bootstrap.action !== 'team.bootstrap') return;

      // Check every current team reference, including tables added by newer migrations.
      const references = this.db.prepare(`
        SELECT m.name AS tableName, c.name AS columnName
        FROM sqlite_schema m JOIN pragma_table_info(m.name) c
        WHERE m.type = 'table' AND m.name <> 'memberships'
          AND (c.name = 'team_id' OR c.name GLOB '*_team_id'
            OR c.name IN ('scope_id', 'ref_id', 'team_ids', 'team_ids_json'))
      `).all() as Array<{ tableName: string; columnName: string }>;
      const quote = (name: string): string => '"' + name.replaceAll('"', '""') + '"';
      for (const { tableName, columnName } of references) {
        const present = this.db.prepare(
          `SELECT 1 FROM ${quote(tableName)} WHERE instr(${quote(columnName)}, ?) > 0 LIMIT 1`,
        ).get(DEFAULT_TEAM_ID);
        if (present) return;
      }

      this.db.prepare('DELETE FROM teams WHERE id = ?').run(DEFAULT_TEAM_ID);
      this.db.prepare('DELETE FROM activities WHERE id = ?').run(actions[0].id);
    }).immediate();
  }

  /**
   * 我加入的团队（含角色与分诊开关）。
   * TAN-11005：附带 parentTeamId 与三个继承开关，侧栏据此渲染团队层级树。
   */
  listTeams(actorId: string): Array<{
    id: string;
    name: string;
    key: string;
    role: Role;
    triageEnabled: boolean;
    parentTeamId: string | null;
    inheritStates: boolean;
    inheritCycles: boolean;
    inheritLabels: boolean;
  }> {
    const rows = this.db
      .prepare(
        `SELECT t.id, t.name, t.key, t.triage_enabled, t.parent_team_id, t.inherit_states, t.inherit_cycles,
                t.inherit_labels, m.role
           FROM memberships m JOIN teams t ON t.id = m.team_id
          WHERE m.user_id = ? ORDER BY m.created_at`,
      )
      .all(actorId) as Array<{
      id: string;
      name: string;
      key: string;
      triage_enabled: number;
      parent_team_id: string | null;
      inherit_states: number;
      inherit_cycles: number;
      inherit_labels: number;
      role: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      key: row.key,
      triageEnabled: Boolean(row.triage_enabled),
      parentTeamId: row.parent_team_id ?? null,
      inheritStates: Boolean(row.inherit_states),
      inheritCycles: Boolean(row.inherit_cycles),
      inheritLabels: Boolean(row.inherit_labels),
      role: isRole(row.role) ? row.role : 'viewer',
    }));
  }

  /** TAN-11021：更新团队分诊开关（settings.update 权限，owner/admin）。 */
  updateSettings(
    teamId: string,
    actorId: string,
    input: { triageEnabled: boolean },
  ): { triageEnabled: boolean } {
    this.requirePermission(teamId, actorId, 'settings.update');
    const team = this.db.prepare('SELECT triage_enabled AS triageEnabled, version FROM teams WHERE id = ?').get(teamId) as
      | { triageEnabled: number; version: number }
      | undefined;
    if (!team) throw new TeamError('NOT_FOUND', '团队不存在', 404);
    const update = this.db.transaction(() => {
      this.db
        .prepare(
          'UPDATE teams SET triage_enabled = ?, updated_at = ?, version = version + 1 WHERE id = ?',
        )
        .run(input.triageEnabled ? 1 : 0, this.iso(), teamId);
      this.audit(teamId, actorId, 'team.triage_settings_updated', {
        triageEnabled: input.triageEnabled,
      });
      recordChange(this.db, {
        entityType: 'team',
        entityId: teamId,
        action: 'updated',
        version: team.version + 1,
        teamId,
        actorId,
        changes: [
          { field: 'triageEnabled', from: Boolean(team.triageEnabled), to: input.triageEnabled },
        ],
      });
    });
    update();
    return { triageEnabled: input.triageEnabled };
  }

  listMembers(teamId: string, actorId: string): MembershipView[] {
    this.requirePermission(teamId, actorId, 'team.read');
    const rows = this.db
      .prepare(
        `SELECT m.team_id, m.user_id, m.role, m.created_at, u.email, u.name
           FROM memberships m LEFT JOIN users u ON u.id = m.user_id
          WHERE m.team_id = ?
          ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'member' THEN 2 ELSE 3 END, m.created_at`,
      )
      .all(teamId) as Array<{
      team_id: string;
      user_id: string;
      role: string;
      created_at: string;
      email: string | null;
      name: string | null;
    }>;
    return rows.map((row) => ({
      teamId: row.team_id,
      userId: row.user_id,
      role: isRole(row.role) ? row.role : 'viewer',
      email: row.email,
      name: row.name,
      createdAt: row.created_at,
    }));
  }

  /** 创建邀请：需要 member.invite 权限；受邀者已是成员则拒绝。 */
  createInvite(teamId: string, actorId: string, input: { email: string; role?: Role }): CreateInviteResult {
    this.requirePermission(teamId, actorId, 'member.invite');
    const email = input.email.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw new TeamError('VALIDATION_ERROR', '邮箱格式不正确', 400);
    }
    const role = input.role ?? 'member';
    if (!isRole(role)) throw new TeamError('VALIDATION_ERROR', '角色不合法', 400);
    if (role === 'owner') throw new TeamError('VALIDATION_ERROR', '不能邀请 owner，请用所有权转移', 400);

    const existing = this.db
      .prepare(
        'SELECT m.user_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.team_id = ? AND u.email = ?',
      )
      .get(teamId, email) as { user_id: string } | undefined;
    if (existing) throw new TeamError('ALREADY_MEMBER', '该用户已是团队成员', 409);

    const token = randomBytes(32).toString('base64url');
    const id = `invite-${randomUUID()}`;
    const createdAt = this.iso();
    const expiresAt = this.iso(new Date(this.now().getTime() + this.inviteTtlMs));
    this.db
      .prepare(
        `INSERT INTO team_invites (id, team_id, email, role, token_hash, invited_by, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, teamId, email, role, sha256(token), actorId, expiresAt, createdAt);

    this.audit(teamId, actorId, 'member.invited', { email, role, inviteId: id });
    return {
      invite: {
        id,
        teamId,
        email,
        role,
        invitedBy: actorId,
        expiresAt,
        acceptedAt: null,
        revokedAt: null,
        createdAt,
      },
      token,
    };
  }

  /** 接受邀请：token 一次性；成功后写入 membership 并标记已接受。 */
  acceptInvite(token: string, actorId: string): { teamId: string; role: Role } {
    const row = this.db
      .prepare('SELECT * FROM team_invites WHERE token_hash = ?')
      .get(sha256(token.trim())) as
      | {
          id: string;
          team_id: string;
          email: string;
          role: string;
          expires_at: string;
          accepted_at: string | null;
          revoked_at: string | null;
        }
      | undefined;
    if (!row) throw new TeamError('INVITE_INVALID', '邀请不存在或已失效', 404);
    if (row.revoked_at) throw new TeamError('INVITE_INVALID', '邀请已撤销', 410);
    if (row.accepted_at) throw new TeamError('INVITE_INVALID', '邀请已被使用', 410);
    if (Date.parse(row.expires_at) <= this.now().getTime()) {
      throw new TeamError('INVITE_EXPIRED', '邀请已过期', 410);
    }

    const user = this.db.prepare('SELECT id, email FROM users WHERE id = ?').get(actorId) as
      | { id: string; email: string }
      | undefined;
    if (!user) throw new TeamError('NOT_FOUND', '用户不存在', 404);
    if (user.email.toLowerCase() !== row.email.toLowerCase()) {
      throw new TeamError('FORBIDDEN', '邀请邮箱与当前用户不一致', 403);
    }

    const role = isRole(row.role) ? row.role : 'member';
    const now = this.iso();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO memberships (team_id, user_id, role, invited_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(team_id, user_id) DO UPDATE SET role = excluded.role, updated_at = excluded.updated_at`,
        )
        .run(row.team_id, actorId, role, row.id, now, now);
      this.db
        .prepare('UPDATE team_invites SET accepted_at = ?, accepted_by = ? WHERE id = ?')
        .run(now, actorId, row.id);
      this.audit(row.team_id, actorId, 'member.joined', { role, inviteId: row.id });
    });
    tx();
    return { teamId: row.team_id, role };
  }

  revokeInvite(teamId: string, actorId: string, inviteId: string): InviteView {
    this.requirePermission(teamId, actorId, 'member.invite');
    const row = this.db
      .prepare('SELECT * FROM team_invites WHERE id = ? AND team_id = ?')
      .get(inviteId, teamId) as
      | {
          id: string;
          team_id: string;
          email: string;
          role: string;
          invited_by: string;
          expires_at: string;
          accepted_at: string | null;
          revoked_at: string | null;
          created_at: string;
        }
      | undefined;
    if (!row) throw new TeamError('NOT_FOUND', '邀请不存在', 404);
    if (row.accepted_at) throw new TeamError('VALIDATION_ERROR', '邀请已被接受，不能撤销', 400);
    const revokedAt = row.revoked_at ?? this.iso();
    this.db.prepare('UPDATE team_invites SET revoked_at = ? WHERE id = ?').run(revokedAt, inviteId);
    this.audit(teamId, actorId, 'invite.revoked', { inviteId, email: row.email });
    return {
      id: row.id,
      teamId: row.team_id,
      email: row.email,
      role: isRole(row.role) ? row.role : 'member',
      invitedBy: row.invited_by,
      expiresAt: row.expires_at,
      acceptedAt: row.accepted_at,
      revokedAt,
      createdAt: row.created_at,
    };
  }

  listInvites(teamId: string, actorId: string): InviteView[] {
    this.requirePermission(teamId, actorId, 'team.read');
    const rows = this.db
      .prepare('SELECT * FROM team_invites WHERE team_id = ? ORDER BY created_at DESC')
      .all(teamId) as Array<{
      id: string;
      team_id: string;
      email: string;
      role: string;
      invited_by: string;
      expires_at: string;
      accepted_at: string | null;
      revoked_at: string | null;
      created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      teamId: row.team_id,
      email: row.email,
      role: isRole(row.role) ? row.role : 'member',
      invitedBy: row.invited_by,
      expiresAt: row.expires_at,
      acceptedAt: row.accepted_at,
      revokedAt: row.revoked_at,
      createdAt: row.created_at,
    }));
  }

  /** 移除成员：Owner 不可被移除；只能移除比自己低的角色，或自己退出（viewer/member/admin）。 */
  removeMember(teamId: string, actorId: string, targetId: string): { removed: boolean } {
    const actorRole = this.requirePermission(teamId, actorId, 'member.remove');
    const target = this.membership(teamId, targetId);
    if (!target) throw new TeamError('NOT_FOUND', '成员不存在', 404);
    if (target.role === 'owner') {
      throw new TeamError('OWNER_PROTECTED', 'Owner 不能被移除，请先转移所有权', 409);
    }
    if (!canManageRole(actorRole, target.role)) {
      throw new TeamError('FORBIDDEN', '不能移除同级或更高角色的成员', 403);
    }
    const remove = this.db.transaction(() => {
      const version =
        (this.db.prepare('SELECT version FROM teams WHERE id = ?').get(teamId) as { version: number })
          .version + 1;
      this.db
        .prepare('UPDATE teams SET updated_at = ?, version = version + 1 WHERE id = ?')
        .run(this.iso(), teamId);
      this.db.prepare('DELETE FROM memberships WHERE team_id = ? AND user_id = ?').run(teamId, targetId);
      this.audit(teamId, actorId, 'member.removed', { userId: targetId, role: target.role });
      recordChange(this.db, {
        entityType: 'team',
        entityId: teamId,
        action: 'removed',
        version,
        teamId,
        actorId,
        changes: [{ field: 'role', from: target.role, to: null }],
        metadata: { userId: targetId },
      });
    });
    remove();
    return { removed: true };
  }

  /** 修改角色：不能改 Owner，不能把别人提升到 owner，不能操作同级/更高。 */
  updateRole(teamId: string, actorId: string, targetId: string, role: Role): MembershipView {
    const actorRole = this.requirePermission(teamId, actorId, 'member.role.update');
    if (!isRole(role)) throw new TeamError('VALIDATION_ERROR', '角色不合法', 400);
    if (role === 'owner') {
      throw new TeamError('VALIDATION_ERROR', '不能直接设为 owner，请用所有权转移', 400);
    }
    const target = this.membership(teamId, targetId);
    if (!target) throw new TeamError('NOT_FOUND', '成员不存在', 404);
    if (target.role === 'owner') {
      throw new TeamError('OWNER_PROTECTED', '不能修改 Owner 角色，请先转移所有权', 409);
    }
    if (!canManageRole(actorRole, target.role)) {
      throw new TeamError('FORBIDDEN', '不能修改同级或更高角色的成员', 403);
    }
    const update = this.db.transaction(() => {
      const version =
        (this.db.prepare('SELECT version FROM teams WHERE id = ?').get(teamId) as { version: number })
          .version + 1;
      this.db
        .prepare('UPDATE teams SET updated_at = ?, version = version + 1 WHERE id = ?')
        .run(this.iso(), teamId);
      this.db
        .prepare('UPDATE memberships SET role = ?, updated_at = ? WHERE team_id = ? AND user_id = ?')
        .run(role, this.iso(), teamId, targetId);
      this.audit(teamId, actorId, 'member.role_changed', { userId: targetId, from: target.role, to: role });
      recordChange(this.db, {
        entityType: 'team',
        entityId: teamId,
        action: 'role_changed',
        version,
        teamId,
        actorId,
        changes: [{ field: 'role', from: target.role, to: role }],
        metadata: { userId: targetId },
      });
    });
    update();
    const member = this.listMembers(teamId, actorId).find((item) => item.userId === targetId);
    if (!member) throw new TeamError('NOT_FOUND', '成员不存在', 404);
    return member;
  }

  /** 所有权转移：原 Owner 降为 admin，目标成员升为 owner（同一事务）。 */
  transferOwnership(teamId: string, actorId: string, targetId: string): { previousOwner: string } {
    this.requirePermission(teamId, actorId, 'owner.transfer');
    const actor = this.membership(teamId, actorId);
    if (actor?.role !== 'owner') throw new TeamError('FORBIDDEN', '只有 Owner 可以转移所有权', 403);
    const target = this.membership(teamId, targetId);
    if (!target) throw new TeamError('NOT_FOUND', '目标成员不存在', 404);
    if (targetId === actorId) throw new TeamError('VALIDATION_ERROR', '不能转移给自己', 400);

    const now = this.iso();
    const tx = this.db.transaction(() => {
      const version =
        (this.db.prepare('SELECT version FROM teams WHERE id = ?').get(teamId) as { version: number })
          .version + 1;
      this.db
        .prepare("UPDATE memberships SET role = 'admin', updated_at = ? WHERE team_id = ? AND user_id = ?")
        .run(now, teamId, actorId);
      this.db
        .prepare("UPDATE memberships SET role = 'owner', updated_at = ? WHERE team_id = ? AND user_id = ?")
        .run(now, teamId, targetId);
      this.db
        .prepare('UPDATE teams SET updated_at = ?, version = version + 1 WHERE id = ?')
        .run(now, teamId);
      this.audit(teamId, actorId, 'owner.transferred', { from: actorId, to: targetId });
      recordChange(this.db, {
        entityType: 'team',
        entityId: teamId,
        action: 'role_changed',
        version,
        teamId,
        actorId,
        changes: [
          { field: 'ownerId', from: actorId, to: targetId },
          { field: 'role', from: 'admin', to: 'owner' },
        ],
        metadata: { userId: targetId, previousOwner: actorId },
      });
    });
    tx();
    return { previousOwner: actorId };
  }

  /** 审计查询：团队维度的最近操作。 */
  recentAudit(teamId: string, actorId: string, limit = 50): Array<Record<string, unknown>> {
    this.requirePermission(teamId, actorId, 'team.read');
    const rows = this.db
      .prepare(
        `SELECT id, actor_id, metadata, created_at FROM activities
          WHERE kind = 'team.audit' AND json_extract(metadata, '$.teamId') = ?
          ORDER BY created_at DESC LIMIT ?`,
      )
      .all(teamId, Math.min(Math.max(1, limit), 200)) as Array<{
      id: string;
      actor_id: string;
      metadata: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      actorId: row.actor_id,
      at: row.created_at,
      ...(JSON.parse(row.metadata) as Record<string, unknown>),
    }));
  }
}
