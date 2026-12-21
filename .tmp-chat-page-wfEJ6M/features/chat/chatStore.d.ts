/**
 * 对话坞状态：会话/消息 + 流式生命周期，纯函数便于单测与持久化恢复。
 *
 * 消息状态：`streaming`（生成中）→ `done` / `canceled` / `error`。
 * 刷新恢复依赖 [ChatStorage]（localStorage 实现即可）。
 */
export type MessageRole = 'user' | 'assistant' | 'tool';
export interface ToolPayload {
    callId: string;
    name: string;
    arguments?: unknown;
    result?: unknown;
    ok?: boolean;
    error?: string;
}
export interface ChatMessage {
    id: string;
    role: MessageRole;
    content: string;
    status: 'streaming' | 'done' | 'canceled' | 'error';
    createdAt: string;
    tool?: ToolPayload;
    error?: string;
}
export interface ChatSession {
    id: string;
    title: string;
    createdAt: string;
    updatedAt: string;
    messages: ChatMessage[];
}
export interface ChatState {
    sessions: ChatSession[];
    activeId: string | null;
}
export interface ChatStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}
export declare const CHAT_STORAGE_KEY = "daex.chat.dock.v1";
export declare function emptyChatState(): ChatState;
export declare function newSession(state: ChatState, title?: string, now?: string): ChatState;
export declare function renameSession(state: ChatState, id: string, title: string): ChatState;
export declare function deleteSession(state: ChatState, id: string): ChatState;
export declare function selectSession(state: ChatState, id: string): ChatState;
/** 会话搜索：标题 + 消息内容，大小写不敏感。 */
export declare function searchSessions(state: ChatState, query: string): ChatSession[];
export declare function appendUserMessage(state: ChatState, content: string): ChatState;
/** 一轮提问：追加用户消息 + 打开 assistant 流式消息，返回新状态与消息 id。 */
export declare function beginExchange(state: ChatState, prompt: string): {
    state: ChatState;
    messageId: string;
};
/** 开始一条 assistant 流式消息，返回新状态与该消息 id（供增量追加）。 */
export declare function startAssistantMessage(state: ChatState): {
    state: ChatState;
    messageId: string;
};
export declare function appendDelta(state: ChatState, messageId: string, delta: string): ChatState;
export declare function finishMessage(state: ChatState, messageId: string, status: 'done' | 'canceled' | 'error', error?: string): ChatState;
/** 停止生成：把 streaming 消息标记 canceled（保留已生成内容）。 */
export declare function stopStreaming(state: ChatState): ChatState;
/** 重试：把指定消息标记为 streaming 并清空错误，调用方随后重新发起请求。 */
export declare function retryMessage(state: ChatState, messageId: string): ChatState;
/** 追加工具卡片消息。 */
export declare function appendToolMessage(state: ChatState, tool: ToolPayload): ChatState;
export declare function activeSession(state: ChatState): ChatSession | null;
/** 刷新恢复：坏数据直接丢弃，避免整页崩。 */
export declare function loadChatState(storage: ChatStorage): ChatState;
export declare function saveChatState(storage: ChatStorage, state: ChatState): void;
