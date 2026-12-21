import { type ProvidersApi } from './api.ts';
import type { KeyDraft, ProbeResult, ProviderView } from './types.ts';
/**
 * `/settings/providers`：API Key 设置页（服务端为准）。
 *
 * 数据全部来自 `/api/providers`（provider 元数据来自 @daex/core 注册表 + 保险库掩码 +
 * provider_settings）。搜索只重绘列表容器，不整页重渲染，避免输入框丢焦点。
 */
export interface MountOptions {
    api?: ProvidersApi;
    onReady?: (state: {
        providers: ProviderView[];
    }) => void;
}
interface PageState {
    providers: ProviderView[];
    filter: string;
    editing: string | null;
    draft: KeyDraft;
    formError: string;
    testing: string | null;
    testResults: Record<string, ProbeResult>;
    pendingDelete: string | null;
    loading: boolean;
    loadError: string;
}
export declare function filterProviders(providers: ProviderView[], filter: string): ProviderView[];
export declare function renderGroups(state: PageState): string;
export declare function renderPage(state: PageState): string;
export declare function mountProviderSettings(root: HTMLElement, options?: MountOptions): void;
export {};
