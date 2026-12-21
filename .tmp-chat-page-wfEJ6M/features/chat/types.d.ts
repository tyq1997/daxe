/** 与 server `modules/chat/orchestrator.ts` 对齐的结果结构（web 不跨包引用 server src）。 */
export interface StepResult {
    tool: string;
    ok: boolean;
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
    error?: string;
    link?: string;
}
export interface OrchestratorResult {
    intent: string;
    ok: boolean;
    steps: StepResult[];
    message: string;
    alternatives: string[];
    /** 服务端返回的撤销令牌（JSON 可序列化）；undo 函数不随 HTTP 返回。 */
    undoToken?: string;
    undo?: () => boolean;
}
