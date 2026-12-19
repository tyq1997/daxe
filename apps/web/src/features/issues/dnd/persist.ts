import { createSessionApiClient } from '../../auth/session.ts';
import { ApiIssueSource } from '../data.ts';
import { createIssueApi } from '../issues-api.ts';
import type { IssueRow, IssueState } from '../types.ts';
import { planReorder } from './model.ts';

/** A board writes complete columns for the dragged issue's own team. */
export async function persistBoardMove(
  issue: IssueRow,
  from: IssueState,
  to: IssueState,
  visible: readonly IssueRow[],
  workspaceIssues?: readonly IssueRow[],
) {
  const teamId = issue.teamId;
  if (!teamId) throw new Error('无法确定事项所属团队，请刷新后重试');
  const client = createSessionApiClient(teamId, { onError: () => {}, retries: 0 });
  const issues = workspaceIssues ?? await new ApiIssueSource(client, teamId).load();
  const teamIssues = issues.filter((item) => item.teamId === teamId);
  if (!teamIssues.some((item) => item.id === issue.id)) throw new Error('事项已移出当前看板，请刷新');
  const planned = planReorder(teamIssues, visible.filter((item) => item.teamId === teamId), [from, to]);
  return createIssueApi({ client }).reorder(planned
    .filter((item) => item.state === from || item.state === to)
    .map((item) => ({
      id: item.id,
      version: (item.id === issue.id ? issue.version : item.version) ?? 1,
      state: item.state,
      sortOrder: item.sortOrder ?? 0,
    })));
}
