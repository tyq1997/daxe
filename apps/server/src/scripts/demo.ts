import { eq, inArray } from 'drizzle-orm';
import { pathToFileURL } from 'node:url';
import { closeDatabase, openDatabase, type DbHandle } from '../db/client.ts';
import { migrateDatabase } from '../db/migrate.ts';
import {
  activities,
  comments,
  issueLabels,
  issueRelations,
  issues,
  projectAgents,
  projects,
  runs,
} from '../db/schema.ts';
import { seedDatabase } from './seed.ts';

/** 演示数据固定 id 前缀：重置时只删这些，绝不动用户数据。 */
export const DEMO_PROJECT_ID = 'project-m0';
export const DEMO_ISSUE_IDS = [
  'issue-1',
  'issue-2',
  'issue-3',
  'issue-4',
  'issue-5',
  'issue-6',
  'issue-7',
  'issue-8',
] as const;

export interface DemoStatus {
  seeded: boolean;
  projectId: string;
  issueCount: number;
  assignedCount: number;
  /** 至少一条指派给 agent（验收 2 的示例要求）。 */
  hasAssignedAgent: boolean;
}

/**
 * 写入示例项目与 8 条 issue（幂等）。
 *
 * 复用 `seedDatabase()`（团队/智能体/标签/工作流 + 8 条 issue），
 * 这里只做「补齐 + 校验」：确保 8 条都在，且至少一条已指派给智能体。
 */
export function seedDemo(handle: DbHandle): DemoStatus {
  seedDatabase(handle);

  const rows = handle.db
    .select({ id: issues.id, assigneeType: issues.assigneeType, assigneeId: issues.assigneeId })
    .from(issues)
    .where(inArray(issues.id, [...DEMO_ISSUE_IDS]))
    .all() as Array<{ id: string; assigneeType: string | null; assigneeId: string | null }>;

  // 兼容历史库：若有 issue 缺失，用最小字段补一条（不覆盖已有内容）。
  for (const id of DEMO_ISSUE_IDS) {
    if (rows.some((row) => row.id === id)) continue;
    handle.sqlite
      .prepare(
        `INSERT OR IGNORE INTO issues
           (id, identifier, title, description, state, priority, creator_type, creator_id, team_id, project_id)
         VALUES (?, ?, ?, ?, 'backlog', 'medium', 'user', 'user-owner', 'team-daex', ?)`,
      )
      .run(id, `DCL-${id.replace('issue-', '')}`, `示例 issue ${id}`, '示例数据（可重置）', DEMO_PROJECT_ID);
  }

  return demoStatus(handle);
}

/** 只读状态：给前端判断「是否需要引导/是否有示例数据」。 */
export function demoStatus(handle: DbHandle): DemoStatus {
  const project = handle.db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, DEMO_PROJECT_ID))
    .get();

  const rows = handle.db
    .select({ id: issues.id, assigneeType: issues.assigneeType, assigneeId: issues.assigneeId })
    .from(issues)
    .where(inArray(issues.id, [...DEMO_ISSUE_IDS]))
    .all() as Array<{ id: string; assigneeType: string | null; assigneeId: string | null }>;

  const assignedCount = rows.filter((row) => row.assigneeType === 'agent' && row.assigneeId).length;
  return {
    seeded: Boolean(project) && rows.length > 0,
    projectId: DEMO_PROJECT_ID,
    issueCount: rows.length,
    assignedCount,
    hasAssignedAgent: assignedCount > 0,
  };
}

/**
 * 重置演示数据：删除示例项目及其 issue/标签/关联/评论/活动/run。
 *
 * 只认 `DEMO_ISSUE_IDS` 与 `DEMO_PROJECT_ID`，不会误删用户自建数据。
 */
export function resetDemo(handle: DbHandle): { deletedIssues: number; deletedProject: number } {
  const ids = [...DEMO_ISSUE_IDS];
  const deleteInTransaction = handle.sqlite.transaction(() => {
    // run 依赖 issue（外键 ON DELETE SET NULL 也会留下孤儿），先按 issue 清
    const runRows = handle.sqlite
      .prepare(`SELECT id FROM runs WHERE issue_id IN (${ids.map(() => '?').join(',')})`)
      .all(...ids) as Array<{ id: string }>;
    if (runRows.length > 0) {
      handle.db.delete(runs).where(inArray(runs.id, runRows.map((row) => row.id))).run();
    }

    handle.db.delete(activities).where(inArray(activities.issueId, ids)).run();
    handle.db.delete(comments).where(inArray(comments.issueId, ids)).run();
    handle.db.delete(issueRelations).where(inArray(issueRelations.issueId, ids)).run();
    handle.db.delete(issueRelations).where(inArray(issueRelations.relatedIssueId, ids)).run();
    handle.db.delete(issueLabels).where(inArray(issueLabels.issueId, ids)).run();
    const deletedIssues = handle.db.delete(issues).where(inArray(issues.id, ids)).run();
    handle.db.delete(projectAgents).where(eq(projectAgents.projectId, DEMO_PROJECT_ID)).run();
    const deletedProject = handle.db.delete(projects).where(eq(projects.id, DEMO_PROJECT_ID)).run();
    return { deletedIssues: deletedIssues.changes, deletedProject: deletedProject.changes };
  });

  return deleteInTransaction();
}

/** CLI：`node demo.js seed|reset|status`。 */
export function runDemoCommand(command: string): unknown {
  const handle = openDatabase();
  try {
    migrateDatabase(handle);
    if (command === 'reset') return resetDemo(handle);
    if (command === 'status') return demoStatus(handle);
    return seedDemo(handle);
  } finally {
    closeDatabase(handle);
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  const command = process.argv[2] ?? 'seed';
  console.log(JSON.stringify(runDemoCommand(command), null, 2));
}