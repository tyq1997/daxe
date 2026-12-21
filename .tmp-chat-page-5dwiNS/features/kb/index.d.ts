export { KbPage } from './KbPage.tsx';
export { CollectionList, SearchPanel, SourceStatusList, UploadDropzone } from './components.tsx';
export { createKbApi, type Collection, type KbApi, type KbDocument, type KbSource, type SearchHit } from './api.ts';
export { documentIdFromHash, kbDocumentHref } from './document-link.ts';
export * from './logic.ts';
export * from './scope.ts';
import type { KbPermissions } from './scope.ts';
/**
 * 挂载知识库页面到任意容器；返回卸载函数。
 *
 * 宿主接线（`main.ts` 的 `#/kb` 路由）由应用层完成，避免本模块依赖路由实现。
 */
export declare function mountKb(root: HTMLElement, options?: {
    permissions?: KbPermissions;
}): {
    unmount(): void;
};
