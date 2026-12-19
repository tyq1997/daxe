/** 项目/里程碑的纯计算逻辑（与 React/DOM 解耦，便于单测）。 */

export interface IssueCounts {
  total: number;
  done: number;
  canceled?: number;
}

export interface MilestoneLike {
  id: string;
  name: string;
  targetAt: string | null;
  state: string;
  issueCounts: { total: number; done: number };
  startedIssueCount?: number;
}

export interface ProjectLike {
  id: string;
  name: string;
  description?: string | null;
  priority?: string;
  health?: string;
  /** TAN-11020：由项目 API 返回，前端不重复推导。 */
  lastUpdateAt?: string | null;
  healthStale?: boolean;
  dueReminder?: boolean;
  leadId?: string | null;
  state: string;
  /** TAN-11018：列表数据可能还没有开始日期；时间线按缺日期规则处理。 */
  startAt?: string | null;
  targetAt: string | null;
  issueCounts: IssueCounts;
  progressPercent: number;
  /** TAN-11013：主团队与全部归属团队（旧数据可能没有）。 */
  teamId?: string | null;
  primaryTeamId?: string | null;
  teamIds?: string[];
  teamNames?: Record<string, string>;
  /** TAN-11015：项目标签（独立于事项标签）与归档状态（旧数据可能没有）。 */
  labels?: Array<{ id: string; name: string; color: string; teamId: string | null }>;
  labelIds?: string[];
  archivedAt?: string | null;
  agents?: Array<{ id: string; name: string; role: string; status: string; activeRuns: number }>;
}

/** 完成率：done / (total - canceled)，0–100 整数；空项目为 0。 */
export function progressPercent(counts: IssueCounts): number {
  const total = Math.max(0, (counts.total ?? 0) - (counts.canceled ?? 0));
  if (total === 0) return 0;
  return Math.round(((counts.done ?? 0) / total) * 100);
}

/** 目标日已过且未完成 → 延期（canceled/done 不算延期）。 */
export function isOverdue(
  targetAt: string | null,
  state: string,
  now: number = Date.now(),
): boolean {
  if (!targetAt) return false;
  if (state === 'done' || state === 'completed' || state === 'canceled') return false;
  const target = Date.parse(targetAt);
  return Number.isFinite(target) && target < now;
}

/** 里程碑按 position 排序；无里程碑的 issue 归到 “未分配”。 */
export function groupIssuesByMilestone<T extends { milestoneId?: string | null }>(
  issues: readonly T[],
  milestones: readonly Pick<MilestoneLike, 'id' | 'name'>[],
): Array<{ id: string; name: string; issues: T[] }> {
  const groups = milestones.map((milestone) => ({
    id: milestone.id,
    name: milestone.name,
    issues: [] as T[],
  }));
  const byId = new Map(groups.map((group) => [group.id, group]));
  const unassigned: T[] = [];

  for (const issue of issues) {
    const group = issue.milestoneId ? byId.get(issue.milestoneId) : undefined;
    if (group) group.issues.push(issue);
    else unassigned.push(issue);
  }

  return unassigned.length > 0
    ? [...groups, { id: '__none__', name: '未分配', issues: unassigned }]
    : groups;
}

/** 从项目页新建 issue：默认带上 projectId，可选默认 milestoneId。 */
export function newIssueDefaults(projectId: string, milestoneId?: string): {
  projectId: string;
  milestoneId?: string;
} {
  return milestoneId ? { projectId, milestoneId } : { projectId };
}

/** 项目卡片上要展示的一行摘要。 */
export function projectSummary(project: ProjectLike, now: number = Date.now()): string {
  const parts = [`${project.progressPercent}%`];
  if (project.targetAt) {
    parts.push(isOverdue(project.targetAt, project.state, now) ? '已延期' : project.targetAt.slice(0, 10));
  }
  return parts.join(' · ');
}
