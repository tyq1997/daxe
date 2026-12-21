import { type ReactElement } from 'react';
import { type ApiClient } from '../../lib/api.ts';
import { SessionListPanel, type ChatSessionItem } from './SessionListPanel.ts';
export { SessionListPanel };
export type { ChatSessionItem };
/** 会话侧栏容器：持久化会话（置顶/改名/归档/删除/导出）。 */
export declare function SessionList({ client: injected, activeId, onSelect, }: {
    client?: ApiClient;
    activeId?: string | null;
    onSelect?: (id: string) => void;
}): ReactElement;
