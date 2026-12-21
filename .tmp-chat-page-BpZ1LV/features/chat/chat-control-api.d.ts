/** ChatDock 自然语言操作客户端（TAN-9857）。 */
import { type ApiClient } from '../../lib/api.ts';
import type { OrchestratorResult } from './types.ts';
export interface OrchestrateContext {
    issueId?: string;
    projectId?: string;
    actor?: string;
}
export interface ChatControlApi {
    orchestrate(utterance: string, context?: OrchestrateContext): Promise<OrchestratorResult>;
    undo(token: string): Promise<boolean>;
}
/**
 * 从当前 URL 读取上下文。应用用 hash 路由，必须两处都读：
 * - `#/issues?issue=DCL-1` → issueId
 * - `#/project/p1` → projectId
 * - 兼容 `?issue=` / `?projectId=` 的 query 形式
 */
export declare function chatContextFromLocation(search?: string, hash?: string): OrchestrateContext;
/** 只有像「操作指令」的句子才走编排（普通聊天照旧走模型）。 */
export declare function shouldOrchestrate(text: string): boolean;
export declare function createChatControlApi(client?: ApiClient): ChatControlApi;
