/** 搜索页（原生 DOM，TAN-9835）：分组结果、键盘导航、高亮、保存搜索、点击直达。 */
import { type SearchApi } from './api.ts';
export interface SearchPageOptions {
    api?: SearchApi;
    storage?: Pick<Storage, 'getItem' | 'setItem'>;
    /** 导航钩子（测试注入；默认改 location.hash）。 */
    navigate?: (url: string) => void;
    initialQuery?: string;
}
export declare function mountSearchPage(host: HTMLElement, options?: SearchPageOptions): {
    unmount(): void;
};
