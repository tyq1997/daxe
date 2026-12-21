/** K3 纯逻辑：上传校验、状态标签、索引进度、引用片段。 */
import type { KbSource, SourceStatus } from './api.ts';
/** 与服务端 kb 提取器一致的可用类型（其余会被标 unsupported）。 */
export declare const ACCEPTED_EXTENSIONS: readonly [".md", ".markdown", ".txt", ".pdf", ".docx", ".html", ".htm", ".csv", ".json"];
export declare const MAX_UPLOAD_BYTES: number;
export declare function extensionOf(name: string): string;
/** 上传前校验：扩展名 + 20MB；返回可读错误或 null。 */
export declare function validateUpload(file: {
    name: string;
    size: number;
}): string | null;
export declare const STATUS_LABEL: Record<SourceStatus, string>;
export declare function isRetryable(source: Pick<KbSource, 'status'>): boolean;
/** 索引进度：已索引 + 不支持 视为“已处理”，失败与待处理计入未完成。 */
export declare function indexProgress(sources: Array<Pick<KbSource, 'status'>>): {
    done: number;
    total: number;
    percent: number;
};
/** 引用片段：优先高亮命中词，最多 240 字符；用于右侧引用预览。 */
export declare function citationSnippet(body: string, query: string, maxLength?: number): string;
/** 源文件名（服务端存的是完整路径）。 */
export declare function sourceName(path: string): string;
/** 上传队列聚合：成功/失败/进行中数量，用于顶部提示。 */
export declare function uploadSummary(results: Array<{
    ok: boolean;
}>): {
    ok: number;
    failed: number;
};
/** 只在有权限的集合里选 active；active 不可见时退回第一个可见集合。 */
export declare function pickVisibleActive<T extends {
    id: string;
}>(visible: T[], activeId: string | null): {
    active: T | null;
    nextActiveId: string | null;
};
export interface CitationLocation {
    sourcePath?: string;
    page?: number;
    charOffset?: number;
}
/** 引用定位文案：文件 · 第 N 页 · 偏移 M（缺省项省略）。 */
export declare function citationLocation(hit: CitationLocation & {
    title?: string;
}): string;
