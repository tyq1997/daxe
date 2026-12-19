/**
 * TAN-11005：团队层级的读取时解析（不复制数据）。
 *
 * 这里只做纯 SQL 读取与推理，不依赖 TeamsService / 各领域服务，
 * 因此 workflow-states、labels、cycles 等模块可以直接引用本文件做
 * 「该领域现在是继承来的吗」判断，不会产生模块环。
 *
 * 约定：
 * - 继承开关按领域（states / cycles / labels）独立；
 * - 解析沿 parent_team_id 往上走，停在第一个「本领域未开启继承」的团队，
 *   它就是该领域的配置来源（source）；因此父团队改配置，子团队下一次读取即可见，
 *   而一旦子团队关掉继承，立即回到自己的配置（覆盖后行为独立）；
 * - 链路上遇到断链（父团队被删）、自环或超深都**降级为使用当前团队自己的配置**，
 *   并把原因写进 reason 返回给调用方 —— 绝不静默改写数据。
 */

import type Database from 'better-sqlite3';

/**
 * 只需要 prepare 的最小接口：服务层传 handle.sqlite（better-sqlite3 Database）。
 * 用真实类型而不是鸭子类型，避免 get/all 的结构不匹配。
 */
export type SqlDb = Pick<Database.Database, 'prepare'>;

export const HIERARCHY_DOMAINS = ['states', 'cycles', 'labels'] as const;
export type HierarchyDomain = (typeof HIERARCHY_DOMAINS)[number];

/** 层级深度上限：防止异常数据导致无限上溯，也避免过深的侧栏树。 */
export const MAX_HIERARCHY_DEPTH = 8;

export interface TeamHierarchyRow {
  id: string;
  name: string;
  key: string;
  parentTeamId: string | null;
  inheritStates: boolean;
  inheritCycles: boolean;
  inheritLabels: boolean;
}

interface RawTeamRow {
  id: string;
  name: string;
  key: string;
  parent_team_id: string | null;
  inherit_states: number;
  inherit_cycles: number;
  inherit_labels: number;
}

const SELECT_TEAM = `SELECT id, name, key, parent_team_id, inherit_states, inherit_cycles, inherit_labels
                       FROM teams WHERE id = ?`;

const SELECT_CHILDREN = `SELECT id, name, key, parent_team_id, inherit_states, inherit_cycles, inherit_labels
                           FROM teams WHERE parent_team_id = ? ORDER BY name ASC, id ASC`;

function toRow(raw: RawTeamRow | undefined): TeamHierarchyRow | null {
  if (!raw) return null;
  return {
    id: raw.id,
    name: raw.name,
    key: raw.key,
    parentTeamId: raw.parent_team_id ?? null,
    inheritStates: Boolean(raw.inherit_states),
    inheritCycles: Boolean(raw.inherit_cycles),
    inheritLabels: Boolean(raw.inherit_labels),
  };
}

/** 领域 → 列名/属性名的唯一映射，避免各处手写字符串写错。 */
export const DOMAIN_ATTR: Record<HierarchyDomain, 'inheritStates' | 'inheritCycles' | 'inheritLabels'> = {
  states: 'inheritStates',
  cycles: 'inheritCycles',
  labels: 'inheritLabels',
};

export function inheritsDomain(row: TeamHierarchyRow, domain: HierarchyDomain): boolean {
  return row[DOMAIN_ATTR[domain]];
}

export function readTeamRow(db: SqlDb, teamId: string): TeamHierarchyRow | null {
  return toRow(db.prepare(SELECT_TEAM).get(teamId) as RawTeamRow | undefined);
}

/** 直接子团队（一层）。 */
export function childTeams(db: SqlDb, teamId: string): TeamHierarchyRow[] {
  return (db.prepare(SELECT_CHILDREN).all(teamId) as RawTeamRow[]).map((row) => toRow(row)!).filter(Boolean);
}

/** 全部后代（广度优先，按层级深度分组）。链路上有环时跳过已访问节点，不会死循环。 */
export function descendantsOf(db: SqlDb, teamId: string): TeamHierarchyRow[] {
  const seen = new Set<string>([teamId]);
  const result: TeamHierarchyRow[] = [];
  let frontier = [teamId];
  let guard = 0;
  while (frontier.length > 0 && guard < MAX_HIERARCHY_DEPTH * 4) {
    guard += 1;
    const next: string[] = [];
    for (const current of frontier) {
      for (const child of childTeams(db, current)) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        result.push(child);
        next.push(child.id);
      }
    }
    frontier = next;
  }
  return result;
}

/** 祖先链：由近到远（直接父团队在前）。断链或成环时提前结束。 */
export function ancestorsOf(db: SqlDb, teamId: string): TeamHierarchyRow[] {
  const seen = new Set<string>([teamId]);
  const chain: TeamHierarchyRow[] = [];
  let current = readTeamRow(db, teamId);
  while (current?.parentTeamId && chain.length < MAX_HIERARCHY_DEPTH) {
    if (seen.has(current.parentTeamId)) break;
    const parent = readTeamRow(db, current.parentTeamId);
    if (!parent) break;
    seen.add(parent.id);
    chain.push(parent);
    current = parent;
  }
  return chain;
}

export interface SettingsSource {
  /** 实际提供该领域配置的团队。 */
  sourceTeamId: string;
  /** 来源团队信息；inherited=false 时为 null。 */
  from: { id: string; name: string; key: string } | null;
  /** true = 当前团队没有自己的配置，读取的是祖先团队的配置。 */
  inherited: boolean;
  /**
   * own            —— 使用本团队配置
   * parent         —— 使用祖先团队配置
   * no-parent      —— 开了继承但没挂父团队，降级为自用（数据异常/父团队被删）
   * missing-parent —— 父团队已不存在，降级为自用
   * cycle          —— 链路成环，降级为自用
   */
  reason: 'own' | 'parent' | 'no-parent' | 'missing-parent' | 'cycle';
}

/**
 * 解析某团队的某领域配置来源。
 * 团队不存在时返回 null（调用方自行决定抛 404 还是跳过）。
 */
export function resolveSettingsSource(
  db: SqlDb,
  teamId: string,
  domain: HierarchyDomain,
): SettingsSource | null {
  const start = readTeamRow(db, teamId);
  if (!start) return null;

  const seen = new Set<string>([start.id]);
  let current = start;
  let degrade: SettingsSource['reason'] | null = null;

  while (inheritsDomain(current, domain)) {
    const parentId = current.parentTeamId;
    if (!parentId) {
      // 开了继承却没挂父团队：用当前团队自己的配置，不猜测。
      degrade = 'no-parent';
      break;
    }
    if (seen.has(parentId)) {
      degrade = 'cycle';
      break;
    }
    const parent = readTeamRow(db, parentId);
    if (!parent) {
      degrade = 'missing-parent';
      break;
    }
    seen.add(parent.id);
    current = parent;
  }

  const inherited = current.id !== start.id;
  return {
    sourceTeamId: current.id,
    from: inherited ? { id: current.id, name: current.name, key: current.key } : null,
    inherited,
    reason: inherited ? 'parent' : (degrade ?? 'own'),
  };
}

/** 团队成员在该团队的角色（无成员关系返回 null）。 */
export function membershipRole(db: SqlDb, teamId: string, userId: string): string | null {
  const row = db.prepare('SELECT role FROM memberships WHERE team_id = ? AND user_id = ?').get(teamId, userId) as
    | { role: string }
    | undefined;
  return row?.role ?? null;
}
