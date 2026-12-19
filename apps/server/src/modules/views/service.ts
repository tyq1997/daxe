import { randomBytes, randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { can, isRole, type Role } from '../teams/roles.ts';

/** TAN-11010：视图范围。personal=个人，team=团队，workspace=工作区。 */
export const VIEW_SCOPES = ['personal', 'team', 'workspace'] as const;
export type ViewScope = (typeof VIEW_SCOPES)[number];

/** 身份：JWT 登录用户，或本机静态 token / 开发模式下的设备身份。 */
export interface ViewActor {
  id: string;
  authenticated: boolean;
}

export interface ViewRecord {
  id: string;
  name: string;
  config: Record<string, unknown>;
  scope: ViewScope;
  ownerId: string | null;
  teamId: string | null;
  favorite: boolean;
  canEdit: boolean;
  /** 仅通过分享链接读取：只读访问者，不代表登录身份。 */
  viaShare: boolean;
  shared: boolean;
  shareToken: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

interface ViewRow {
  id: string;
  name: string;
  config: string;
  scope: string;
  owner_id: string | null;
  team_id: string | null;
  shared: number;
  share_token: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  favorite?: number;
}

export interface ViewInput {
  name: string;
  config: Record<string, unknown>;
  scope?: ViewScope;
  teamId?: string | null;
}

export interface ViewUpdate {
  name?: string;
  config?: Record<string, unknown>;
  scope?: ViewScope;
  teamId?: string | null;
  version?: number;
}

/**
 * 视图服务：所有者、范围、权限、收藏与分享链接。
 *
 * 兼容 0004 旧视图：owner_id 为 NULL 的历史行按工作区可见处理，
 * 且保留原设备的编辑能力（升级后不会突然不能改旧视图）。
 */
export class ViewsService {
  private readonly db: DbHandle['sqlite'];

  constructor(handle: DbHandle) {
    this.db = handle.sqlite;
  }

  private roleOf(teamId: string, actorId: string): Role | null {
    const row = this.db
      .prepare('SELECT role FROM memberships WHERE team_id = ? AND user_id = ?')
      .get(teamId, actorId) as { role: string } | undefined;
    return row && isRole(row.role) ? row.role : null;
  }

  private scopeOf(row: ViewRow): ViewScope {
    return (VIEW_SCOPES as readonly string[]).includes(row.scope) ? (row.scope as ViewScope) : 'workspace';
  }

  /**
   * 团队视图先看「目标视图所属团队」的当前成员资格与角色，再应用创建者规则：
   * 创建者被移出团队或降为 viewer 后立即失去编辑权；owner/admin 仍可管理团队视图。
   */
  private canEdit(row: ViewRow, actor: ViewActor): boolean {
    if (this.scopeOf(row) === 'team' && row.team_id) {
      const role = this.roleOf(row.team_id, actor.id);
      if (!can(role, 'issue.read')) return false;
      if (row.owner_id === actor.id) return can(role, 'issue.write');
      return role === 'owner' || role === 'admin';
    }
    // 旧数据没有所有者：只保留显式本地模式的编辑能力，登录用户不能借旧数据提权。
    if (row.owner_id === null) return !actor.authenticated;
    return row.owner_id === actor.id;
  }

  private visible(row: ViewRow, actor: ViewActor, teamId?: string | null): boolean {
    const scope = this.scopeOf(row);
    if (scope === 'personal') return row.owner_id === actor.id;
    if (scope === 'team') {
      if (teamId && row.team_id !== teamId) return false;
      if (!row.team_id) return false;
      return can(this.roleOf(row.team_id, actor.id), 'issue.read');
    }
    // 工作区视图属于登录身份；未登录的显式本地模式只看到无所有者的历史视图。
    if (row.owner_id === null) return true;
    return actor.authenticated;
  }

  private toView(row: ViewRow, actor: ViewActor, viaShare = false): ViewRecord {
    const canEdit = viaShare ? false : this.canEdit(row, actor);
    return {
      id: row.id,
      name: row.name,
      config: JSON.parse(row.config) as Record<string, unknown>,
      scope: this.scopeOf(row),
      ownerId: row.owner_id,
      teamId: row.team_id,
      favorite: viaShare ? false : Boolean(row.favorite),
      canEdit,
      viaShare,
      shared: Boolean(row.shared),
      shareToken: canEdit ? row.share_token : null,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private row(id: string): ViewRow {
    const row = this.db.prepare('SELECT * FROM views WHERE id = ?').get(id) as ViewRow | undefined;
    if (!row) throw appError('NOT_FOUND', '视图不存在');
    return row;
  }

  private requireEditable(row: ViewRow, actor: ViewActor): void {
    if (!this.canEdit(row, actor)) {
      throw appError('FORBIDDEN', '无权编辑该视图：只有所有者或团队管理员可以修改、删除或分享', {
        viewId: row.id,
      });
    }
  }

  private requireTeamWrite(teamId: string, actor: ViewActor): void {
    if (!can(this.roleOf(teamId, actor.id), 'issue.write')) {
      throw appError('FORBIDDEN', '无权在该团队创建或编辑团队视图', { teamId });
    }
  }

  list(actor: ViewActor, options: { teamId?: string | null } = {}): ViewRecord[] {
    const rows = this.db
      .prepare(
        `SELECT v.*, EXISTS(
           SELECT 1 FROM view_favorites f WHERE f.view_id = v.id AND f.user_id = ?
         ) AS favorite FROM views v ORDER BY favorite DESC, v.updated_at DESC`,
      )
      .all(actor.id) as ViewRow[];
    return rows.filter((row) => this.visible(row, actor, options.teamId ?? null)).map((row) => this.toView(row, actor));
  }

  create(actor: ViewActor, input: ViewInput): ViewRecord {
    const scope = input.scope ?? 'personal';
    if (!(VIEW_SCOPES as readonly string[]).includes(scope)) {
      throw appError('VALIDATION_ERROR', '视图范围只能是 personal、team 或 workspace');
    }
    const teamId = scope === 'team' ? input.teamId?.trim() || null : null;
    if (scope === 'team' && !teamId) throw appError('VALIDATION_ERROR', '团队视图必须指定 teamId');
    if (scope === 'team' && teamId) this.requireTeamWrite(teamId, actor);

    const id = randomUUID();
    const now = new Date().toISOString();
    const ownerId = actor.authenticated ? actor.id : actor.id;
    this.db
      .prepare(
        `INSERT INTO views (id, name, config, scope, owner_id, team_id, created_at, updated_at, version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(id, input.name.trim(), JSON.stringify(input.config), scope, ownerId, teamId, now, now);
    return this.toView(this.row(id), actor);
  }

  update(actor: ViewActor, id: string, input: ViewUpdate): ViewRecord {
    const row = this.row(id);
    this.requireEditable(row, actor);
    if (input.version !== undefined && input.version !== row.version) {
      throw appError('CONFLICT', '视图已被其他设备修改，请刷新后重试', {
        expected: input.version,
        actual: row.version,
      });
    }
    const nextScope = input.scope ?? this.scopeOf(row);
    if (!(VIEW_SCOPES as readonly string[]).includes(nextScope)) {
      throw appError('VALIDATION_ERROR', '视图范围只能是 personal、team 或 workspace');
    }
    const nextTeamId =
      nextScope === 'team' ? input.teamId?.trim() || row.team_id : null;
    if (nextScope === 'team' && !nextTeamId) {
      throw appError('VALIDATION_ERROR', '团队视图必须指定 teamId');
    }
    if (nextScope === 'team' && nextTeamId) this.requireTeamWrite(nextTeamId, actor);

    const name = input.name?.trim() || row.name;
    const config = JSON.stringify(input.config ?? JSON.parse(row.config));
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE views SET name = ?, config = ?, scope = ?, team_id = ?, updated_at = ?, version = version + 1
         WHERE id = ?`,
      )
      .run(name, config, nextScope, nextTeamId, now, id);
    return this.toView(this.row(id), actor);
  }

  duplicate(actor: ViewActor, id: string): ViewRecord {
    const source = this.row(id);
    if (!this.visible(source, actor)) throw appError('FORBIDDEN', '无权复制该视图');
    return this.create(actor, {
      name: `${source.name} 副本`,
      config: JSON.parse(source.config) as Record<string, unknown>,
      scope: this.scopeOf(source),
      teamId: source.team_id,
    });
  }

  remove(actor: ViewActor, id: string): void {
    const row = this.row(id);
    this.requireEditable(row, actor);
    this.db.prepare('DELETE FROM views WHERE id = ?').run(id);
  }

  setFavorite(actor: ViewActor, id: string, favorite: boolean): ViewRecord {
    const row = this.row(id);
    if (!this.visible(row, actor)) throw appError('FORBIDDEN', '无权收藏该视图');
    if (favorite) {
      this.db
        .prepare('INSERT OR IGNORE INTO view_favorites (user_id, view_id) VALUES (?, ?)')
        .run(actor.id, id);
    } else {
      this.db.prepare('DELETE FROM view_favorites WHERE user_id = ? AND view_id = ?').run(actor.id, id);
    }
    const updated = this.db
      .prepare(
        `SELECT v.*, EXISTS(
           SELECT 1 FROM view_favorites f WHERE f.view_id = v.id AND f.user_id = ?
         ) AS favorite FROM views v WHERE v.id = ?`,
      )
      .get(actor.id, id) as ViewRow;
    return this.toView(updated, actor);
  }

  share(actor: ViewActor, id: string, shared: boolean): ViewRecord {
    const row = this.row(id);
    this.requireEditable(row, actor);
    const token = shared ? row.share_token ?? randomBytes(18).toString('base64url') : null;
    this.db.prepare('UPDATE views SET shared = ?, share_token = ? WHERE id = ?').run(shared ? 1 : 0, token, id);
    return this.toView(this.row(id), actor);
  }

  /** 分享链接入口：个人视图凭 token 订阅；团队视图仍要求成员身份。 */
  shared(token: string, actor: ViewActor): ViewRecord {
    const row = this.db
      .prepare('SELECT * FROM views WHERE share_token = ? AND shared = 1')
      .get(token) as ViewRow | undefined;
    if (!row) throw appError('NOT_FOUND', '分享链接不存在或已被撤销');
    if (this.scopeOf(row) === 'team' && row.team_id) {
      if (!can(this.roleOf(row.team_id, actor.id), 'issue.read')) {
        throw appError('FORBIDDEN', '该团队视图仅对团队成员开放');
      }
    }
    // 分享链接只授予读取：不暴露 favorite/shareToken，canEdit 恒为 false。
    return this.toView(row, actor, true);
  }
}
