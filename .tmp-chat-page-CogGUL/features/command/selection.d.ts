/** Shift+Click 范围选择：返回 anchor..target 之间的 id（含两端，顺序跟随当前列表）。 */
export declare function selectRange(ids: string[], anchorId: string | null, targetId: string): string[];
/** 点击选择：普通点击单选；Shift 点击在 anchor 基础上扩展。 */
export declare function toggleSelection(selected: string[], ids: string[], anchorId: string | null, targetId: string, shift: boolean): {
    selected: string[];
    anchorId: string;
};
