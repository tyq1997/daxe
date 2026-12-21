/** 用量仪表盘 API 客户端（同源，带 x-daex-token）。 */
export type UsageGroupBy = 'day' | 'provider' | 'model' | 'agent' | 'project';
export type Currency = 'USD' | 'CNY';
export interface UsageBucket {
    key: string;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    costMicroUsd: number;
    runs: number;
}
export interface UsageSummary {
    from: string | null;
    to: string | null;
    groupBy: UsageGroupBy;
    total: UsageBucket;
    buckets: UsageBucket[];
}
export interface BudgetStatus {
    limitMicroUsd: number;
    spentMicroUsd: number;
    currency: Currency;
    exceeded: boolean;
    ratio: number;
}
export interface PriceRow {
    provider: string;
    model: string;
    inputMicroUsdPerToken: number;
    outputMicroUsdPerToken: number;
}
export interface UsageApiOptions {
    baseUrl?: string;
    token?: () => string | null;
    fetchImpl?: typeof fetch;
}
declare function money(microUsd: number, currency: Currency): string;
export declare function createUsageApi(options?: UsageApiOptions): {
    summary: (groupBy?: UsageGroupBy) => Promise<UsageSummary>;
    top: (by?: "agent" | "provider" | "model", limit?: number) => Promise<{
        by: string;
        items: UsageBucket[];
    }>;
    budget: () => Promise<BudgetStatus>;
    checkBudget: () => Promise<{
        allowed: boolean;
        message?: string;
        budget: BudgetStatus;
    }>;
    setBudget: (limitMicroUsd: number, currency?: Currency) => Promise<BudgetStatus>;
    prices: () => Promise<{
        items: PriceRow[];
    }>;
    setPrice: (price: PriceRow) => Promise<{
        items: PriceRow[];
    }>;
};
/** 仪表盘渲染所需的纯函数：趋势条、Top 消耗、金额格式化。 */
export declare function trendBars(buckets: UsageBucket[], maxBars?: number): Array<{
    key: string;
    ratio: number;
    label: string;
}>;
export declare function topConsumers(buckets: UsageBucket[], limit?: number): UsageBucket[];
export { money };
