/**
 * `/settings/usage` 仪表盘（原生 DOM 版本，挂到 #settings-root）。
 * 数据：/api/usage/summary（按日趋势）+ /api/usage/top + /api/usage/budget。
 */
import { createUsageApi, type Currency } from './api.ts';
export interface UsageDashboardOptions {
    currency?: Currency;
    api?: ReturnType<typeof createUsageApi>;
}
export declare function mountUsageDashboard(host: HTMLElement, options?: UsageDashboardOptions): Promise<void>;
