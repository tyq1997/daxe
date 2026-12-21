/**
 * 上下文注入（TAN-9856 / M3-5）：收集「用户当前在看什么」并裁剪到 token 预算。
 *
 * - 收集：route / params（hash 或 search）/ filters / selection（issue/project）/ recent；
 * - 裁剪：按优先级 selection > view/filters > recent，超预算时逐项丢弃并标记；
 * - chips：把已附带上下文转成可移除的短标签；
 * - 隐私：是否发送描述/评论正文（关闭时只发标题/标识）。
 *
 * 纯函数 + 一个可选的 React chips 组件；不依赖具体路由实现，便于单测。
 */
export type ContextKind = 'selection' | 'view' | 'filters' | 'recent';
export interface ContextSelection {
    type: 'issue' | 'project';
    id: string;
    identifier?: string;
    title?: string;
    /** 正文（描述/评论）；隐私开关关闭时会被丢弃。 */
    body?: string;
}
export interface RecentItem {
    kind: 'issue' | 'project' | 'run';
    id: string;
    title: string;
    at?: string;
}
export interface ChatContext {
    route: string;
    params: Record<string, string>;
    view?: {
        name?: string;
        groupBy?: string;
        sortBy?: string;
    };
    filters?: Record<string, unknown>;
    selection?: ContextSelection;
    recent: RecentItem[];
    privacy: {
        includeBodies: boolean;
    };
    /** 裁剪信息（由 trimContext 填充）。 */
    budget?: {
        maxTokens: number;
        estimatedTokens: number;
        truncated: boolean;
        dropped: ContextKind[];
    };
}
export interface CollectInput {
    route?: string;
    hash?: string;
    search?: string;
    params?: Record<string, string>;
    view?: ChatContext['view'];
    filters?: Record<string, unknown>;
    selection?: ContextSelection | null;
    recent?: RecentItem[];
    privacy?: {
        includeBodies?: boolean;
    };
}
export interface PrivacyStore {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}
export declare const PRIVACY_STORAGE_KEY = "daex.chat.context.privacy";
export declare function parseHashParams(hash: string | undefined): Record<string, string>;
export declare function parseSearchParams(search: string | undefined): Record<string, string>;
/** 打开隐私开关时移除 selection 正文（描述/评论），保留标题与标识。 */
export declare function applyPrivacy(context: ChatContext, includeBodies: boolean): ChatContext;
export declare function collectChatContext(input?: CollectInput): ChatContext;
/** token 估算：CJK 字符 ≈ 1 token，ASCII/空白 ≈ 4 字符 1 token。 */
export declare function estimateTokens(text: string): number;
/**
 * 按预算裁剪：selection 保留；filters/view 可被丢弃；recent 从尾部逐条丢弃。
 * 返回的 context.budget 标明是否裁剪、被丢弃的类别与估算 token。
 */
export declare function trimContext(context: ChatContext, maxTokens?: number): ChatContext;
export interface ContextChip {
    id: string;
    kind: ContextKind;
    label: string;
}
export declare function contextChips(context: ChatContext): ContextChip[];
/** 移除某个 chip 对应的上下文。 */
export declare function removeContextItem(context: ChatContext, chipId: string): ChatContext;
export declare function loadPrivacy(storage: PrivacyStore | null): {
    includeBodies: boolean;
};
export declare function savePrivacy(storage: PrivacyStore | null, includeBodies: boolean): void;
/** 给模型的文本块：chips 之外的完整上下文（受预算裁剪后）。 */
export declare function contextToPromptText(context: ChatContext): string;
/** 路由解析：issue 详情 `#/issue/DCL-1` / 项目 `#/project/<id>`。 */
export type RouteTarget = {
    kind: 'issue';
    identifier: string;
} | {
    kind: 'project';
    id: string;
} | null;
export declare function parseRouteTarget(hash: string | undefined): RouteTarget;
export interface RouteHydrateClient {
    get<T>(path: string, options?: {
        query?: Record<string, unknown>;
    }): Promise<T>;
}
export interface HydratedRouteContext {
    selection?: ContextSelection;
    /** 失败原因（用于 UI 提示，不阻塞发送）。 */
    error?: string;
}
/**
 * 从真实 API 补全当前选中的 issue/项目：标题、描述（隐私开关关闭时不拉正文），
 * 让模型能理解「这条怎么拆」，而不是只拿到 DCL-N。
 */
export declare function hydrateRouteContext(client: RouteHydrateClient, hash: string | undefined, options?: {
    includeBodies?: boolean;
    maxComments?: number;
}): Promise<HydratedRouteContext>;
