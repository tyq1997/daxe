/** 项目/里程碑的纯计算逻辑（与 React/DOM 解耦，便于单测）。 */
/** 完成率：done / (total - canceled)，0–100 整数；空项目为 0。 */
export function progressPercent(counts) {
    const total = Math.max(0, (counts.total ?? 0) - (counts.canceled ?? 0));
    if (total === 0)
        return 0;
    return Math.round(((counts.done ?? 0) / total) * 100);
}
/** 目标日已过且未完成 → 延期（canceled/done 不算延期）。 */
export function isOverdue(targetAt, state, now = Date.now()) {
    if (!targetAt)
        return false;
    if (state === 'done' || state === 'completed' || state === 'canceled')
        return false;
    const target = Date.parse(targetAt);
    return Number.isFinite(target) && target < now;
}
/** 里程碑按 position 排序；无里程碑的 issue 归到 “未分配”。 */
export function groupIssuesByMilestone(issues, milestones) {
    const groups = milestones.map((milestone) => ({
        id: milestone.id,
        name: milestone.name,
        issues: [],
    }));
    const byId = new Map(groups.map((group) => [group.id, group]));
    const unassigned = [];
    for (const issue of issues) {
        const group = issue.milestoneId ? byId.get(issue.milestoneId) : undefined;
        if (group)
            group.issues.push(issue);
        else
            unassigned.push(issue);
    }
    return unassigned.length > 0
        ? [...groups, { id: '__none__', name: '未分配', issues: unassigned }]
        : groups;
}
/** 从项目页新建 issue：默认带上 projectId，可选默认 milestoneId。 */
export function newIssueDefaults(projectId, milestoneId) {
    return milestoneId ? { projectId, milestoneId } : { projectId };
}
/** 项目卡片上要展示的一行摘要。 */
export function projectSummary(project, now = Date.now()) {
    const parts = [`${project.progressPercent}%`];
    if (project.targetAt) {
        parts.push(isOverdue(project.targetAt, project.state, now) ? '已延期' : project.targetAt.slice(0, 10));
    }
    return parts.join(' · ');
}
//# sourceMappingURL=progress.js.map