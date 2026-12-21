function formatValue(value) {
    if (value === undefined || value === null)
        return '—';
    if (typeof value === 'object')
        return JSON.stringify(value);
    return String(value);
}
/** 只展示真正变化的字段（before/after 合并键，相同值省略）。 */
export function diffRows(step) {
    const before = step.before ?? {};
    const after = step.after ?? {};
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    return keys
        .map((field) => ({
        field,
        before: formatValue(before[field]),
        after: formatValue(after[field]),
    }))
        .filter((row) => row.before !== row.after);
}
export function resultSummary(result) {
    const done = result.steps.filter((step) => step.ok).length;
    return result.ok ? `已完成 ${done} 步` : `完成 ${done}/${result.steps.length} 步`;
}
/** 可点击跳转（issue/run/项目）。 */
export function resultLinks(result) {
    return result.steps.map((step) => step.link).filter((link) => Boolean(link));
}
export function canUndo(result) {
    if (!result.steps.some((step) => step.ok))
        return false;
    if (result.undoToken)
        return true;
    return result.undo ? result.undo() !== false : false;
}
//# sourceMappingURL=result-card-model.js.map