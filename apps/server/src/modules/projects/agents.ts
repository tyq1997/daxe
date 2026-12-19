import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';

/**
 * M1-11：项目级智能体分配（默认 agent / 成员池 / 自动继承 / 批量指派预览）。
 *
 * 继承规则（与 packages/core/src/domain/project.ts 一致）：
 *   issue 显式 assignee > 项目默认 agent（auto_assign_new_issues=true）> 未指派
 */
export interface ProjectAgentView {
  agentId: string;
  name: string;
  role: 'lead' | 'member';
  status: string;
  enabled: boolean;
  activeRuns: number;
}

export interface AssignPreviewItem {
  issueId: string;
  identifier: string;
  title: string;
}

export interface AssignPreview {
  projectId: string;
  defaultAgentId: string | null;
  autoAssignNewIssues: boolean;
  total: number;
  items: AssignPreviewItem[];
}

export class ProjectAgentError extends Error {
  readonly code: 'NOT_FOUND' | 'VALIDATION' | 'CONFLICT';
  readonly status: number;

  constructor(code: ProjectAgentError['code'], message: string, status = 400) {
    super(message);
    this.name = 'ProjectAgentError';
    this.code = code;
    this.status = status;
  }
}

interface ProjectRow {
  id: string;
  default_agent_id: string | null;
  auto_assign_new_issues: number;
}

export class ProjectAgentService {
  private readonly handle: DbHandle;

  constructor(handle: DbHandle) {
    this.handle = handle;
  }

  /** 路由层只读鉴权用（团队归属查询）。 */
  get sqliteHandle(): DbHandle['sqlite'] {
    return this.handle.sqlite;
  }

  private project(projectId: string): ProjectRow {
    const row = this.handle.sqlite
      .prepare(
        'SELECT id, default_agent_id, auto_assign_new_issues FROM projects WHERE id = ?',
      )
      .get(projectId) as ProjectRow | undefined;
    if (!row) throw new ProjectAgentError('NOT_FOUND', `项目不存在：${projectId}`, 404);
    return row;
  }

  list(projectId: string): ProjectAgentView[] {
    this.project(projectId);
    return this.handle.sqlite
      .prepare(
        `SELECT pa.agent_id AS agentId,
                a.name,
                pa.role,
                a.status,
                a.enabled,
                (SELECT COUNT(*) FROM runs r WHERE r.agent_id = pa.agent_id AND r.status IN ('queued','running','awaiting_approval')) AS activeRuns
           FROM project_agents pa
           JOIN agents a ON a.id = pa.agent_id
          WHERE pa.project_id = ?
            AND (a.seed_source IS NULL OR a.seed_source <> 'seed')
          ORDER BY CASE pa.role WHEN 'lead' THEN 0 ELSE 1 END, a.name`,
      )
      .all(projectId)
      .map((row) => {
        const value = row as {
          agentId: string;
          name: string;
          role: string;
          status: string;
          enabled: number;
          activeRuns: number;
        };
        return {
          agentId: value.agentId,
          name: value.name,
          role: value.role === 'lead' ? 'lead' : 'member',
          status: value.status,
          enabled: Boolean(value.enabled),
          activeRuns: value.activeRuns,
        } satisfies ProjectAgentView;
      });
  }

  /** 整组覆盖成员池 + 默认 agent + 自动继承开关（事务）。 */
  set(
    projectId: string,
    input: {
      defaultAgentId: string | null;
      autoAssignNewIssues: boolean;
      agents: Array<{ agentId: string; role?: 'lead' | 'member' }>;
    },
  ): { agents: ProjectAgentView[]; defaultAgentId: string | null; autoAssignNewIssues: boolean } {
    this.project(projectId);
    const unique = new Map<string, 'lead' | 'member'>();
    for (const item of input.agents) unique.set(item.agentId, item.role ?? 'member');
    if (input.defaultAgentId && !unique.has(input.defaultAgentId)) {
      throw new ProjectAgentError('VALIDATION', '默认智能体必须在成员池中');
    }
    for (const agentId of unique.keys()) {
      const agent = this.handle.sqlite
        .prepare(
          "SELECT id FROM agents WHERE id = ? AND (seed_source IS NULL OR seed_source <> 'seed')",
        )
        .get(agentId) as { id: string } | undefined;
      if (!agent) throw new ProjectAgentError('VALIDATION', `智能体不存在：${agentId}`);
    }

    const apply = this.handle.sqlite.transaction(() => {
      this.handle.sqlite.prepare('DELETE FROM project_agents WHERE project_id = ?').run(projectId);
      const insert = this.handle.sqlite.prepare(
        'INSERT INTO project_agents (project_id, agent_id, role, created_at) VALUES (?, ?, ?, ?)',
      );
      const now = new Date().toISOString();
      for (const [agentId, role] of unique) insert.run(projectId, agentId, role, now);
      this.handle.sqlite
        .prepare('UPDATE projects SET default_agent_id = ?, auto_assign_new_issues = ?, updated_at = ? WHERE id = ?')
        .run(input.defaultAgentId, input.autoAssignNewIssues ? 1 : 0, now, projectId);
    });
    apply();
    return {
      agents: this.list(projectId),
      defaultAgentId: input.defaultAgentId,
      autoAssignNewIssues: input.autoAssignNewIssues,
    };
  }

  /** 批量指派预览：项目内未指派 issue（默认 agent 满足继承条件时才有候选）。 */
  preview(projectId: string, limit = 50): AssignPreview {
    const project = this.project(projectId);
    const items = this.handle.sqlite
      .prepare(
        `SELECT id AS issueId, identifier, title FROM issues
          WHERE project_id = ? AND assignee_id IS NULL AND archived_at IS NULL
          ORDER BY created_at ASC LIMIT ?`,
      )
      .all(projectId, Math.min(Math.max(limit, 1), 200)) as AssignPreviewItem[];
    return {
      projectId,
      defaultAgentId: project.default_agent_id,
      autoAssignNewIssues: Boolean(project.auto_assign_new_issues),
      total: items.length,
      items,
    };
  }

  /** 批量指派：把未指派 issue 全部给默认 agent，写 activity。 */
  assign(projectId: string, actor: { type: string; id: string }): { assigned: number; agentId: string } {
    const project = this.project(projectId);
    if (!project.default_agent_id) {
      throw new ProjectAgentError('VALIDATION', '项目未设置默认智能体');
    }
    const agentId = project.default_agent_id;
    const active = this.handle.sqlite
      .prepare(
        "SELECT id FROM agents WHERE id = ? AND (seed_source IS NULL OR seed_source <> 'seed')",
      )
      .get(agentId) as { id: string } | undefined;
    if (!active) throw new ProjectAgentError('VALIDATION', '项目默认智能体已退役，请重新设置');
    const rows = this.handle.sqlite
      .prepare(
        `SELECT id, identifier FROM issues
          WHERE project_id = ? AND assignee_id IS NULL AND archived_at IS NULL`,
      )
      .all(projectId) as Array<{ id: string; identifier: string }>;

    const apply = this.handle.sqlite.transaction(() => {
      const now = new Date().toISOString();
      const update = this.handle.sqlite.prepare(
        `UPDATE issues SET assignee_type = 'agent', assignee_id = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
      );
      const activity = this.handle.sqlite.prepare(
        `INSERT INTO activities (id, issue_id, actor_type, actor_id, kind, changes, created_at)
         VALUES (?, ?, ?, ?, 'issue.assignee_changed', ?, ?)`,
      );
      for (const row of rows) {
        update.run(agentId, now, row.id);
        activity.run(
          randomUUID(),
          row.id,
          actor.type,
          actor.id,
          JSON.stringify([{ field: 'assigneeId', from: null, to: agentId }]),
          now,
        );
      }
    });
    apply();
    return { assigned: rows.length, agentId };
  }
}