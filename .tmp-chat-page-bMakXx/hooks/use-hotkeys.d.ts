export type HotkeyAction = 'palette' | 'new-issue' | 'search' | 'help' | 'inbox' | 'projects' | 'agents' | 'next' | 'previous' | 'select' | 'save';
export interface HotkeyHandlers {
    palette?: () => void;
    newIssue?: () => void;
    search?: () => void;
    help?: () => void;
    inbox?: () => void;
    projects?: () => void;
    agents?: () => void;
    next?: () => void;
    previous?: () => void;
    select?: () => void;
    save?: () => void;
}
/** 输入框/可编辑区域不触发单键快捷键（Cmd/Ctrl+K 仍可用）。 */
export declare function isEditableTarget(target: EventTarget | null): boolean;
/** 纯函数：单键/组合键 → 动作；供 hook 与单测共用。 */
export declare function resolveHotkey(key: string, options?: {
    metaKey?: boolean;
    ctrlKey?: boolean;
    targetEditable?: boolean;
    pendingG?: boolean;
}): HotkeyAction | null;
/** 全局快捷键：单键在输入框内不触发；G 序列 1s 内有效。 */
export declare function useHotkeys(handlers: HotkeyHandlers, enabled?: boolean): void;
