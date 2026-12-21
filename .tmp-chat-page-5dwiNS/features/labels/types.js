/**
 * 标签与优先级的前端共享类型（与 apps/server/src/modules/labels/schemas.ts 对齐）。
 */
/** 标签色板：与 ui-kit 语义色一致，避免页面各自写 #hex。 */
export const LABEL_PALETTE = [
    '#EB5757',
    '#F2994A',
    '#F2C94C',
    '#27AE60',
    '#5E6AD2',
    '#9B51E0',
    '#6B6B72',
];
export const DEFAULT_LABEL_COLOR = LABEL_PALETTE[6];
export const EMPTY_SELECTION = { selected: [], query: '' };
/** 切换某个标签的选中状态（保持选择顺序，便于回显）。 */
export function toggleLabel(state, labelId) {
    const selected = state.selected.includes(labelId)
        ? state.selected.filter((id) => id !== labelId)
        : [...state.selected, labelId];
    return { ...state, selected };
}
/** 按名称/描述过滤（空查询返回全部）。 */
export function filterLabels(labels, query) {
    const needle = query.trim().toLowerCase();
    if (!needle)
        return labels;
    return labels.filter((label) => label.name.toLowerCase().includes(needle) ||
        (label.description ?? '').toLowerCase().includes(needle));
}
/** 提交前的 payload：去重 + 过滤掉已删除的标签（避免 400）。 */
export function toLabelIds(state, labels) {
    const existing = new Set(labels.map((label) => label.id));
    return [...new Set(state.selected)].filter((id) => existing.has(id));
}
/**
 * TAN-11011：互斥组内选中新标签会替换同组旧标签，其他组保持原样。
 * 前端即时反馈；服务端仍会做同样的校验，避免绕过 UI 的写入。
 */
export function toggleLabelForGroups(state, labelId, labels) {
    const target = labels.find((label) => label.id === labelId);
    let selected = state.selected.includes(labelId)
        ? state.selected.filter((id) => id !== labelId)
        : [...state.selected, labelId];
    if (target?.groupId && target.isExclusive && selected.includes(labelId)) {
        const inGroup = new Set(labels
            .filter((label) => label.groupId === target.groupId && label.isExclusive)
            .map((label) => label.id));
        selected = selected.filter((id) => id === labelId || !inGroup.has(id));
    }
    return { ...state, selected };
}
/** 按组归类标签：组按 position 排序，未分组放在最后。 */
export function groupLabelsForPicker(labels, groups) {
    const grouped = new Map();
    const ungrouped = [];
    for (const label of labels) {
        if (!label.groupId) {
            ungrouped.push(label);
            continue;
        }
        const bucket = grouped.get(label.groupId) ?? [];
        bucket.push(label);
        grouped.set(label.groupId, bucket);
    }
    const sections = [...groups]
        .filter((group) => group.isActive)
        .sort((a, b) => a.position - b.position)
        .map((group) => ({ group, labels: grouped.get(group.id) ?? [] }))
        .filter((section) => section.labels.length > 0);
    if (ungrouped.length > 0)
        sections.push({ group: null, labels: ungrouped });
    return sections;
}
//# sourceMappingURL=types.js.map