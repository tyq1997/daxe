import { type ReactElement } from 'react';
import type { ChatMessage } from './chatStore.ts';
export interface MessageListProps {
    messages: readonly ChatMessage[];
    onRetry?: (messageId: string) => void;
    /** TAN-9899：RAG 引用（[n] 编号渲染在助手回答内）。 */
    references?: ReadonlyArray<{
        title: string;
        citation: string;
    }>;
}
/** 消息列表：Markdown 渲染、工具卡片、流式光标、滚动跟随与「回到底部」。 */
export declare function MessageList({ messages, onRetry, references }: MessageListProps): ReactElement;
