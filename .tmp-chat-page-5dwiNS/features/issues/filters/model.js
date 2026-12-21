import { EMPTY_FILTERS, PRIORITY_ORDER, STATE_ORDER, } from "../types.js";
/** 筛选：所有维度之间 AND，维度内部 OR（与 Linear 直觉一致）。 */
export function applyFilters(issues, filters) {
    const search = filters.search.trim().toLowerCase();
    return issues.filter((issue) => {
        if (search) {
            const haystack = `${issue.identifier} ${issue.title}`.toLowerCase();
            if (!haystack.includes(search))
                return false;
        }
        if (filters.states.length > 0 && !filters.states.includes(issue.state))
            return false;
        if (filters.priorities.length > 0 && !filters.priorities.includes(issue.priority))
            return false;
        if (filters.assigneeIds.length > 0) {
            const id = issue.assignee?.id;
            if (!id || !filters.assigneeIds.includes(id))
                return false;
        }
        if (filters.labelIds.length > 0) {
            const labels = issue.labelIds ?? [];
            if (!filters.labelIds.some((l) => labels.includes(l)))
                return false;
        }
        if (filters.projectIds.length > 0) {
            const pid = issue.projectId ?? null;
            if (!pid || !filters.projectIds.includes(pid))
                return false;
        }
        return true;
    });
}
/** 排序：priority/state 用固定序，时间用字符串比较（ISO-8601 可直接比较）。 */
export function sortIssues(issues, sortBy) {
    const copy = [...issues];
    switch (sortBy) {
        case 'priority':
            copy.sort((a, b) => {
                const d = PRIORITY_ORDER.indexOf(a.priority) - PRIORITY_ORDER.indexOf(b.priority);
                if (d !== 0)
                    return d;
                return b.updatedAt.localeCompare(a.updatedAt);
            });
            return copy;
        case 'updated':
            copy.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
            return copy;
        case 'created':
            copy.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
            return copy;
        case 'manual':
        default:
            copy.sort((a, b) => {
                const ao = a.sortOrder ?? Number.MAX_SAFE_INTEGER;
                const bo = b.sortOrder ?? Number.MAX_SAFE_INTEGER;
                if (ao !== bo)
                    return ao - bo;
                return STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state);
            });
            return copy;
    }
}
const STATE_TEXT = {
    backlog: 'Backlog',
    todo: 'Todo',
    in_progress: 'In Progress',
    in_review: 'In Review',
    done: 'Done',
    canceled: 'Canceled',
};
const PRIORITY_TEXT = {
    urgent: 'Urgent',
    high: 'High',
    medium: 'Medium',
    low: 'Low',
    none: 'No priority',
};
/** 把筛选状态摊平成 chips；搜索单独一条，便于“清除”时保留其它筛选。 */
export function toChips(filters) {
    const chips = [];
    if (filters.search.trim()) {
        chips.push({ key: `search:${filters.search}`, kind: 'search', value: filters.search, label: `搜索 “${filters.search}”` });
    }
    for (const s of filters.states) {
        chips.push({ key: `states:${s}`, kind: 'states', value: s, label: STATE_TEXT[s] ?? s });
    }
    for (const p of filters.priorities) {
        chips.push({ key: `priorities:${p}`, kind: 'priorities', value: p, label: PRIORITY_TEXT[p] ?? p });
    }
    for (const a of filters.assigneeIds) {
        chips.push({ key: `assigneeIds:${a}`, kind: 'assigneeIds', value: a, label: `负责人 ${a}` });
    }
    for (const l of filters.labelIds) {
        chips.push({ key: `labelIds:${l}`, kind: 'labelIds', value: l, label: `标签 ${l}` });
    }
    for (const p of filters.projectIds) {
        chips.push({ key: `projectIds:${p}`, kind: 'projectIds', value: p, label: `项目 ${p}` });
    }
    return chips;
}
/** 移除单个 chip：只影响对应维度的那一个值。 */
export function removeChip(filters, chip) {
    if (chip.kind === 'search')
        return { ...filters, search: '' };
    const list = filters[chip.kind];
    return { ...filters, [chip.kind]: list.filter((v) => v !== chip.value) };
}
export function clearFilters() {
    return { ...EMPTY_FILTERS };
}
/** 切换某维度的某个值（多选）。 */
export function toggleFilterValue(filters, kind, value) {
    const list = filters[kind];
    const next = list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
    return { ...filters, [kind]: next };
}
export function hasActiveFilters(filters) {
    return (filters.search.trim() !== '' ||
        filters.states.length > 0 ||
        filters.priorities.length > 0 ||
        filters.assigneeIds.length > 0 ||
        filters.labelIds.length > 0 ||
        filters.projectIds.length > 0);
}
//# sourceMappingURL=model.js.map