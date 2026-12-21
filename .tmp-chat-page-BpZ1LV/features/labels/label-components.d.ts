/**
 * 标签 UI（React）：issue 多选标签 popover + 标签管理面板（新建/删除/合并）。
 *
 * 只负责渲染与本地交互；持久化由调用方（IssueListView / controller）调 `/api/*`，
 * 失败时由调用方保持原状态并提示（不在这里假装成功）。
 */
import { type LabelGroupRecord, type LabelRecord } from './types.ts';
export interface LabelPickerProps {
    labels: LabelRecord[];
    selectedIds: string[];
    onSave: (labelIds: string[]) => void;
    /** TAN-11011：按组展示；不传时退化为平铺。 */
    groups?: LabelGroupRecord[];
    /** 保存中禁用按钮，避免重复提交。 */
    saving?: boolean;
}
/** issue 多选标签 popover：按组展示 + 搜索 + 互斥组单选 + 保存（整组覆盖）。 */
export declare function LabelPicker({ labels, selectedIds, onSave, groups, saving, }: LabelPickerProps): JSX.Element;
export interface LabelManagerProps {
    labels: LabelRecord[];
    onCreate: (name: string, color: string) => void;
    onUpdate?: (id: string, name: string, color: string) => void;
    onDelete: (id: string) => void;
    onMerge: (sourceId: string, targetId: string) => void;
}
/** 标签管理：新建（名称+颜色）、编辑（名称/颜色）、删除（显示影响面）、合并（选择目标标签）。 */
export declare function LabelManager({ labels, onCreate, onUpdate, onDelete, onMerge, }: LabelManagerProps): JSX.Element;
export interface LabelGroupManagerProps {
    groups: LabelGroupRecord[];
    labels: LabelRecord[];
    onCreate: (name: string, isExclusive: boolean) => void;
    onUpdate: (id: string, patch: {
        version: number;
        name?: string;
        position?: number;
        isExclusive?: boolean;
        isActive?: boolean;
        replacesGroupId?: string | null;
    }) => void;
    onMerge: (sourceId: string, targetId: string) => void;
    onRemove: (id: string) => void;
    onMoveLabel: (labelId: string, groupId: string | null) => void;
}
/**
 * TAN-11011：标签组管理。重命名、移动、互斥开关、停用迁移、合并、删除空组，
 * 以及把标签移动到其它组；所有写操作交给 controller，不在这里假装成功。
 */
export declare function LabelGroupManager({ groups, labels, onCreate, onUpdate, onMerge, onRemove, onMoveLabel, }: LabelGroupManagerProps): JSX.Element;
