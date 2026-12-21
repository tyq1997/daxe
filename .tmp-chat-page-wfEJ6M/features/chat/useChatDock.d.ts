import { type ChatState, type ChatStorage, type ToolPayload } from './chatStore.ts';
export interface ChatTransport {
    send(prompt: string, handlers: {
        onDelta: (delta: string) => void;
        onTool?: (tool: ToolPayload) => void;
        signal: AbortSignal;
    }, system?: string, 
    /** TAN-10096：智能体对话透传 agentId（服务端据此选择智能体）。 */
    agentId?: string): Promise<void>;
}
export interface UseChatDockOptions {
    transport?: ChatTransport;
    storage: ChatStorage;
}
export interface UseChatDockResult {
    state: ChatState;
    busy: boolean;
    send: (prompt: string, options?: {
        system?: string;
        agentId?: string;
    }) => void;
    stop: () => void;
    retry: (messageId: string) => void;
    createSession: () => void;
    selectSession: (id: string) => void;
    renameSession: (id: string, title: string) => void;
    deleteSession: (id: string) => void;
}
/**
 * 对话坞状态机：把「流式/停止/重试」从展示组件里抽出，便于用 React harness 测试。
 *
 * 关键约束：用户 abort 时必须保持 `canceled`，不能被 catch 分支改写成 error。
 */
export declare function useChatDock({ transport, storage }: UseChatDockOptions): UseChatDockResult;
