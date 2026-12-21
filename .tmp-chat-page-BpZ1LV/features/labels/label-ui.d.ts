/**
 * 标签 UI（原生 DOM）：标签管理面板 + issue 多选标签 popover。
 *
 * 与 app 的模板字符串风格一致；状态逻辑在 `types.ts` 的纯函数里，便于单测。
 */
import { type LabelRecord } from './types.ts';
export interface LabelPopoverOptions {
    labels: LabelRecord[];
    selectedIds: string[];
    onSave: (labelIds: string[]) => void;
    doc?: Document;
}
export interface LabelPopoverHandle {
    element: HTMLElement;
    getSelection(): string[];
    destroy(): void;
}
/** issue 多选标签 popover：搜索 + 勾选 + 保存（整组覆盖）。 */
export declare function createLabelPopover(options: LabelPopoverOptions): LabelPopoverHandle;
export interface LabelManagerOptions {
    labels: LabelRecord[];
    /** 新建：返回新标签；抛错时面板显示错误。 */
    /** 返回 null 表示服务端失败：面板不插入，只显示错误。 */
    onCreate: (name: string, color: string) => LabelRecord | null | Promise<LabelRecord | null>;
    onDelete: (id: string) => void | Promise<void>;
    onMerge: (sourceId: string, targetId: string) => void | Promise<void>;
    onChange?: (labels: LabelRecord[]) => void;
    doc?: Document;
}
export interface LabelManagerHandle {
    element: HTMLElement;
    refresh(labels: LabelRecord[]): void;
}
/** 标签管理面板：新建/删除/合并，删除前提示影响面（issueCount）。 */
export declare function mountLabelManager(options: LabelManagerOptions): LabelManagerHandle;
