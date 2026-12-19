/**
 * 事项关联校验：项目、里程碑、标签必须按「事项最终归属团队 / 项目」一致。
 *
 * 收口到一处供 IssueService.create/update 与 MCP 工具共用；所有查询都在
 * 调用方的事务内通过同一个 DbHandle 执行，避免出现「项目换了但里程碑没换」
 * 这类跨项目/跨团队关联。
 */
import type { DbHandle } from '../../db/client.ts';
import { projectTeamIds } from '../projects/teams.ts';
import { IssueServiceError } from './schemas.ts';

export interface IssueAssociationInput {
  readonly teamId: string;
  readonly projectId?: string | null;
  readonly milestoneId?: string | null;
  readonly labelIds?: readonly string[] | null;
}

interface ProjectRow {
  id: string;
}
interface MilestoneRow {
  projectId: string | null;
}
interface LabelRow {
  teamId: string | null;
}

/** 项目存在且归属团队是事项团队之一（project_teams 为权威，旧库回退 projects.team_id）。 */
export function assertIssueProject(handle: DbHandle, projectId: string | null | undefined, teamId: string): void {
  if (!projectId) return;
  const project = handle.sqlite
    .prepare('SELECT id FROM projects WHERE id = ?')
    .get(projectId) as ProjectRow | undefined;
  if (!project) throw new IssueServiceError('NOT_FOUND', `项目不存在：${projectId}`, { projectId });
  const owners = projectTeamIds(handle.sqlite, projectId);
  if (owners.length > 0 && !owners.includes(teamId)) {
    throw new IssueServiceError('VALIDATION_ERROR', `项目不属于团队：${teamId}`, { projectId, teamId });
  }
}

/** 里程碑存在且必须属于事项最终项目；没有项目时不允许挂里程碑。 */
export function assertIssueMilestone(
  handle: DbHandle,
  milestoneId: string | null | undefined,
  projectId: string | null | undefined,
): void {
  if (!milestoneId) return;
  const milestone = handle.sqlite
    .prepare('SELECT project_id AS projectId FROM milestones WHERE id = ?')
    .get(milestoneId) as MilestoneRow | undefined;
  if (!milestone) throw new IssueServiceError('NOT_FOUND', `里程碑不存在：${milestoneId}`, { milestoneId });
  if (!projectId) {
    throw new IssueServiceError('VALIDATION_ERROR', '里程碑必须绑定项目', { milestoneId, projectId });
  }
  if (milestone.projectId !== projectId) {
    throw new IssueServiceError('NOT_FOUND', `里程碑不属于项目：${projectId}`, {
      milestoneId,
      projectId,
      actualProjectId: milestone.projectId,
    });
  }
}

/** 标签存在且团队一致；team_id 为空的全局标签允许。 */
export function assertIssueLabels(
  handle: DbHandle,
  teamId: string,
  labelIds: readonly string[] | null | undefined,
): void {
  for (const labelId of new Set(labelIds ?? [])) {
    const label = handle.sqlite
      .prepare('SELECT team_id AS teamId FROM labels WHERE id = ?')
      .get(labelId) as LabelRow | undefined;
    if (!label) throw new IssueServiceError('NOT_FOUND', `标签不存在：${labelId}`, { labelId });
    if (label.teamId && label.teamId !== teamId) {
      throw new IssueServiceError('VALIDATION_ERROR', `标签 ${labelId} 属于其它团队`, {
        labelId,
        teamId,
        labelTeamId: label.teamId,
      });
    }
  }
}

/** 按事项最终项目/团队一次性校验全部关联，供 create/update 在同一事务内调用。 */
export function assertIssueAssociations(handle: DbHandle, input: IssueAssociationInput): void {
  assertIssueProject(handle, input.projectId, input.teamId);
  assertIssueMilestone(handle, input.milestoneId, input.projectId);
  assertIssueLabels(handle, input.teamId, input.labelIds);
}
