import { boardColumns, nextStateKey } from "../../workflow-states/model.js";
export const BOARD_COLUMNS = [
    { state: 'backlog', label: 'Backlog' },
    { state: 'todo', label: 'Todo' },
    { state: 'in_progress', label: 'In Progress' },
    { state: 'in_review', label: 'In Review' },
    { state: 'done', label: 'Done' },
    { state: 'canceled', label: 'Canceled' },
];
function sortCards(a, b) {
    if (a.sortOrder !== b.sortOrder)
        return a.sortOrder - b.sortOrder;
    return a.updatedAt.localeCompare(b.updatedAt);
}
export function toCard(issue, index) {
    return { ...issue, sortOrder: issue.sortOrder ?? index };
}
function laneKey(issue, swimlane) {
    if (swimlane === 'priority')
        return { key: issue.priority, label: issue.priority };
    if (swimlane === 'assignee') {
        const key = issue.assignee ? `${issue.assignee.type}:${issue.assignee.id}` : 'unassigned';
        return { key, label: issue.assignee?.name ?? issue.assignee?.id ?? '未指派' };
    }
    if (swimlane === 'label') {
        const key = issue.labelIds?.[0] ?? 'no-label';
        return { key, label: key };
    }
    return { key: 'all', label: '' };
}
/** 按泳道分组后再按状态分列；隐藏列不输出。 */
export function buildBoard(issues, options = {}) {
    const swimlane = options.swimlane ?? 'none';
    const hidden = new Set(options.hidden ?? []);
    const lanes = new Map();
    issues.forEach((issue) => {
        const lane = laneKey(issue, swimlane);
        const entry = lanes.get(lane.key) ?? { label: lane.label, issues: [] };
        entry.issues.push(issue);
        lanes.set(lane.key, entry);
    });
    if (lanes.size === 0)
        lanes.set('all', { label: '', issues: [] });
    return [...lanes.entries()].map(([key, lane]) => ({
        key,
        label: lane.label,
        columns: boardColumns(options.states)
            .filter((column) => !hidden.has(column.state))
            .map((column) => ({
            state: column.state,
            label: column.label,
            cards: lane.issues
                .filter((issue) => issue.state === column.state)
                .map((issue, index) => toCard(issue, index))
                .sort(sortCards),
        })),
    }));
}
/**
 * 把 issue 移到目标列/位置；返回新数组（state + 该列 sortOrder 重新编号）。
 * 纯函数：调用方负责乐观更新/失败回滚。
 */
export function moveIssue(issues, issueId, toState, toIndex) {
    const target = issues.find((issue) => issue.id === issueId);
    if (!target)
        return [...issues];
    const source = issues.filter((issue) => issue.state === toState && issue.id !== issueId);
    const nextOrder = [...source];
    const clamped = Math.max(0, Math.min(toIndex, nextOrder.length));
    nextOrder.splice(clamped, 0, { ...target, state: toState });
    return issues.map((issue) => {
        if (issue.id === issueId) {
            return { ...issue, state: toState, sortOrder: clamped };
        }
        if (issue.state === toState) {
            const index = nextOrder.findIndex((item) => item.id === issue.id);
            return index >= 0 ? { ...issue, sortOrder: index } : issue;
        }
        return issue;
    });
}
/** 拖拽落点解析：overId 可以是列（col:state）或卡片 id。 */
export function resolveDrop(issues, activeId, overId) {
    const issue = issues.find((item) => item.id === activeId);
    if (!issue)
        return null;
    if (overId.startsWith('col:')) {
        const toState = overId.slice(4);
        const cards = issues.filter((item) => item.state === toState && item.id !== activeId);
        return { issue, toState, index: cards.length };
    }
    const over = issues.find((item) => item.id === overId);
    if (!over)
        return null;
    const cards = issues
        .filter((item) => item.state === over.state && item.id !== activeId)
        .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
    const index = Math.max(0, cards.findIndex((item) => item.id === over.id));
    return { issue, toState: over.state, index };
}
/** 键盘移动：左右切列，返回目标状态（已在边界返回 null）。 */
export function nextStateFor(state, direction, states) {
    return nextStateKey(state, direction, states);
}
export function countByColumn(lane) {
    return Object.fromEntries(lane.columns.map((column) => [column.state, column.cards.length]));
}
export function priorityLabel(priority) {
    return priority;
}
//# sourceMappingURL=model.js.map