/**
 * 模型路由设置页（M4-5）。
 *
 * - 表格：agentId / taskType → provider/model + fallback[]
 * - 保存即 `PUT /api/routing`，服务端热加载（无需重启）
 * - 「预演」调用 `POST /api/routing/resolve`，显示命中规则、实际链、预估成本、被跳过的模型
 * - 预算与上下文上限按规则配置；超预算时服务端返回 402 且页面显示可读原因
 */
import { type ApiClient } from '../../lib/api.ts';
export interface RouteTarget {
    provider: string;
    model: string;
    contextWindow?: number;
    price?: {
        inputPerMTok: number;
        outputPerMTok: number;
    };
}
export interface RouteRule {
    id: string;
    agentId?: string;
    taskType?: string;
    target: RouteTarget;
    fallback: RouteTarget[];
    maxCostUsd?: number;
    maxContextTokens?: number;
}
export interface RoutingConfig {
    version: 1;
    defaultRule?: RouteRule;
    rules: RouteRule[];
}
export interface RoutePlanView {
    ruleId: string;
    chain: Array<{
        provider: string;
        model: string;
        contextWindow: number;
    }>;
    reason: string;
    estimatedCostUsd: number;
    skipped: Array<{
        provider: string;
        model: string;
        reason: string;
    }>;
}
export interface RoutingMountOptions {
    api?: ApiClient;
    initialConfig?: RoutingConfig;
}
/** 把表格行拼回配置；空行忽略。 */
export declare function rowsToConfig(rows: Array<Partial<RouteRule>>): RoutingConfig;
export declare function mountRoutingSettings(root: HTMLElement, options?: RoutingMountOptions): {
    unmount(): void;
};
