import type { Collection, KbSource, SearchHit } from './api.ts';
import { type KbPermissions, type Scope } from './scope.ts';
/** 集合列表 + 新建 + 删除 + 范围筛选（个人/团队/项目）。 */
export declare function CollectionList(props: {
    collections: Collection[];
    activeId: string | null;
    permissions?: KbPermissions;
    scopeOf: (collection: Collection) => {
        scope: Scope;
        projectId?: string;
    };
    onSelect(id: string): void;
    onCreate(name: string): Promise<void> | void;
    onDelete(id: string): void;
}): JSX.Element;
/** 拖拽/选择上传，逐文件校验与结果提示。 */
export declare function UploadDropzone(props: {
    disabled?: boolean;
    collectionName: string | null;
    onUpload(file: File): Promise<{
        enqueued: number;
    }>;
    onUploaded?(): void;
}): JSX.Element;
/** 源文件状态 + 进度 + 失败重试。 */
export declare function SourceStatusList(props: {
    sources: KbSource[];
    onRetry(sourceId: string): void;
}): JSX.Element;
/** 搜索 + 命中列表 + 引用侧栏。 */
export declare function SearchPanel(props: {
    disabled?: boolean;
    onSearch(query: string): Promise<SearchHit[]>;
}): JSX.Element;
