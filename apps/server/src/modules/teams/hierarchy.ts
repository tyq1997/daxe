import type { DbHandle } from '../../db/client.ts';
import { can, isRole, type Role } from './roles.ts';
import { TeamError, type TeamsService } from './service.ts';
import {
  ancestorsOf,
  childTeams,
  descendantsOf,
  HIERARCHY_DOMAINS,
  MAX_HIERARCHY_DEPTH,
  membershipRole,
  readTeamRow,
  resolveSettingsSource,
  type HierarchyDomain,
  type SettingsSource,
  type TeamHierarchyRow,
} from './hierarchy-resolver.ts';

export interface TeamRefView {
  id: string;
  name: string;
  key: string;
  /** 当前操作者在该团队的角色；不是成员时为 null。 */
  role: Role | null;
}

export interface HierarchyChildView extends TeamRefView {
  inheritStates: boolean;
  inheritCycles: boolean;
  inheritLabels: boolean;
}

export type CandidateReason = 'ok' | 'self' | 'descendant' | 'no-access';

export interface ParentCandidateView extends TeamRefView {
  eligible: boolean;
  reason: CandidateReason;
}

export interface DomainSourceView extends SettingsSource {
  domain: HierarchyDomain;
}

export interface TeamHierarchyView {
  team: TeamRefView;
  parent: TeamRefView | null;
  /** 根在最前，直接父团队在最后。 */
  ancestors: TeamRefView[];
  children: HierarchyChildView[];
  /** 根团队为 0。 */
  depth: number;
  settings: { inheritStates: boolean; inheritCycles: boolean; inheritLabels: boolean };
  /** 每个领域的配置来源（inherited=true 表示读的是 from 那个团队的配置）。 */
  sources: Record<HierarchyDomain, DomainSourceView>;
  /** 可作为父团队的候选（只列当前操作者是成员的团队，并标出不可选原因）。 */
  candidates: ParentCandidateView[];
  permissions: { canEditSettings: boolean; canChangeParent: boolean };
}

export interface SetParentInput {
  parentTeamId: string | null;
  inheritStates?: boolean;
  inheritCycles?: boolean;
  inheritLabels?: boolean;
}

export interface SetInheritanceInput {
  inheritStates?: boolean;
  inheritCycles?: boolean;
  inheritLabels?: boolean;
}

function ref(row: TeamHierarchyRow, role: Role | null): TeamRefView {
  return { id: row.id, name: row.name, key: row.key, role };
}

/**
 * TAN-11005：团队层级与设置继承。
 *
 * 权限边界（与既有团队权限完全兼容，只做加法）：
 * - 读层级：team.read；
 * - 改父团队 / 改继承开关：settings.update（沿用 owner/admin 才能改团队设置）；
 * - 挂靠父团队额外要求「操作者本身是父团队成员」，否则视为无权限挂靠并拒绝；
 * - 成环（自己挂自己、挂到自己的后代、链路过深）一律拒绝；
 * - 这些校验只收紧层级操作，不改变成员、角色、事项等既有权限判定。
 */
export class TeamHierarchyService {
  private readonly handle: DbHandle;
  private readonly teams: TeamsService;

  constructor(handle: DbHandle, teams: TeamsService) {
    this.handle = handle;
    this.teams = teams;
  }

  private get db() {
    return this.handle.sqlite;
  }

  private iso(): string {
    return new Date().toISOString();
  }

  private requireTeam(teamId: string): TeamHierarchyRow {
    const row = readTeamRow(this.db, teamId);
    if (!row) throw new TeamError('NOT_FOUND', `团队不存在：${teamId}`, 404);
    return row;
  }

  private roleOf(teamId: string, actorId: string): Role | null {
    const role = membershipRole(this.db, teamId, actorId);
    return isRole(role) ? role : null;
  }

  /** 读取层级视图：父子、祖先链、子团队、每个领域的设置来源与可挂靠候选。 */
  get(teamId: string, actorId: string): TeamHierarchyView {
    const role = this.teams.requirePermission(teamId, actorId, 'team.read');
    const team = this.requireTeam(teamId);
    const ancestors = ancestorsOf(this.db, teamId);
    const parentRow = ancestors.length > 0 ? ancestors[ancestors.length - 1]! : null;
    const children = childTeams(this.db, teamId);
    const descendantIds = new Set(descendantsOf(this.db, teamId).map((row) => row.id));

    const sources = Object.fromEntries(
      HIERARCHY_DOMAINS.map((domain) => {
        const resolved = resolveSettingsSource(this.db, teamId, domain);
        const view: DomainSourceView = {
          domain,
          sourceTeamId: resolved?.sourceTeamId ?? teamId,
          from: resolved?.from ?? null,
          inherited: resolved?.inherited ?? false,
          reason: resolved?.reason ?? 'own',
        };
        return [domain, view];
      }),
    ) as Record<HierarchyDomain, DomainSourceView>;

    // 候选父团队：只列操作者是成员的团队（即本人可见范围），其余团队不暴露名称。
    const visible = this.db
      .prepare(
        `SELECT t.id, t.name, t.key, m.role FROM memberships m JOIN teams t ON t.id = m.team_id
          WHERE m.user_id = ? ORDER BY t.name ASC, t.id ASC`,
      )
      .all(actorId) as Array<{ id: string; name: string; key: string; role: string }>;
    const candidates: ParentCandidateView[] = visible.map((row) => {
      const reason: CandidateReason = row.id === teamId ? 'self' : descendantIds.has(row.id) ? 'descendant' : 'ok';
      return {
        id: row.id,
        name: row.name,
        key: row.key,
        role: isRole(row.role) ? row.role : null,
        eligible: reason === 'ok',
        reason,
      };
    });

    const canEditSettings = can(role, 'settings.update');
    return {
      team: ref(team, role),
      parent: parentRow ? ref(parentRow, this.roleOf(parentRow.id, actorId)) : null,
      ancestors: ancestors.map((row) => ref(row, this.roleOf(row.id, actorId))),
      children: children.map((row) => ({
        ...ref(row, this.roleOf(row.id, actorId)),
        inheritStates: row.inheritStates,
        inheritCycles: row.inheritCycles,
        inheritLabels: row.inheritLabels,
      })),
      depth: ancestors.length,
      settings: {
        inheritStates: team.inheritStates,
        inheritCycles: team.inheritCycles,
        inheritLabels: team.inheritLabels,
      },
      sources,
      candidates,
      permissions: {
        canEditSettings,
        // 真正能否挂靠还要看目标父团队（写入时再校验一次）。
        canChangeParent: canEditSettings,
      },
    };
  }

  /**
   * 设置/清除父团队（安全移动）。
   *
   * 清除父团队会同时关闭三个继承开关：否则会留下「开了继承但没有父团队」的悬空状态。
   */
  setParent(teamId: string, actorId: string, input: SetParentInput): TeamHierarchyView {
    this.teams.requirePermission(teamId, actorId, 'settings.update');
    const team = this.requireTeam(teamId);
    const parentId = input.parentTeamId?.trim() || null;

    if (parentId !== null) {
      if (parentId === teamId) {
        throw new TeamError('CYCLE', '不能把团队挂到它自己下面', 409);
      }
      const parent = readTeamRow(this.db, parentId);
      if (!parent) throw new TeamError('NOT_FOUND', `父团队不存在：${parentId}`, 404);
      // 父团队不能是自己的后代，否则 A→B→A 成环。
      if (descendantsOf(this.db, teamId).some((row) => row.id === parentId)) {
        throw new TeamError('CYCLE', `团队「${parent.name}」是当前团队的下级，不能反向挂靠（会形成循环）`, 409);
      }
      // 深度：新链路长度 = 父团队祖先数 + 1（自己）。
      if (ancestorsOf(this.db, parentId).length + 1 > MAX_HIERARCHY_DEPTH) {
        throw new TeamError('VALIDATION_ERROR', `团队层级不能超过 ${MAX_HIERARCHY_DEPTH} 层`, 400);
      }
      // 无权限挂靠：操作者必须是父团队成员。
      if (!membershipRole(this.db, parentId, actorId)) {
        throw new TeamError('FORBIDDEN', `你不是团队「${parent.name}」的成员，不能挂到该团队下`, 403);
      }
    }

    const nextFlags =
      parentId === null
        ? { inheritStates: false, inheritCycles: false, inheritLabels: false }
        : {
            inheritStates: input.inheritStates ?? team.inheritStates,
            inheritCycles: input.inheritCycles ?? team.inheritCycles,
            inheritLabels: input.inheritLabels ?? team.inheritLabels,
          };

    const now = this.iso();
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE teams
              SET parent_team_id = ?, inherit_states = ?, inherit_cycles = ?, inherit_labels = ?,
                  updated_at = ?, version = version + 1
            WHERE id = ?`,
        )
        .run(
          parentId,
          nextFlags.inheritStates ? 1 : 0,
          nextFlags.inheritCycles ? 1 : 0,
          nextFlags.inheritLabels ? 1 : 0,
          now,
          teamId,
        );
      this.teams.recordAudit(teamId, actorId, parentId === null ? 'team.parent_cleared' : 'team.parent_set', {
        from: team.parentTeamId,
        to: parentId,
        inherits: nextFlags,
      });
    })();

    return this.get(teamId, actorId);
  }

  /** 只改继承开关，不动层级。开启继承前必须有父团队。 */
  setInheritance(teamId: string, actorId: string, input: SetInheritanceInput): TeamHierarchyView {
    this.teams.requirePermission(teamId, actorId, 'settings.update');
    const team = this.requireTeam(teamId);
    const next = {
      inheritStates: input.inheritStates ?? team.inheritStates,
      inheritCycles: input.inheritCycles ?? team.inheritCycles,
      inheritLabels: input.inheritLabels ?? team.inheritLabels,
    };
    const turningOn =
      (next.inheritStates && !team.inheritStates) ||
      (next.inheritCycles && !team.inheritCycles) ||
      (next.inheritLabels && !team.inheritLabels);
    if (turningOn && !team.parentTeamId) {
      throw new TeamError('VALIDATION_ERROR', '请先设置父团队，再开启设置继承', 400);
    }

    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE teams SET inherit_states = ?, inherit_cycles = ?, inherit_labels = ?,
                  updated_at = ?, version = version + 1 WHERE id = ?`,
        )
        .run(
          next.inheritStates ? 1 : 0,
          next.inheritCycles ? 1 : 0,
          next.inheritLabels ? 1 : 0,
          this.iso(),
          teamId,
        );
      this.teams.recordAudit(teamId, actorId, 'team.inheritance_updated', {
        from: { states: team.inheritStates, cycles: team.inheritCycles, labels: team.inheritLabels },
        to: { states: next.inheritStates, cycles: next.inheritCycles, labels: next.inheritLabels },
      });
    })();

    return this.get(teamId, actorId);
  }

  /**
   * 供其它领域模块在写入前调用：该领域当前是否继承自父团队。
   * 返回 null 表示团队不存在（调用方按自己的 NOT_FOUND 语义处理）。
   */
  sourceOf(teamId: string, domain: HierarchyDomain): SettingsSource | null {
    return resolveSettingsSource(this.db, teamId, domain);
  }
}
