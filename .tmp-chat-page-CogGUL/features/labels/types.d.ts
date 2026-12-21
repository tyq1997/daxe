/**
 * 标签与优先级的前端共享类型（与 apps/server/src/modules/labels/schemas.ts 对齐）。
 */
export type IssuePriority = 'none' | 'low' | 'medium' | 'high' | 'urgent';
export interface LabelRecord {
    id: string;
    name: string;
    color: string;
    description: string | null;
    teamId: string | null;
    issueCount: number;
    createdAt: string;
    updatedAt: string;
    version: number;
    /** TAN-11011：服务端始终返回；本地 fallback/seed 数据可缺省。 */
    groupId?: string | null;
    groupName?: string | null;
    isExclusive?: boolean;
    source?: 'global' | 'team' | 'inherited' | 'unknown';
}
export interface LabelGroupRecord {
    id: string;
    name: string;
    teamId: string | null;
    position: number;
    isExclusive: boolean;
    isActive: boolean;
    replacesGroupId: string | null;
    labelCount: number;
    source: 'global' | 'team' | 'inherited';
    createdAt: string;
    updatedAt: string;
    version: number;
    deactivation?: {
        groupId: string;
        targetGroupId: string;
        moved: number;
    };
}
export interface LabelListResponse {
    items: LabelRecord[];
}
export interface LabelGroupListResponse {
    items: LabelGroupRecord[];
}
export interface CreateLabelGroupPayload {
    name: string;
    teamId?: string;
    position?: number;
    isExclusive?: boolean;
}
export interface CreateLabelPayload {
    name: string;
    color?: string;
    description?: string;
    teamId?: string;
}
export interface MergeLabelResult {
    sourceId: string;
    targetId: string;
    moved: number;
}
/** 标签色板：与 ui-kit 语义色一致，避免页面各自写 #hex。 */
export declare const LABEL_PALETTE: readonly ["#EB5757", "#F2994A", "#F2C94C", "#27AE60", "#5E6AD2", "#9B51E0", "#6B6B72"];
export declare const DEFAULT_LABEL_COLOR: "#6B6B72";
/** 多选 popover 的本地状态（纯函数，便于单测）。 */
export interface LabelSelectionState {
    selected: string[];
    query: string;
}
export declare const EMPTY_SELECTION: LabelSelectionState;
/** 切换某个标签的选中状态（保持选择顺序，便于回显）。 */
export declare function toggleLabel(state: LabelSelectionState, labelId: string): LabelSelectionState;
/** 按名称/描述过滤（空查询返回全部）。 */
export declare function filterLabels(labels: LabelRecord[], query: string): LabelRecord[];
/** 提交前的 payload：去重 + 过滤掉已删除的标签（避免 400）。 */
export declare function toLabelIds(state: LabelSelectionState, labels: LabelRecord[]): string[];
/**
 * TAN-11011：互斥组内选中新标签会替换同组旧标签，其他组保持原样。
 * 前端即时反馈；服务端仍会做同样的校验，避免绕过 UI 的写入。
 */
export declare function toggleLabelForGroups(state: LabelSelectionState, labelId: string, labels: LabelRecord[]): LabelSelectionState;
/** 按组归类标签：组按 position 排序，未分组放在最后。 */
export declare function groupLabelsForPicker(labels: LabelRecord[], groups: LabelGroupRecord[]): Array<{
    group: LabelGroupRecord | null;
    labels: LabelRecord[];
}>;
