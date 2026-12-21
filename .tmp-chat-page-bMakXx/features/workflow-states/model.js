/**
 * TAN-11004：按团队状态配置驱动列表/看板/进度/指派。
 * 配置缺失时退回内置六态，保证旧页面与未配置团队仍能工作。
 */
import { STATE_LABEL, STATE_ORDER } from "../issues/types.js";
const LEGACY_CATEGORY = {
    backlog: 'backlog',
    todo: 'unstarted',
    in_progress: 'started',
    in_review: 'started',
    done: 'completed',
    canceled: 'canceled',
};
export const LEGACY_STATES = STATE_ORDER.map((key, position) => ({
    id: `legacy-${key}`,
    teamId: 'legacy',
    key,
    name: STATE_LABEL[key] ?? key,
    category: LEGACY_CATEGORY[key] ?? 'unstarted',
    position,
    color: '#6B6B72',
    isActive: true,
    isDefault: key === 'backlog',
    replacesKey: null,
    version: 1,
}));
/** 启用中的状态，按团队配置顺序；无配置时返回内置六态。 */
export function activeStates(states) {
    if (!states || states.length === 0)
        return LEGACY_STATES;
    const active = states.filter((state) => state.isActive);
    return active.length > 0
        ? [...active].sort((a, b) => a.position - b.position || a.key.localeCompare(b.key))
        : LEGACY_STATES;
}
export function stateRank(states) {
    return activeStates(states).map((state) => state.key);
}
export function stateLabel(key, states) {
    return activeStates(states).find((state) => state.key === key)?.name ?? STATE_LABEL[key] ?? key;
}
export function stateCategory(key, states) {
    return activeStates(states).find((state) => state.key === key)?.category ?? LEGACY_CATEGORY[key] ?? 'unstarted';
}
export function isCompletedState(key, states) {
    return stateCategory(key, states) === 'completed';
}
export function isCanceledState(key, states) {
    return stateCategory(key, states) === 'canceled';
}
/** 看板列：列顺序与列名都来自团队配置。 */
export function boardColumns(states) {
    return activeStates(states).map((state) => ({
        state: state.key,
        label: state.name,
        color: state.color,
    }));
}
/** 键盘左右移动：按团队列顺序，停用状态不会成为落点。 */
export function nextStateKey(key, direction, states) {
    const columns = boardColumns(states);
    const index = columns.findIndex((column) => column.state === key);
    if (index < 0)
        return null;
    return columns[index + direction]?.state ?? null;
}
//# sourceMappingURL=model.js.map