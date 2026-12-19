import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { ProjectServiceError } from './errors.ts';
import type {
  CreateProjectDependencyInput,
  ProjectDependencyList,
  ProjectDependencyView,
} from './schemas.ts';
import { canAccessProject, type ProjectActor } from './teams.ts';

type Sqlite = DbHandle['sqlite'];

interface DependencyRow {
  id: string;
  projectId: string;
  relatedProjectId: string;
  direction: 'blocks' | 'blocked_by';
  name: string;
  slug: string;
  state: string;
  priority: string;
  health: string;
  startAt: string | null;
  targetAt: string | null;
  createdAt: string;
}

interface CanonicalRow {
  id: string;
  project_id: string;
  depends_on_project_id: string;
}

const DEPENDENCY_SELECT = `
  SELECT d.id, d.project_id AS projectId, d.depends_on_project_id AS relatedProjectId,
         'blocked_by' AS direction, p.name, p.slug, p.state, p.priority, p.health,
         p.start_at AS startAt, p.target_at AS targetAt, d.created_at AS createdAt
    FROM project_dependencies d JOIN projects p ON p.id = d.depends_on_project_id
   WHERE d.project_id = ?
  UNION ALL
  SELECT d.id, d.depends_on_project_id AS projectId, d.project_id AS relatedProjectId,
         'blocks' AS direction, p.name, p.slug, p.state, p.priority, p.health,
         p.start_at AS startAt, p.target_at AS targetAt, d.created_at AS createdAt
    FROM project_dependencies d JOIN projects p ON p.id = d.project_id
   WHERE d.depends_on_project_id = ?
   ORDER BY createdAt DESC`;

function toView(row: DependencyRow): ProjectDependencyView {
  return {
    ...row,
    archived: row.state === 'completed' || row.state === 'canceled',
  };
}

/**
 * 从指定项目视角列出依赖。两端各查一次：A 被 B 阻塞 ⇔ B 阻塞 A，
 * 同一行在两端返回相反 direction，不存在两套容易失配的数据。
 * 对端项目不可见时整条关系隐藏，避免泄漏无权项目的名称与日期。
 */
export function listProjectDependencies(
  sqlite: Sqlite,
  projectId: string,
  viewer?: ProjectActor | null,
): ProjectDependencyList {
  const rows = sqlite.prepare(DEPENDENCY_SELECT).all(projectId, projectId) as DependencyRow[];
  const items = rows
    .filter((row) => !viewer || canAccessProject(sqlite, row.relatedProjectId, viewer))
    .map(toView);
  return {
    items,
    blockedBy: items.filter((row) => row.direction === 'blocked_by'),
    blocks: items.filter((row) => row.direction === 'blocks'),
  };
}

function projectName(sqlite: Sqlite, projectId: string): string {
  const row = sqlite.prepare('SELECT name FROM projects WHERE id = ?').get(projectId) as
    | { name: string }
    | undefined;
  if (!row) throw new ProjectServiceError('NOT_FOUND', `项目不存在：${projectId}`);
  return row.name;
}

/** 依赖变更写入两端项目动态，供时间线消费；不伪造健康度。 */
function recordTimeline(
  sqlite: Sqlite,
  projectId: string,
  kind: 'dependency_added' | 'dependency_removed',
  body: string,
  viewer?: ProjectActor | null,
): void {
  sqlite
    .prepare("INSERT INTO project_updates (id, project_id, body, health, kind, author_id) VALUES (?, ?, ?, 'on_track', ?, ?)")
    .run(randomUUID(), projectId, body, kind, viewer?.actorId ?? null);
}

/** 判断 dependency 是否已（间接）依赖 dependent；若是则新边会成环。 */
function findCyclePath(
  sqlite: Sqlite,
  dependent: string,
  dependency: string,
): string[] | null {
  const rows = sqlite
    .prepare('SELECT project_id, depends_on_project_id FROM project_dependencies')
    .all() as Array<{ project_id: string; depends_on_project_id: string }>;
  const outgoing = new Map<string, string[]>();
  for (const row of rows) {
    const list = outgoing.get(row.project_id) ?? [];
    list.push(row.depends_on_project_id);
    outgoing.set(row.project_id, list);
  }
  const queue: Array<{ id: string; path: string[] }> = [{ id: dependency, path: [dependency] }];
  const visited = new Set<string>([dependency]);
  while (queue.length > 0) {
    const current = queue.shift() as { id: string; path: string[] };
    for (const next of outgoing.get(current.id) ?? []) {
      if (next === dependent) return [...current.path, next];
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push({ id: next, path: [...current.path, next] });
    }
  }
  return null;
}

function assertVisible(
  sqlite: Sqlite,
  projectId: string,
  viewer?: ProjectActor | null,
): void {
  projectName(sqlite, projectId);
  // 未注入鉴权（直接服务调用/测试）时维持原行为；有身份时无权项目一律 404，不泄漏存在性。
  if (viewer && !canAccessProject(sqlite, projectId, viewer)) {
    throw new ProjectServiceError('NOT_FOUND', `项目不存在：${projectId}`);
  }
}

/** 新增依赖；direction 从 projectId 视角描述（blocked_by = 本项目被对端阻塞）。 */
export function addProjectDependency(
  sqlite: Sqlite,
  projectId: string,
  input: CreateProjectDependencyInput,
  viewer?: ProjectActor | null,
): ProjectDependencyView {
  const relatedProjectId = input.relatedProjectId;
  if (relatedProjectId === projectId) {
    throw new ProjectServiceError('VALIDATION', '项目不能依赖自身', { relatedProjectId });
  }
  assertVisible(sqlite, projectId, viewer);
  assertVisible(sqlite, relatedProjectId, viewer);

  const dependent = input.direction === 'blocked_by' ? projectId : relatedProjectId;
  const dependency = input.direction === 'blocked_by' ? relatedProjectId : projectId;

  return sqlite.transaction(() => {
    const duplicate = sqlite
      .prepare(
        `SELECT id FROM project_dependencies
          WHERE (project_id = ? AND depends_on_project_id = ?)
             OR (project_id = ? AND depends_on_project_id = ?)
          LIMIT 1`,
      )
      .get(dependent, dependency, dependency, dependent) as { id: string } | undefined;
    if (duplicate) {
      throw new ProjectServiceError('CONFLICT', '依赖关系已存在，请勿重复添加', {
        relatedProjectId,
        direction: input.direction,
        existingId: duplicate.id,
      });
    }

    const cycle = findCyclePath(sqlite, dependent, dependency);
    if (cycle) {
      // 循环判定必须走完整依赖图；错误详情只回传当前身份可见的节点，
      // 避免通过 path 泄漏无权查看的中间项目 ID。
      const visiblePath = cycle.filter(
        (id) => !viewer || canAccessProject(sqlite, id, viewer),
      );
      throw new ProjectServiceError('VALIDATION', '依赖关系会形成循环，请调整后重试', {
        path: visiblePath,
        relatedProjectId,
      });
    }

    const id = randomUUID();
    sqlite
      .prepare('INSERT INTO project_dependencies (id, project_id, depends_on_project_id, created_by_id) VALUES (?, ?, ?, ?)')
      .run(id, dependent, dependency, viewer?.actorId ?? null);

    const currentName = projectName(sqlite, projectId);
    const relatedName = projectName(sqlite, relatedProjectId);
    const verb = input.direction === 'blocked_by' ? '被阻塞' : '阻塞';
    recordTimeline(
      sqlite,
      projectId,
      'dependency_added',
      `添加了${verb}依赖：项目「${relatedName}」`,
      viewer,
    );
    recordTimeline(
      sqlite,
      relatedProjectId,
      'dependency_added',
      `添加了${input.direction === 'blocked_by' ? '阻塞' : '被阻塞'}依赖：项目「${currentName}」`,
      viewer,
    );

    const created = listProjectDependencies(sqlite, projectId, null).items.find(
      (item) => item.id === id,
    );
    if (!created) throw new ProjectServiceError('NOT_FOUND', '依赖关系创建后不可读');
    return created;
  })();
}

/** 从任一端删除关系；级联与时间线记录保证两端同步更新。 */
export function removeProjectDependency(
  sqlite: Sqlite,
  projectId: string,
  relationId: string,
  viewer?: ProjectActor | null,
): void {
  assertVisible(sqlite, projectId, viewer);
  sqlite.transaction(() => {
    const row = sqlite
      .prepare(
        `SELECT id, project_id, depends_on_project_id FROM project_dependencies
          WHERE id = ? AND (project_id = ? OR depends_on_project_id = ?)`,
      )
      .get(relationId, projectId, projectId) as CanonicalRow | undefined;
    if (!row) throw new ProjectServiceError('NOT_FOUND', `依赖关系不存在：${relationId}`);
    const otherId = row.project_id === projectId ? row.depends_on_project_id : row.project_id;
    assertVisible(sqlite, otherId, viewer);
    const currentName = projectName(sqlite, projectId);
    const otherName = projectName(sqlite, otherId);
    const removed = sqlite.prepare('DELETE FROM project_dependencies WHERE id = ?').run(relationId);
    if (removed.changes === 0) {
      throw new ProjectServiceError('NOT_FOUND', `依赖关系不存在：${relationId}`);
    }
    const direction = row.project_id === projectId ? '被阻塞' : '阻塞';
    recordTimeline(sqlite, projectId, 'dependency_removed', `移除了${direction}依赖：项目「${otherName}」`, viewer);
    recordTimeline(
      sqlite,
      otherId,
      'dependency_removed',
      `移除了${direction === '被阻塞' ? '阻塞' : '被阻塞'}依赖：项目「${currentName}」`,
      viewer,
    );
  })();
}
