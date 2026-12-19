import type { DbHandle } from '../../db/client.ts';

type Sqlite = DbHandle['sqlite'];

export interface ProjectActor {
  actorId: string;
  teamId?: string | null;
  teamIds?: string[];
  admin: boolean;
}

/**
 * 项目归属团队。project_teams 是唯一权威来源；尚未回填的旧库/直接 SQL 写入
 * 才回退到 projects.team_id，保证升级过程不会出现"项目突然不可见"。
 */
export function projectTeamIds(sqlite: Sqlite, projectId: string): string[] {
  const rows = sqlite
    .prepare(
      'SELECT team_id AS teamId FROM project_teams WHERE project_id = ? ORDER BY team_id',
    )
    .all(projectId) as Array<{ teamId: string }>;
  if (rows.length > 0) return rows.map((row) => row.teamId);
  const legacy = sqlite
    .prepare('SELECT team_id AS teamId FROM projects WHERE id = ?')
    .get(projectId) as { teamId: string | null } | undefined;
  return legacy?.teamId ? [legacy.teamId] : [];
}

export function projectPrimaryTeamId(sqlite: Sqlite, projectId: string): string | null {
  const row = sqlite
    .prepare('SELECT team_id AS teamId FROM project_teams WHERE project_id = ? AND is_primary = 1')
    .get(projectId) as { teamId: string } | undefined;
  if (row) return row.teamId;
  const legacy = sqlite
    .prepare('SELECT team_id AS teamId FROM projects WHERE id = ?')
    .get(projectId) as { teamId: string | null } | undefined;
  return legacy?.teamId ?? null;
}

/** 兼容只带单个 teamId 的旧调用方；新调用方应传全部成员团队。 */
export function actorTeamIds(actor: Pick<ProjectActor, 'teamId' | 'teamIds'>): string[] {
  if (Array.isArray(actor.teamIds)) return [...new Set(actor.teamIds.filter(Boolean))];
  return actor.teamId ? [actor.teamId] : [];
}

export function canAccessProject(
  sqlite: Sqlite,
  projectId: string,
  actor: ProjectActor | null,
): boolean {
  if (!actor) return false;
  if (actor.admin) return true;
  const allowed = new Set(actorTeamIds(actor));
  if (allowed.size === 0) return false;
  return projectTeamIds(sqlite, projectId).some((teamId) => allowed.has(teamId));
}
