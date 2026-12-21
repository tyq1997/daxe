import { type ReactElement } from 'react';
export interface ChatSessionItem {
    id: string;
    title: string;
    pinned: boolean;
    archived: boolean;
    messageCount: number;
    updatedAt: string;
}
export interface SessionListProps {
    sessions: ChatSessionItem[];
    activeId?: string | null;
    showArchived?: boolean;
    busy?: boolean;
    notice?: string;
    onToggleArchived?: () => void;
    onSelect?: (id: string) => void;
    onRename?: (id: string, title: string) => void;
    onPin?: (id: string, pinned: boolean) => void;
    onArchive?: (id: string, archived: boolean) => void;
    onDelete?: (id: string) => void;
    onExport?: (id: string, format: 'md' | 'json') => void;
    onCreate?: () => void;
}
/** 会话侧栏纯展示（.ts + createElement，可在 Node 直接渲染测试）。 */
export declare function SessionListPanel(props: SessionListProps): ReactElement;
