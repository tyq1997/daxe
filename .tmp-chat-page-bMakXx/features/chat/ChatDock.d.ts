import { type ReactElement } from 'react';
import { createApiClient } from '../../lib/api.ts';
import { type ChatStorage } from './chatStore.ts';
import { type ChatTransport } from './useChatDock.ts';
export type { ChatTransport };
export interface ChatDockProps {
    transport?: ChatTransport;
    storage?: ChatStorage;
    initialOpen?: boolean;
    /** 独立对话页显示的标题（智能体名）；缺省「对话」。 */
    title?: string;
    /** 测试可注入，便于断言快捷键。 */
    shortcutTarget?: Window | HTMLElement | null;
    /** 认证 API client（测试可注入；缺省 createApiClient）。 */
    api?: ReturnType<typeof createApiClient>;
}
/** 右侧常驻对话坞：拖拽宽度、折叠、Cmd/Ctrl+J、历史会话 CRUD。 */
export declare function ChatDock({ transport, storage: storageProp, initialOpen, title, shortcutTarget, api: apiProp, }: ChatDockProps): ReactElement;
